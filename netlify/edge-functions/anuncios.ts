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
//   /ads/clique?id=...&ir=mapa&q=...   conta o clique e abre o Google Maps no endereço da loja
//   /ads/numeros?jogo=myeggs           partidas dos últimos 7 dias (cidade, estado, Brasil)
//   /ads/cep?cep=72800000              cidade, estado e bairro do CEP + cidades vizinhas
//   POST /ads/cadastro                 cadastro do lojista (entra como pendente)
//   /ads/painel?t=TOKEN                números do anúncio para o painel do anunciante (link antigo)
//   /ads/config                        URL e chave publicável do Supabase (login do painel)
//
// Cidades vizinhas: no DF e no Entorno, a RIDE-DF (lista abaixo); no resto
// do Brasil, a "região geográfica imediata" do IBGE da cidade do CEP.
//
// Variáveis do site no Netlify (Site configuration > Environment variables):
//   SUPABASE_URL          https://opueaziqjfaaakfnbvin.supabase.co
//   SUPABASE_SERVICE_KEY  a mesma service_role / secret key do backend (nunca no front)
//   SUPABASE_PUBLISHABLE_KEY  a chave publicável (anon) do mesmo projeto: vai para o navegador
//                             no login do painel, e a RLS protege os dados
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

/**
 * Destino do botão do anúncio. Monta o link aqui, no servidor, a partir do que
 * o lojista digitou: só sai link para WhatsApp, Instagram, Facebook, site https
 * ou o mapa com o endereço da loja.
 */
type Destino = "whatsapp" | "instagram" | "facebook" | "site" | "mapa";
function montarDestino(
  destino: string,
  bruto: string,
  local: { cidade: string; uf: string; bairro?: string },
  endereco: string,
): { destino: Destino; link: string | null } | string {
  const v = String(bruto || "").trim();
  if (destino === "instagram") {
    const h = v.replace(/^https?:\/\/(www\.)?instagram\.com\//i, "").replace(/[/?#].*$/, "").replace(/^@/, "");
    if (!/^[A-Za-z0-9._]{1,30}$/.test(h)) return "o @ do Instagram";
    return { destino, link: `https://www.instagram.com/${h}/` };
  }
  if (destino === "facebook") {
    const resto = v.replace(/^(https?:\/\/)?((www|m|web)\.)?(facebook\.com|fb\.com)\//i, "");
    const perfil = /^profile\.php\?(?:.*&)?id=(\d{5,20})/i.exec(resto);
    if (perfil) return { destino, link: `https://www.facebook.com/profile.php?id=${perfil[1]}` };
    const p = resto.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/^\/+/, "");
    if (/^https?:\/\//i.test(p) || /\.(com|net|org|br)(\/|$)/i.test(p) || !/^[A-Za-z0-9.\-_/]{3,100}$/.test(p)) {
      return "a página do Facebook";
    }
    return { destino, link: `https://www.facebook.com/${p}` };
  }
  if (destino === "site") {
    let u: URL;
    try {
      // sem protocolo ou com http: vai como https (o botão só abre link seguro)
      u = new URL("https://" + v.replace(/^https?:\/\//i, ""));
    } catch {
      return "o endereço do site";
    }
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || /^\d+(\.\d+)+$/.test(host) ||
        host.endsWith(".local") || host === "localhost" || u.username || u.password || u.href.length > 200) {
      return "o endereço do site (com https)";
    }
    return { destino, link: u.href };
  }
  if (destino === "mapa") {
    if (endereco.length < 5) return "o endereço da loja";
    const q = [endereco, local.bairro, `${local.cidade} - ${local.uf}`].filter(Boolean).join(", ");
    return { destino, link: "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(q) };
  }
  return { destino: "whatsapp", link: null }; // o banco monta o wa.me com o WhatsApp da loja
}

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

/**
 * Conta do lojista no Supabase Auth deste projeto (e-mail + senha, padrão dos apps Broo).
 * E-mail novo: cria a conta já confirmada. E-mail que já tem conta: só segue se a senha
 * conferir. A senha vai direto para o Supabase Auth: não é gravada nem registrada aqui.
 */
async function garantirConta(email: string, senha: string): Promise<{ id: string } | { erro: string; status: number }> {
  const url = (Netlify.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
  const chave = Netlify.env.get("SUPABASE_SERVICE_KEY") || "";
  if (!url || !chave) throw new Error("Supabase não configurado no Netlify");
  const headers: Record<string, string> = { apikey: chave, "content-type": "application/json" };
  if (chave.startsWith("eyJ")) headers.authorization = `Bearer ${chave}`;

  const criar = await fetch(`${url}/auth/v1/admin/users`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password: senha, email_confirm: true }),
    signal: AbortSignal.timeout(6000),
  });
  const j = await criar.json().catch(() => ({})) as { id?: string; code?: string; error_code?: string; msg?: string };
  if (criar.ok && j.id) return { id: j.id };
  const codigo = String(j.error_code || j.code || "");
  if (criar.status === 429) return { erro: "Muitas tentativas. Espere alguns minutos.", status: 429 };
  if (codigo === "weak_password") return { erro: "Essa senha é fraca. Use pelo menos 8 caracteres, com letras e números.", status: 400 };
  if (codigo !== "email_exists" && !/already been registered|already registered/i.test(String(j.msg || ""))) {
    throw new Error(`auth criar: ${criar.status} ${codigo}`);
  }

  // já tem conta: confere a senha dessa conta
  const entrar = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: chave, "content-type": "application/json" },
    body: JSON.stringify({ email, password: senha }),
    signal: AbortSignal.timeout(6000),
  });
  const s = await entrar.json().catch(() => ({})) as { user?: { id?: string } };
  if (entrar.ok && s.user?.id) return { id: s.user.id };
  if (entrar.status === 429) return { erro: "Muitas tentativas. Espere alguns minutos.", status: 429 };
  return {
    erro: "Esse e-mail já tem conta. Use a senha dessa conta ou toque em \"Esqueci minha senha\" no painel.",
    status: 400,
  };
}

/**
 * Filtro do anúncio instantâneo: palavra de categoria proibida pelos termos manda o
 * anúncio para conferência (status 'pendente') em vez de publicar na hora.
 * Na dúvida, segura: um falso alarme só atrasa um anúncio; um erro publicaria algo proibido.
 */
const PROIBIDO = new RegExp(
  "\\b(" + [
    // política (o jogo é paródia política: anúncio nunca pode parecer apoio)
    "candidat\\w*", "elei[cç][aã]o", "eleitor\\w*", "vote", "votem?", "partido", "deputad\\w*", "senador\\w*",
    "vereador\\w*", "prefeit[oa]", "governador\\w*", "presidente", "bolsonar\\w*", "lula", "pt", "pl", "psol", "mdb",
    // bebida alcoólica e tabaco
    "cerveja\\w*", "chopp?", "vinhos?", "cacha[cç]a", "vodka", "whisky", "u[ií]sque", "gin", "drinks?", "bebidas? alco[oó]lic\\w*",
    "cigarr\\w*", "vapes?", "pods?", "tabacaria", "narguil[eé]", "ess[eê]ncia", "charutos?",
    // apostas, rifas, armas, adulto
    "apostas?", "bets?", "cassinos?", "tigrinho", "rifas?", "sorteios?", "bicho", "armas?", "muni[cç][aã]o", "pistolas?",
    "er[oó]tic\\w*", "sexy?", "sexshop", "acompanhantes?", "\\+18", "adult[oa]s?",
    // saúde e dinheiro fácil
    "rem[eé]dios?", "emagre\\w*", "cura", "curar", "ozempic", "renda extra", "ganhe dinheiro", "dinheiro f[aá]cil",
    "investimento garantido", "cripto\\w*", "pix gr[aá]tis",
  ].join("|") + ")\\b",
  "i",
);
function precisaConferir(...textos: string[]): boolean {
  return PROIBIDO.test(textos.filter(Boolean).join(" \n "));
}

/** Configuração pública do Supabase para o login no navegador (a chave publicável não é segredo). */
function configPublica() {
  return {
    url: (Netlify.env.get("SUPABASE_URL") || "").replace(/\/+$/, ""),
    chave: Netlify.env.get("SUPABASE_PUBLISHABLE_KEY") || "",
  };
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
      if (url.searchParams.get("ir") === "mapa") {
        // destino fixo (Google Maps): o texto só vira a busca, nunca o endereço do site
        const q = String(url.searchParams.get("q") || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 160);
        if (!link || !q) return Response.redirect(volta, 302);
        const mapa = "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(q);
        return new Response(null, { status: 302, headers: { location: mapa, "cache-control": "no-store" } });
      }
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
      const endereco = limpo(b.endereco, 80);
      const email = String(b.email || "").trim().toLowerCase().slice(0, 120);
      const senha = typeof b.senha === "string" ? b.senha : "";
      const erros: string[] = [];
      if (!anunciante) erros.push("o nome da loja");
      if (!titulo) erros.push("a oferta");
      if (!/^\d{10,11}$/.test(zap)) erros.push("um WhatsApp com DDD");
      if (!/^\d{8}$/.test(cep)) erros.push("o CEP");
      if (!/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(email)) erros.push("um e-mail válido");
      if (senha.length < 8 || senha.length > 72) erros.push("uma senha com pelo menos 8 caracteres");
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

      const dest = montarDestino(String(b.destino || "whatsapp"), String(b.destino_link || ""), local, endereco);
      if (typeof dest === "string") return json({ ok: false, erro: "Confira " + dest + "." }, 400);

      const conta = await garantirConta(email, senha);
      if ("erro" in conta) return json({ ok: false, erro: conta.erro }, conta.status);

      const imagem = typeof b.logo === "string" && b.logo ? await subirLogo(b.logo) : null;
      let r: { id: string; painel?: string } | null;
      try {
        r = (await rpc("ads_cadastrar", {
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
        p_destino: dest.destino,
        p_link: dest.link,
        p_endereco: endereco || null,
        p_user: conta.id,
        p_email: email,
      })) as { id: string; painel?: string } | null;
      } catch (e) {
        if (/ja_tem_anuncio/.test(String(e))) {
          return json({ ok: false, erro: "Esse e-mail já tem um anúncio. Entre no painel para ver ou mudar.", painel: "/anuncie/painel/" }, 409);
        }
        throw e;
      }
      // anúncio instantâneo: publica na hora, a não ser que o filtro peça conferência
      const conferir = precisaConferir(anunciante, titulo, texto, cupom, endereco, String(b.destino_link || ""));
      let noAr = false;
      if (r?.id && !conferir) noAr = (await rpc("ads_publicar", { p_id: r.id })) === true;
      return json({
        ok: true,
        id: r?.id ?? null,
        no_ar: noAr,
        logo_em_conferencia: !!imagem,
        painel: "/anuncie/painel/",
        cidade: local.cidade,
        uf: local.uf,
        cidades: cidades.length,
      });
    }

    if (rota === "config") return json({ ok: true, ...configPublica() });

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
