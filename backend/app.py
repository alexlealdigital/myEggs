"""
myEggs — backend (Flask + Supabase via REST)

Endpoints
  GET  /api/health       -> status
  GET  /api/leaderboard  -> top 5 + total de jogadas
  POST /api/play         -> conta +1 jogada e devolve play_id
  POST /api/score        -> grava pontuação de uma play (uma única vez)

  Notificações (Web Push)
  GET  /api/push/key         -> chave pública VAPID para o navegador
  POST /api/push/subscribe   -> guarda a inscrição de quem aceitou avisos
  POST /api/push/unsubscribe -> apaga a inscrição
  GET  /api/admin/push       -> (admin) inscritos e últimos envios
  POST /api/admin/push       -> (admin) envia um aviso para todos
  GET  /api/admin/scores     -> (admin) ranking com ids e ritmo (pts/s)
  POST /api/admin/scores/delete -> (admin) remove uma pontuação

Variáveis de ambiente
  SUPABASE_URL           https://xxxx.supabase.co
  SUPABASE_SERVICE_KEY   service_role (legada, eyJ...) ou secret key (sb_secret_...)
                         NUNCA a anon/publishable, e NUNCA no front
  ALLOWED_ORIGINS        https://myeggs.netlify.app,http://127.0.0.1:5500
  VAPID_PUBLIC_KEY       chave pública (gerada em tools/gerar-chaves-push.html)
  VAPID_PRIVATE_KEY      chave privada (NUNCA no front nem no GitHub)
  VAPID_SUBJECT          mailto:seu-email@exemplo.com
  ADMIN_TOKEN            senha longa do painel (avisos e moderação)
"""

import hmac
import json
import os
import re
import time
import uuid
import threading
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.parse import urlparse

import requests
from flask import Flask, jsonify, request
from flask_cors import CORS

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------
SUPABASE_URL = os.environ.get("SUPABASE_URL", "").rstrip("/")
SUPABASE_KEY = os.environ.get("SUPABASE_SERVICE_KEY", "")
ALLOWED_ORIGINS = [
    o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "*").split(",") if o.strip()
]

TOP_N = 5
MAX_NAME_LEN = 16
MAX_SCORE = 100_000
MAX_PLAY_AGE_S = 60 * 60          # play expira em 1h
# Calibrado com dados reais (out/2026): melhores jogadores ~1,3 pt/s.
POINTS_PER_SECOND_CAP = 2.2
POINTS_GRACE = 10
LIVES = 3                         # o jogo termina no 3º ovo perdido
MIN_EVENT_GAP_S = 0.55            # menor intervalo físico entre dois resultados (respawn + queda)
CLOCK_TOLERANCE_S = 60            # o servidor pode ter registrado o início com atraso (Render acordando)
MAX_LOG_EVENTS = 3000
HTTP_TIMEOUT = 8

VAPID_PUBLIC_KEY = os.environ.get("VAPID_PUBLIC_KEY", "").strip()
VAPID_PRIVATE_KEY = os.environ.get("VAPID_PRIVATE_KEY", "").strip()
VAPID_SUBJECT = os.environ.get("VAPID_SUBJECT", "mailto:contato@lizardsgames.com").strip()
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "").strip()
PUSH_ENABLED = bool(VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY)

# Só serviços de push reais (evita o servidor ser usado para chamar URLs quaisquer)
PUSH_HOSTS = (
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "web.push.apple.com",
    ".push.apple.com",
    ".notify.windows.com",
)

app = Flask(__name__)
CORS(
    app,
    resources={
        # painel de envio (arquivo local) — protegido pelo ADMIN_TOKEN, não pela origem
        r"/api/admin/*": {"origins": "*"},
        r"/api/*": {"origins": ALLOWED_ORIGINS},
    },
    methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
    max_age=86400,
)


# ---------------------------------------------------------------------------
# Supabase REST helpers
# ---------------------------------------------------------------------------
class SupabaseError(Exception):
    pass


def _headers(extra=None):
    h = {"apikey": SUPABASE_KEY, "Content-Type": "application/json"}
    # Chave legada (JWT "eyJ...") vai também no Authorization.
    # Chave nova (sb_secret_...) vai só no apikey — o gateway do Supabase cuida do resto.
    if SUPABASE_KEY.startswith("eyJ"):
        h["Authorization"] = f"Bearer {SUPABASE_KEY}"
    if extra:
        h.update(extra)
    return h


def _check_config():
    if not SUPABASE_URL or not SUPABASE_KEY:
        raise SupabaseError("Supabase não configurado (SUPABASE_URL / SUPABASE_SERVICE_KEY).")


def sb_rpc(fn, payload=None):
    _check_config()
    r = requests.post(
        f"{SUPABASE_URL}/rest/v1/rpc/{fn}",
        json=payload or {},
        headers=_headers(),
        timeout=HTTP_TIMEOUT,
    )
    if r.status_code >= 300:
        raise SupabaseError(f"rpc {fn}: {r.status_code} {r.text[:200]}")
    return r.json()


def sb_select(table, params):
    _check_config()
    r = requests.get(
        f"{SUPABASE_URL}/rest/v1/{table}",
        params=params,
        headers=_headers(),
        timeout=HTTP_TIMEOUT,
    )
    if r.status_code >= 300:
        raise SupabaseError(f"select {table}: {r.status_code} {r.text[:200]}")
    return r.json()


def sb_insert(table, row):
    _check_config()
    r = requests.post(
        f"{SUPABASE_URL}/rest/v1/{table}",
        json=row,
        headers=_headers({"Prefer": "return=minimal"}),
        timeout=HTTP_TIMEOUT,
    )
    if r.status_code >= 300:
        raise SupabaseError(f"insert {table}: {r.status_code} {r.text[:200]}")


def sb_request(method, table, params=None, json_body=None, prefer=None):
    _check_config()
    extra = {"Prefer": prefer} if prefer else None
    r = requests.request(
        method,
        f"{SUPABASE_URL}/rest/v1/{table}",
        params=params,
        json=json_body,
        headers=_headers(extra),
        timeout=HTTP_TIMEOUT,
    )
    if r.status_code >= 300:
        raise SupabaseError(f"{method} {table}: {r.status_code} {r.text[:200]}")
    return r.json() if r.text else None


def get_top():
    rows = sb_select(
        "myeggs_scores",
        {
            "select": "name,score",
            "order": "score.desc,created_at.asc",
            "limit": str(TOP_N),
        },
    )
    return [{"name": r["name"], "score": int(r["score"])} for r in rows]


def get_total_plays():
    rows = sb_select("myeggs_stats", {"select": "total_plays", "id": "eq.1"})
    return int(rows[0]["total_plays"]) if rows else 0


# ---------------------------------------------------------------------------
# Rate limit simples em memória (por IP)
# ---------------------------------------------------------------------------
_hits = defaultdict(deque)
_hits_lock = threading.Lock()


def rate_limited(bucket, limit, window_s):
    ip = (request.headers.get("X-Forwarded-For") or request.remote_addr or "?").split(",")[0].strip()
    key = f"{bucket}:{ip}"
    now = time.monotonic()
    with _hits_lock:
        q = _hits[key]
        while q and now - q[0] > window_s:
            q.popleft()
        if len(q) >= limit:
            return True
        q.append(now)
    return False


# ---------------------------------------------------------------------------
# Validação
# ---------------------------------------------------------------------------
_ctrl = re.compile(r"[\x00-\x1f\x7f<>]")
_spaces = re.compile(r"\s+")


def clean_name(raw):
    if not isinstance(raw, str):
        return None
    name = _ctrl.sub("", raw)
    name = _spaces.sub(" ", name).strip()
    name = name[:MAX_NAME_LEN].strip()
    return name or None


def check_log(raw, score):
    """Confere o registro de acertos/erros enviado pelo jogo.
    Formato: [[ms, "h"|"b"|"m"], ...] com ms = tempo de jogo desde o início.
    Devolve (ok, motivo, duração_de_jogo_em_segundos)."""
    if not isinstance(raw, list) or not (LIVES <= len(raw) <= MAX_LOG_EVENTS):
        return False, "registro ausente", 0
    last_t, heads, bodies, misses = -1.0, 0, 0, 0
    for ev in raw:
        if not (isinstance(ev, list) and len(ev) == 2):
            return False, "formato", 0
        t, k = ev
        if isinstance(t, bool) or not isinstance(t, (int, float)) or k not in ("h", "b", "m"):
            return False, "formato", 0
        t = float(t) / 1000.0
        if t < 0 or (last_t >= 0 and t - last_t < MIN_EVENT_GAP_S):
            return False, "ritmo impossível", 0
        if misses >= LIVES:
            return False, "eventos depois do fim", 0
        last_t = t
        if k == "h":
            heads += 1
        elif k == "b":
            bodies += 1
        else:
            misses += 1
    if misses != LIVES or raw[-1][1] != "m":
        return False, "fim de jogo inválido", 0
    if heads * 3 + bodies != score:
        return False, "soma não confere", 0
    if last_t < (len(raw) - 1) * MIN_EVENT_GAP_S:
        return False, "ritmo impossível", 0
    return True, "", last_t


def parse_uuid(raw):
    try:
        return str(uuid.UUID(str(raw)))
    except (ValueError, TypeError, AttributeError):
        return None


def err(msg, code):
    return jsonify({"ok": False, "error": msg}), code


# ---------------------------------------------------------------------------
# Rotas
# ---------------------------------------------------------------------------
@app.get("/")
@app.get("/api/health")
def health():
    return jsonify({
        "ok": True,
        "service": "myeggs-api",
        "configured": bool(SUPABASE_URL and SUPABASE_KEY),
        "push": PUSH_ENABLED,
        "admin": bool(ADMIN_TOKEN) and len(ADMIN_TOKEN) >= 16,
    })


@app.get("/api/leaderboard")
def leaderboard():
    try:
        return jsonify({"ok": True, "top": get_top(), "total_plays": get_total_plays()})
    except (SupabaseError, requests.RequestException) as e:
        app.logger.error("leaderboard: %s", e)
        return err("Ranking indisponível no momento.", 503)


@app.post("/api/play")
def start_play():
    if rate_limited("play", limit=40, window_s=60):
        return err("Muitas partidas seguidas. Espere alguns segundos.", 429)
    try:
        data = sb_rpc("myeggs_start_play")
        return jsonify({
            "ok": True,
            "play_id": data["play_id"],
            "total_plays": int(data["total_plays"]),
        })
    except (SupabaseError, requests.RequestException, KeyError, TypeError) as e:
        app.logger.error("play: %s", e)
        return err("Não foi possível registrar a partida.", 503)


@app.post("/api/score")
def submit_score():
    if rate_limited("score", limit=20, window_s=60):
        return err("Muitos envios seguidos. Espere alguns segundos.", 429)

    body = request.get_json(silent=True) or {}
    play_id = parse_uuid(body.get("play_id"))
    name = clean_name(body.get("name"))
    score = body.get("score")

    if not play_id:
        return err("Partida inválida.", 400)
    if not name:
        return err("Digite um nome de 1 a 16 caracteres.", 400)
    if isinstance(score, bool) or not isinstance(score, int) or not (0 <= score <= MAX_SCORE):
        return err("Pontuação inválida.", 400)
    ok_log, why, game_s = check_log(body.get("log"), score)
    if not ok_log:
        app.logger.warning("score recusado (%s): %s %s", why, name, score)
        return err("Não foi possível validar esta partida. Atualize o jogo e tente de novo.", 422)

    try:
        elapsed = sb_rpc("myeggs_finish_play", {"p_play_id": play_id})
        if elapsed is None:
            return err("Essa partida já foi registrada ou não existe.", 409)
        elapsed = float(elapsed)
        if elapsed > MAX_PLAY_AGE_S:
            return err("Partida expirada.", 410)
        if game_s > elapsed + CLOCK_TOLERANCE_S:
            app.logger.warning("score recusado (relógio): %s %s jogo=%.1f real=%.1f", name, score, game_s, elapsed)
            return err("Pontuação não confere com o tempo de jogo.", 422)
        if score > int(min(elapsed, game_s + CLOCK_TOLERANCE_S) * POINTS_PER_SECOND_CAP) + POINTS_GRACE:
            app.logger.warning("score recusado (ritmo): %s %s em %.1fs", name, score, elapsed)
            return err("Pontuação não confere com o tempo de jogo.", 422)

        sb_insert("myeggs_scores", {
            "play_id": play_id,
            "name": name,
            "score": score,
            "duration_s": round(elapsed, 2),
        })
        top = get_top()
        in_top = any(t["name"] == name and t["score"] == score for t in top)
        return jsonify({"ok": True, "top": top, "in_top": in_top})
    except (SupabaseError, requests.RequestException, ValueError) as e:
        app.logger.error("score: %s", e)
        return err("Não foi possível salvar a pontuação.", 503)


# ---------------------------------------------------------------------------
# Notificações (Web Push)
# ---------------------------------------------------------------------------
_b64url = re.compile(r"^[A-Za-z0-9_\-]+=*$")


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def valid_endpoint(url):
    try:
        u = urlparse(url)
    except ValueError:
        return False
    if u.scheme != "https" or not u.hostname:
        return False
    host = u.hostname.lower()
    return any(host == h or (h.startswith(".") and host.endswith(h)) for h in PUSH_HOSTS)


@app.get("/api/push/key")
def push_key():
    if not PUSH_ENABLED:
        return err("Avisos ainda não configurados.", 503)
    return jsonify({"ok": True, "key": VAPID_PUBLIC_KEY})


@app.post("/api/push/subscribe")
def push_subscribe():
    if not PUSH_ENABLED:
        return err("Avisos ainda não configurados.", 503)
    if rate_limited("push_sub", limit=10, window_s=60):
        return err("Muitas tentativas. Espere um pouco.", 429)
    sub = (request.get_json(silent=True) or {}).get("subscription") or {}
    endpoint = sub.get("endpoint")
    keys = sub.get("keys") or {}
    p256dh, auth = keys.get("p256dh"), keys.get("auth")
    if not (isinstance(endpoint, str) and len(endpoint) <= 1000 and valid_endpoint(endpoint)):
        return err("Inscrição inválida.", 400)
    if not all(isinstance(k, str) and _b64url.match(k) and 8 <= len(k) <= 200 for k in (p256dh, auth)):
        return err("Inscrição inválida.", 400)
    try:
        sb_request(
            "POST", "myeggs_push_subs",
            params={"on_conflict": "endpoint"},
            json_body={"endpoint": endpoint, "p256dh": p256dh, "auth": auth,
                       "fail_count": 0, "updated_at": now_iso()},
            prefer="resolution=merge-duplicates,return=minimal",
        )
        return jsonify({"ok": True})
    except (SupabaseError, requests.RequestException) as e:
        app.logger.error("push_subscribe: %s", e)
        return err("Não foi possível ativar os avisos agora.", 503)


@app.post("/api/push/unsubscribe")
def push_unsubscribe():
    if rate_limited("push_unsub", limit=10, window_s=60):
        return err("Muitas tentativas. Espere um pouco.", 429)
    endpoint = (request.get_json(silent=True) or {}).get("endpoint")
    if not (isinstance(endpoint, str) and valid_endpoint(endpoint)):
        return err("Inscrição inválida.", 400)
    try:
        sb_request("DELETE", "myeggs_push_subs", params={"endpoint": f"eq.{endpoint}"}, prefer="return=minimal")
        return jsonify({"ok": True})
    except (SupabaseError, requests.RequestException) as e:
        app.logger.error("push_unsubscribe: %s", e)
        return err("Não foi possível desativar agora.", 503)


def is_admin():
    auth = request.headers.get("Authorization", "")
    token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
    return bool(ADMIN_TOKEN) and len(ADMIN_TOKEN) >= 16 and hmac.compare_digest(token, ADMIN_TOKEN)


def count_subs():
    r = requests.get(
        f"{SUPABASE_URL}/rest/v1/myeggs_push_subs",
        params={"select": "id"},
        headers=_headers({"Prefer": "count=exact", "Range": "0-0"}),
        timeout=HTTP_TIMEOUT,
    )
    if r.status_code >= 300:
        raise SupabaseError(f"count: {r.status_code}")
    total = r.headers.get("Content-Range", "*/0").split("/")[-1]
    return int(total) if total.isdigit() else 0


@app.get("/api/admin/push")
def admin_push_status():
    if rate_limited("admin", limit=30, window_s=60):
        return err("Muitas tentativas.", 429)
    if not is_admin():
        return err("Senha inválida.", 401)
    try:
        log = sb_select("myeggs_push_log", {
            "select": "id,title,status,total,sent,removed,failed,created_at,finished_at",
            "order": "id.desc", "limit": "10",
        })
        return jsonify({"ok": True, "enabled": PUSH_ENABLED, "subscribers": count_subs(), "log": log})
    except (SupabaseError, requests.RequestException) as e:
        app.logger.error("admin_push_status: %s", e)
        return err("Não foi possível consultar agora.", 503)


@app.get("/api/admin/scores")
def admin_scores():
    if rate_limited("admin", limit=30, window_s=60):
        return err("Muitas tentativas.", 429)
    if not is_admin():
        return err("Senha inválida.", 401)
    order = "created_at.desc" if request.args.get("order") == "recent" else "score.desc,created_at.asc"
    try:
        rows = sb_select("myeggs_scores", {
            "select": "id,name,score,duration_s,created_at", "order": order, "limit": "50",
        })
        for r in rows:
            d = float(r.get("duration_s") or 0)
            r["pts_por_seg"] = round(r["score"] / d, 2) if d > 0 else None
        return jsonify({"ok": True, "scores": rows})
    except (SupabaseError, requests.RequestException) as e:
        app.logger.error("admin_scores: %s", e)
        return err("Não foi possível consultar agora.", 503)


@app.post("/api/admin/scores/delete")
def admin_scores_delete():
    if rate_limited("admin", limit=30, window_s=60):
        return err("Muitas tentativas.", 429)
    if not is_admin():
        return err("Senha inválida.", 401)
    sid = (request.get_json(silent=True) or {}).get("id")
    if isinstance(sid, bool) or not isinstance(sid, int) or sid <= 0:
        return err("Id inválido.", 400)
    try:
        sb_request("DELETE", "myeggs_scores", params={"id": f"eq.{sid}"}, prefer="return=minimal")
        return jsonify({"ok": True, "top": get_top()})
    except (SupabaseError, requests.RequestException) as e:
        app.logger.error("admin_scores_delete: %s", e)
        return err("Não foi possível remover agora.", 503)


_push_lock = threading.Lock()
_push_running = {"v": False}


def _send_one(sub, payload):
    """Retorna 'sent', 'removed' ou 'failed'."""
    from pywebpush import webpush, WebPushException  # import tardio: só quem envia carrega

    try:
        webpush(
            subscription_info={"endpoint": sub["endpoint"], "keys": {"p256dh": sub["p256dh"], "auth": sub["auth"]}},
            data=payload,
            vapid_private_key=VAPID_PRIVATE_KEY,
            vapid_claims={"sub": VAPID_SUBJECT},
            ttl=24 * 3600,
            timeout=10,
        )
        return "sent"
    except WebPushException as e:
        code = getattr(e.response, "status_code", None)
        if code in (404, 410):                       # inscrição morreu: apaga
            try:
                sb_request("DELETE", "myeggs_push_subs", params={"id": f"eq.{sub['id']}"}, prefer="return=minimal")
            except Exception:  # noqa: BLE001
                pass
            return "removed"
        try:
            fails = int(sub.get("fail_count") or 0) + 1
            if fails >= 5:
                sb_request("DELETE", "myeggs_push_subs", params={"id": f"eq.{sub['id']}"}, prefer="return=minimal")
                return "removed"
            sb_request("PATCH", "myeggs_push_subs", params={"id": f"eq.{sub['id']}"},
                       json_body={"fail_count": fails}, prefer="return=minimal")
        except Exception:  # noqa: BLE001
            pass
        return "failed"
    except Exception:  # noqa: BLE001  (rede, timeout)
        return "failed"


def _broadcast(log_id, payload):
    stats = {"sent": 0, "removed": 0, "failed": 0, "total": 0}
    try:
        last_id, page = 0, 500
        with ThreadPoolExecutor(max_workers=12) as pool:
            while True:
                subs = sb_select("myeggs_push_subs", {
                    "select": "id,endpoint,p256dh,auth,fail_count",
                    "id": f"gt.{last_id}", "order": "id.asc", "limit": str(page),
                })
                if not subs:
                    break
                last_id = subs[-1]["id"]
                stats["total"] += len(subs)
                for result in pool.map(lambda s: _send_one(s, payload), subs):
                    stats[result] += 1
                if len(subs) < page:
                    break
        status = "concluido"
    except Exception as e:  # noqa: BLE001
        app.logger.error("broadcast: %s", e)
        status = "erro"
    finally:
        try:
            sb_request("PATCH", "myeggs_push_log", params={"id": f"eq.{log_id}"},
                       json_body={**stats, "status": status, "finished_at": now_iso()}, prefer="return=minimal")
        except Exception:  # noqa: BLE001
            pass
        with _push_lock:
            _push_running["v"] = False


@app.post("/api/admin/push")
def admin_push_send():
    if rate_limited("admin", limit=30, window_s=60):
        return err("Muitas tentativas.", 429)
    if not is_admin():
        return err("Senha inválida.", 401)
    if not PUSH_ENABLED:
        return err("Faltam as chaves VAPID no Render.", 503)

    body = request.get_json(silent=True) or {}
    title = str(body.get("title") or "").strip()[:60]
    text = str(body.get("body") or "").strip()[:160]
    url = str(body.get("url") or "").strip()[:300]
    if not title or not text:
        return err("Preencha título e mensagem.", 400)
    if url and not url.startswith("https://"):
        return err("O link precisa começar com https://", 400)

    with _push_lock:
        if _push_running["v"]:
            return err("Já existe um envio em andamento. Aguarde terminar.", 409)
        _push_running["v"] = True
    try:
        rows = sb_request("POST", "myeggs_push_log",
                          json_body={"title": title, "body": text, "url": url or None},
                          prefer="return=representation")
        log_id = rows[0]["id"]
    except (SupabaseError, requests.RequestException, KeyError, IndexError) as e:
        with _push_lock:
            _push_running["v"] = False
        app.logger.error("admin_push_send: %s", e)
        return err("Não foi possível registrar o envio.", 503)

    payload = json.dumps({"title": title, "body": text, "url": url or "./"}, ensure_ascii=False)
    threading.Thread(target=_broadcast, args=(log_id, payload), daemon=True).start()
    return jsonify({"ok": True, "log_id": log_id, "status": "enviando"}), 202


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)), debug=False)
