// Broo Anúncios — a ponte entre o jogo e o Supabase, rodando no Netlify.
//
// O Netlify já sabe a cidade de quem abriu o jogo (pelo endereço de
// internet, sem pedir permissão). Esta função lê essa cidade, conta a
// partida e sorteia o anúncio. Nada da pessoa é guardado: só somas por
// jogo, dia e cidade (backend/schema_anuncios.sql).
//
// Rotas (todas GET, respostas sem cache):
//   /ads/anuncio?jogo=myeggs&contar=1  conta 1 partida e devolve { cidade, uf, anuncio }
//   /ads/visto?id=...                  o cartão apareceu na tela (exibição)
//   /ads/clique?id=...                 conta o clique e manda para o link do anunciante
//   /ads/numeros?jogo=myeggs           partidas dos últimos 7 dias (cidade, estado, Brasil)
//
// Variáveis do site no Netlify (Site configuration > Environment variables):
//   SUPABASE_URL          https://opueaziqjfaaakfnbvin.supabase.co
//   SUPABASE_SERVICE_KEY  a mesma service_role / secret key do backend (nunca no front)
//
// Se o Supabase falhar ou demorar, o jogo segue normal: sem anúncio.

declare const Netlify: { env: { get(nome: string): string | undefined } };

interface Geo {
  city?: string;
  country?: { code?: string };
  subdivision?: { code?: string };
}

const ROBO = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|telegram|preview|curl|wget|python|headless/i;
const JOGO_VALIDO = /^[a-z0-9-]{2,30}$/;
const ID_VALIDO = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(corpo: unknown, status = 200): Response {
  return new Response(JSON.stringify(corpo), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      // outros jogos (outros domínios) podem usar o mesmo sistema
      "access-control-allow-origin": "*",
    },
  });
}

async function rpc(fn: string, args: Record<string, unknown>): Promise<unknown> {
  const url = (Netlify.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
  const chave = Netlify.env.get("SUPABASE_SERVICE_KEY") || "";
  if (!url || !chave) throw new Error("Supabase não configurado no Netlify");
  const headers: Record<string, string> = { apikey: chave, "content-type": "application/json" };
  // chave legada (JWT "eyJ...") vai também no Authorization; a nova (sb_secret_) só no apikey
  if (chave.startsWith("eyJ")) headers.authorization = `Bearer ${chave}`;
  const r = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers,
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(3000),
  });
  if (!r.ok) throw new Error(`rpc ${fn}: ${r.status} ${(await r.text()).slice(0, 160)}`);
  const texto = await r.text();
  return texto ? JSON.parse(texto) : null;
}

function ondeEsta(context: { geo?: Geo }) {
  const g = context.geo || {};
  return {
    pais: g.country?.code || "",
    uf: g.subdivision?.code || "",
    cidade: g.city || "",
  };
}

export default async (req: Request, context: { geo?: Geo }) => {
  const url = new URL(req.url);
  const rota = url.pathname.replace(/^\/ads\/?/, "").replace(/\/+$/, "");
  const onde = ondeEsta(context);
  const robo = ROBO.test(req.headers.get("user-agent") || "");

  try {
    if (rota === "anuncio") {
      const jogo = url.searchParams.get("jogo") || "";
      if (!JOGO_VALIDO.test(jogo)) return json({ ok: false, erro: "jogo inválido" }, 400);
      const contar = url.searchParams.get("contar") === "1" && !robo;
      const r = (await rpc("ads_partida", {
        p_jogo: jogo,
        p_pais: onde.pais,
        p_uf: onde.uf,
        p_cidade: onde.cidade,
        p_contar: contar,
      })) as { anuncio: unknown } | null;
      return json({ ok: true, cidade: onde.cidade || null, uf: onde.uf || null, anuncio: r?.anuncio ?? null });
    }

    if (rota === "visto") {
      const id = url.searchParams.get("id") || "";
      if (ID_VALIDO.test(id) && !robo) await rpc("ads_visto", { p_id: id, p_cidade: onde.cidade });
      return new Response(null, { status: 204, headers: { "cache-control": "no-store", "access-control-allow-origin": "*" } });
    }

    if (rota === "clique") {
      const id = url.searchParams.get("id") || "";
      const volta = new URL("/", url).toString();
      if (!ID_VALIDO.test(id)) return Response.redirect(volta, 302);
      const link = robo ? null : ((await rpc("ads_clique", { p_id: id, p_cidade: onde.cidade })) as string | null);
      // só segue para https (o banco também exige)
      if (!link || !/^https:\/\//.test(link)) return Response.redirect(volta, 302);
      return new Response(null, { status: 302, headers: { location: link, "cache-control": "no-store" } });
    }

    if (rota === "numeros") {
      const jogo = url.searchParams.get("jogo") || "";
      if (!JOGO_VALIDO.test(jogo)) return json({ ok: false, erro: "jogo inválido" }, 400);
      const n = await rpc("ads_numeros", { p_jogo: jogo, p_uf: onde.uf, p_cidade: onde.cidade });
      return json({ ok: true, cidade: onde.cidade || null, uf: onde.uf || null, semana: n });
    }

    return json({ ok: false, erro: "rota não encontrada" }, 404);
  } catch (e) {
    console.error("anuncios:", (e as Error).message);
    if (rota === "clique") return Response.redirect(new URL("/", url).toString(), 302);
    return json({ ok: false, cidade: onde.cidade || null, uf: onde.uf || null, anuncio: null }, 200);
  }
};

export const config = { path: "/ads/*" };
