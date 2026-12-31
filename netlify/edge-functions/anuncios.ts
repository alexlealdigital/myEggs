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
//   /ads/cep?cep=72800000              cidade, estado e bairro do CEP + cidades vizinhas
//   POST /ads/cadastro                 cadastro do lojista (entra como pendente)
//   /ads/painel?t=TOKEN                números do anúncio para o painel do anunciante
//
// Cidades vizinhas: no DF e no Entorno, a RIDE-DF (lista abaixo); no resto
// do Brasil, a "região geográfica imediata" do IBGE da cidade do CEP.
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

/** RIDE-DF (Lei Complementar 163/2018): o DF e as cidades do Entorno. `perto` = vem marcada. */
const RIDE_DF: { uf: string; cidade: string; perto?: boolean }[] = [
  { uf: "DF", cidade: "Brasília", perto: true },
  { uf: "GO", cidade: "Águas Lindas de Goiás", perto: true },
  { uf: "GO", cidade: "Cidade Ocidental", perto: true },
  { uf: "GO", cidade: "Formosa", perto: true },
  { uf: "GO", cidade: "Luziânia", perto: true },
  { uf: "GO", cidade: "Novo Gama", perto: true },
  { uf: "GO", cidade: "Planaltina", perto: true },
  { uf: "GO", cidade: "Santo Antônio do Descoberto", perto: true },
  { uf: "GO", cidade: "Valparaíso de Goiás", perto: true },
  { uf: "GO", cidade: "Abadiânia" },
  { uf: "GO", cidade: "Água Fria de Goiás" },
  { uf: "GO", cidade: "Alexânia" },
  { uf: "GO", cidade: "Alto Paraíso de Goiás" },
  { uf: "GO", cidade: "Alvorada do Norte" },
  { uf: "GO", cidade: "Barro Alto" },
  { uf: "GO", cidade: "Cabeceiras" },
  { uf: "GO", cidade: "Cavalcante" },
  { uf: "GO", cidade: "Cocalzinho de Goiás" },
  { uf: "GO", cidade: "Corumbá de Goiás" },
  { uf: "GO", cidade: "Cristalina" },
  { uf: "GO", cidade: "Flores de Goiás" },
  { uf: "GO", cidade: "Goianésia" },
  { uf: "GO", cidade: "Mimoso de Goiás" },
  { uf: "GO", cidade: "Niquelândia" },
  { uf: "GO", cidade: "Padre Bernardo" },
  { uf: "GO", cidade: "Pirenópolis" },
  { uf: "GO", cidade: "São João d'Aliança" },
  { uf: "GO", cidade: "Simolândia" },
  { uf: "GO", cidade: "Vila Boa" },
  { uf: "GO", cidade: "Vila Propício" },
  { uf: "MG", cidade: "Arinos" },
  { uf: "MG", cidade: "Buritis" },
  { uf: "MG", cidade: "Cabeceira Grande" },
  { uf: "MG", cidade: "Unaí" },
];

const semAcento = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const naRide = (uf: string, cidade: string) =>
  RIDE_DF.some((c) => c.uf === uf && semAcento(c.cidade) === semAcento(cidade));

interface Vizinha {
  uf: string;
  cidade: string;
  marcada: boolean;
}

async function buscarJson(url: string): Promise<any> {
  const r = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}

/** CEP -> cidade, estado, bairro e vizinhas (sem a própria cidade). */
async function consultarCep(cep: string) {
  const v = await buscarJson(`https://viacep.com.br/ws/${cep}/json/`);
  if (!v || v.erro) return null;
  const uf = String(v.uf || "").toUpperCase();
  const cidade = String(v.localidade || "");
  const bairro = String(v.bairro || "");
  let vizinhas: Vizinha[] = [];
  let regiao = "";
  if (naRide(uf, cidade)) {
    regiao = "DF e Entorno";
    vizinhas = RIDE_DF.map((c) => ({ uf: c.uf, cidade: c.cidade, marcada: !!c.perto }));
  } else if (v.ibge) {
    try {
      const m = await buscarJson(`https://servicodados.ibge.gov.br/api/v1/localidades/municipios/${v.ibge}`);
      const ri = m?.["regiao-imediata"];
      if (ri?.id) {
        regiao = String(ri.nome || "");
        const lista = await buscarJson(`https://servicodados.ibge.gov.br/api/v1/localidades/regioes-imediatas/${ri.id}/municipios`);
        // região imediata grande: vem tudo desmarcado, o lojista escolhe
        const marcar = Array.isArray(lista) && lista.length <= 15;
        vizinhas = (Array.isArray(lista) ? lista : []).map((x: any) => ({
          uf: String(x?.["regiao-imediata"]?.["regiao-intermediaria"]?.UF?.sigla || uf),
          cidade: String(x?.nome || ""),
          marcada: marcar,
        }));
      }
    } catch (e) {
      console.error("ibge:", (e as Error).message);
    }
  }
  vizinhas = vizinhas
    .filter((c) => c.cidade && !(c.uf === uf && semAcento(c.cidade) === semAcento(cidade)))
    .sort((a, b) => Number(b.marcada) - Number(a.marcada) || a.cidade.localeCompare(b.cidade, "pt-BR"));
  return { cep, uf, cidade, bairro, regiao, vizinhas };
}

const LIMITE_LOGO = 400_000; // bytes do data URL (a página já reduz para 256 px)

/** Sobe o logo (data URL) para o Storage público "anuncios" e devolve o link. */
async function subirLogo(dataUrl: string): Promise<string | null> {
  const m = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m || dataUrl.length > LIMITE_LOGO) return null;
  const tipo = m[1];
  const bytes = Uint8Array.from(atob(m[2]), (ch) => ch.charCodeAt(0));
  const ext = tipo === "image/png" ? "png" : tipo === "image/jpeg" ? "jpg" : "webp";
  const nome = `logos/${crypto.randomUUID()}.${ext}`;
  const url = (Netlify.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
  const chave = Netlify.env.get("SUPABASE_SERVICE_KEY") || "";
  const headers: Record<string, string> = { apikey: chave, "content-type": tipo, "x-upsert": "false" };
  if (chave.startsWith("eyJ")) headers.authorization = `Bearer ${chave}`;
  const r = await fetch(`${url}/storage/v1/object/anuncios/${nome}`, {
    method: "POST",
    headers,
    body: bytes,
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) {
    console.error("logo:", r.status, (await r.text()).slice(0, 160));
    return null;
  }
  return `${url}/storage/v1/object/public/anuncios/${nome}`;
}

const limpo = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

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

    if (rota === "cep") {
      const cep = (url.searchParams.get("cep") || "").replace(/\D/g, "");
      if (!/^[0-9]{8}$/.test(cep)) return json({ ok: false, erro: "CEP inválido" }, 400);
      const r = await consultarCep(cep);
      if (!r) return json({ ok: false, erro: "CEP não encontrado. Use o CEP da rua da loja." }, 404);
      return json({ ok: true, ...r });
    }

    if (rota === "cadastro") {
      if (req.method !== "POST") return json({ ok: false, erro: "use POST" }, 405);
      const b = await req.json().catch(() => null);
      if (!b || typeof b !== "object") return json({ ok: false, erro: "dados inválidos" }, 400);
      if (b.site) return json({ ok: true, id: null }); // armadilha para robô (campo escondido)
      const anunciante = limpo(b.anunciante, 40);
      const titulo = limpo(b.titulo, 48);
      const texto = limpo(b.texto, 100);
      const cupom = limpo(b.cupom, 20).toUpperCase().replace(/[^A-Z0-9-]/g, "");
      const responsavel = limpo(b.responsavel, 60);
      const zap = String(b.whatsapp || "").replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, "");
      const cep = String(b.cep || "").replace(/\D/g, "");
      const jogo = JOGO_VALIDO.test(String(b.jogo || "")) ? String(b.jogo) : "myeggs";
      // arte da galeria (frontend/anuncios.js, RAMOS): "pizzaria-1"
      const fundo = /^[a-z]{3,20}-[1-9]$/.test(String(b.fundo || "")) ? String(b.fundo) : null;
      const erros: string[] = [];
      if (!anunciante) erros.push("o nome da loja");
      if (!titulo) erros.push("a oferta");
      if (!/^\d{10,11}$/.test(zap)) erros.push("um WhatsApp com DDD");
      if (!/^\d{8}$/.test(cep)) erros.push("o CEP");
      if (b.regras !== true) erros.push("o aceite das regras");
      if (erros.length) return json({ ok: false, erro: "Faltou " + erros.join(", ") + "." }, 400);

      // a cidade vem do CEP (o navegador não escolhe a cidade principal)
      const local = await consultarCep(cep);
      if (!local) return json({ ok: false, erro: "Não achei esse CEP. Use o CEP da rua da loja." }, 400);
      const escolhidas = (Array.isArray(b.vizinhas) ? b.vizinhas : [])
        .map((c: unknown) => String(c))
        .filter((c: string) => /^[A-Z]{2}\|.{2,60}$/.test(c))
        .slice(0, 39);
      const cidades = [`${local.uf}|${local.cidade}`, ...escolhidas];

      const imagem = typeof b.logo === "string" && b.logo ? await subirLogo(b.logo) : null;
      const r = (await rpc("ads_cadastrar", {
        p_jogo: jogo,
        p_anunciante: anunciante,
        p_titulo: titulo,
        p_texto: texto || null,
        p_cupom: cupom || null,
        p_whatsapp: "55" + zap,
        p_responsavel: responsavel || null,
        p_cep: cep,
        p_bairro: local.bairro || null,
        p_uf: local.uf,
        p_cidade: local.cidade,
        p_cidades: cidades,
        p_imagem_url: imagem,
        p_fundo: fundo,
      })) as { id: string; painel?: string } | null;
      return json({
        ok: true,
        id: r?.id ?? null,
        painel: r?.painel ? `/anuncie/painel/?t=${r.painel}` : null,
        cidade: local.cidade,
        uf: local.uf,
        cidades: cidades.length,
      });
    }

    if (rota === "painel") {
      const t = url.searchParams.get("t") || "";
      if (!ID_VALIDO.test(t)) return json({ ok: false, erro: "Link de painel inválido." }, 400);
      const p = await rpc("ads_painel", { p_token: t });
      if (!p) return json({ ok: false, erro: "Não achei esse anúncio." }, 404);
      return json({ ok: true, ...(p as Record<string, unknown>) });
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
    if (rota === "cadastro") return json({ ok: false, erro: "Não consegui salvar agora. Tente de novo em instantes." }, 503);
    if (rota === "cep") return json({ ok: false, erro: "Não consegui consultar o CEP agora." }, 503);
    if (rota === "painel") return json({ ok: false, erro: "Não consegui abrir o painel agora." }, 503);
    if (rota === "clique") return Response.redirect(new URL("/", url).toString(), 302);
    return json({ ok: false, cidade: onde.cidade || null, uf: onde.uf || null, anuncio: null }, 200);
  }
};

export const config = { path: "/ads/*" };
