-- =====================================================================
-- Broo Anúncios — anúncios por cidade dentro dos jogos (teste no myEggs)
-- Projeto Supabase: myEggs (opueaziqjfaaakfnbvin)
-- Cole tudo no SQL Editor do Supabase e clique em "Run".
-- Pode rodar mais de uma vez: é idempotente. Não mexe nas tabelas myeggs_*.
--
-- Como funciona
--   * Cada partida conta 1 na cidade de quem joga (ads_partidas_dia). A
--     cidade vem do Netlify (endereço de internet), sem guardar IP nem nada
--     da pessoa: só a soma por jogo, dia e cidade.
--   * No fim da partida o jogo mostra um anúncio sorteado entre os ativos
--     daquela cidade, do estado e do Brasil inteiro. Os da cidade pesam 3x,
--     os do estado 2x e os nacionais 1x (vezes o "peso" de cada anúncio).
--     Sem anunciante, o jogo mostra "Sua loja aqui".
--   * Exibição (o cartão apareceu na tela) e clique contam por anúncio,
--     dia e cidade (ads_eventos_dia).
--   * Tudo é multijogo (coluna "jogo"): o mesmo sistema serve para os
--     próximos games. jogo = '*' aparece em todos.
--
-- Segurança: RLS ligado e sem políticas públicas. Só a função do Netlify
-- (com a service_role / secret key, guardada nas variáveis do site) chama
-- as funções abaixo. O navegador nunca fala direto com o Supabase.
-- =====================================================================

create extension if not exists unaccent with schema extensions;

-- "Brasília " -> "brasilia" (compara cidade sem acento e sem maiúscula)
create or replace function public.ads_norm(p text)
returns text
language sql
stable
set search_path = public, extensions
as $$
  select nullif(lower(extensions.unaccent(trim(coalesce(p, '')))), '');
$$;

-- ---------------------------------------------------------------------
-- Anúncios (cadastrados pelo Table Editor do Supabase, por enquanto)
-- ---------------------------------------------------------------------
create table if not exists public.ads_anuncios (
  id          uuid primary key default gen_random_uuid(),
  jogo        text not null default 'myeggs',          -- 'myeggs' ou '*' (todos os jogos)
  anunciante  text not null check (char_length(anunciante) between 1 and 40),
  titulo      text not null check (char_length(titulo) between 1 and 48),
  texto       text check (char_length(texto) <= 100),
  imagem_url  text check (imagem_url is null or imagem_url ~ '^https://'),
  link        text not null check (link ~ '^https://'), -- site ou https://wa.me/55DDDNUMERO
  cupom       text check (char_length(cupom) <= 20),
  pais        text default 'BR',                       -- null = qualquer país
  uf          text check (uf is null or uf ~ '^[A-Z]{2}$'), -- 'DF'; null = Brasil inteiro
  cidade      text,                                    -- 'Brasília'; null = o estado inteiro
  peso        smallint not null default 1 check (peso between 1 and 10),
  inicio      date not null default ((now() at time zone 'America/Sao_Paulo')::date),
  fim         date,                                    -- null = sem data para acabar
  ativo       boolean not null default true,
  criado_em   timestamptz not null default now()
);

create index if not exists ads_anuncios_ativos_idx
  on public.ads_anuncios (jogo, uf) where ativo;

-- ---------------------------------------------------------------------
-- Partidas por jogo, dia e cidade (sem dado pessoal)
-- ---------------------------------------------------------------------
create table if not exists public.ads_partidas_dia (
  jogo      text not null,
  dia       date not null,
  pais      text not null default '',
  uf        text not null default '',
  cidade    text not null default '',   -- normalizada (ads_norm); '' = desconhecida
  partidas  bigint not null default 0,
  primary key (jogo, dia, pais, uf, cidade)
);

create index if not exists ads_partidas_dia_uf_idx
  on public.ads_partidas_dia (jogo, uf, dia desc);

-- ---------------------------------------------------------------------
-- Exibições e cliques por anúncio, dia e cidade
-- ---------------------------------------------------------------------
create table if not exists public.ads_eventos_dia (
  anuncio_id  uuid not null references public.ads_anuncios(id) on delete cascade,
  dia         date not null,
  cidade      text not null default '',
  exibicoes   bigint not null default 0,
  cliques     bigint not null default 0,
  primary key (anuncio_id, dia, cidade)
);

-- ---------------------------------------------------------------------
-- RPC: começa uma partida (conta na cidade) e sorteia o anúncio
-- ---------------------------------------------------------------------
create or replace function public.ads_partida(
  p_jogo    text,
  p_pais    text,
  p_uf      text,
  p_cidade  text,
  p_contar  boolean default true
)
returns json
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_hoje  date := (now() at time zone 'America/Sao_Paulo')::date;
  v_pais  text := coalesce(upper(nullif(trim(p_pais), '')), '');
  v_uf    text := coalesce(upper(nullif(trim(p_uf), '')), '');
  v_cid   text := coalesce(public.ads_norm(p_cidade), '');
  v_ad    public.ads_anuncios%rowtype;
begin
  if p_jogo is null or p_jogo !~ '^[a-z0-9-]{2,30}$' then
    return json_build_object('anuncio', null);
  end if;

  if p_contar then
    insert into public.ads_partidas_dia (jogo, dia, pais, uf, cidade, partidas)
    values (p_jogo, v_hoje, v_pais, v_uf, v_cid, 1)
    on conflict (jogo, dia, pais, uf, cidade)
    do update set partidas = public.ads_partidas_dia.partidas + 1;
  end if;

  -- sorteio com peso: cidade 3x, estado 2x, Brasil 1x (vezes o peso)
  select a.* into v_ad
    from public.ads_anuncios a
   where a.ativo
     and (a.jogo = p_jogo or a.jogo = '*')
     and v_hoje >= a.inicio
     and (a.fim is null or v_hoje <= a.fim)
     and (a.pais is null or a.pais = v_pais)
     and (a.uf is null or a.uf = v_uf)
     and (a.cidade is null or public.ads_norm(a.cidade) = v_cid)
   order by -ln(1 - random())
            / ((case when a.cidade is not null then 3 when a.uf is not null then 2 else 1 end) * a.peso)
   limit 1;

  if not found then
    return json_build_object('anuncio', null);
  end if;

  return json_build_object('anuncio', json_build_object(
    'id',         v_ad.id,
    'anunciante', v_ad.anunciante,
    'titulo',     v_ad.titulo,
    'texto',      v_ad.texto,
    'imagem_url', v_ad.imagem_url,
    'cupom',      v_ad.cupom,
    'whatsapp',   v_ad.link ~ '^https://(wa\.me|api\.whatsapp\.com)/',
    'local',      (v_ad.cidade is not null or v_ad.uf is not null)
  ));
end;
$$;

-- ---------------------------------------------------------------------
-- RPC: o cartão apareceu na tela (exibição)
-- ---------------------------------------------------------------------
create or replace function public.ads_visto(p_id uuid, p_cidade text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_hoje date := (now() at time zone 'America/Sao_Paulo')::date;
begin
  if not exists (select 1 from public.ads_anuncios where id = p_id) then
    return;
  end if;
  insert into public.ads_eventos_dia (anuncio_id, dia, cidade, exibicoes)
  values (p_id, v_hoje, coalesce(public.ads_norm(p_cidade), ''), 1)
  on conflict (anuncio_id, dia, cidade)
  do update set exibicoes = public.ads_eventos_dia.exibicoes + 1;
end;
$$;

-- ---------------------------------------------------------------------
-- RPC: clique (conta e devolve o link do anunciante)
-- ---------------------------------------------------------------------
create or replace function public.ads_clique(p_id uuid, p_cidade text)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_hoje date := (now() at time zone 'America/Sao_Paulo')::date;
  v_link text;
begin
  select link into v_link from public.ads_anuncios where id = p_id;
  if v_link is null then
    return null;
  end if;
  insert into public.ads_eventos_dia (anuncio_id, dia, cidade, cliques)
  values (p_id, v_hoje, coalesce(public.ads_norm(p_cidade), ''), 1)
  on conflict (anuncio_id, dia, cidade)
  do update set cliques = public.ads_eventos_dia.cliques + 1;
  return v_link;
end;
$$;

-- ---------------------------------------------------------------------
-- RPC: números para a página "Anuncie" (últimos 7 dias)
-- ---------------------------------------------------------------------
create or replace function public.ads_numeros(p_jogo text, p_uf text, p_cidade text)
returns json
language sql
security definer
set search_path = public, extensions
as $$
  with semana as (
    select uf, cidade, partidas
      from public.ads_partidas_dia
     where jogo = p_jogo
       and dia > (now() at time zone 'America/Sao_Paulo')::date - 7
  )
  select json_build_object(
    'semana_cidade', coalesce((select sum(partidas) from semana
                                where uf = upper(coalesce(p_uf, ''))
                                  and cidade = coalesce(public.ads_norm(p_cidade), '-')), 0),
    'semana_uf',     coalesce((select sum(partidas) from semana
                                where uf = upper(coalesce(p_uf, '-'))), 0),
    'semana_brasil', coalesce((select sum(partidas) from semana), 0)
  );
$$;

-- ---------------------------------------------------------------------
-- Segurança
-- ---------------------------------------------------------------------
alter table public.ads_anuncios     enable row level security;
alter table public.ads_partidas_dia enable row level security;
alter table public.ads_eventos_dia  enable row level security;

revoke all on function public.ads_partida(text, text, text, text, boolean) from public, anon, authenticated;
revoke all on function public.ads_visto(uuid, text)                       from public, anon, authenticated;
revoke all on function public.ads_clique(uuid, text)                      from public, anon, authenticated;
revoke all on function public.ads_numeros(text, text, text)               from public, anon, authenticated;
grant execute on function public.ads_partida(text, text, text, text, boolean) to service_role;
grant execute on function public.ads_visto(uuid, text)                       to service_role;
grant execute on function public.ads_clique(uuid, text)                      to service_role;
grant execute on function public.ads_numeros(text, text, text)               to service_role;

-- ---------------------------------------------------------------------
-- Pasta pública para as imagens dos anúncios (Storage > anuncios)
-- Suba a imagem lá e copie o link público para imagem_url.
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('anuncios', 'anuncios', true)
on conflict (id) do nothing;

-- =====================================================================
-- Consultas úteis (não precisam rodar agora)
--
-- Partidas por cidade nos últimos 7 dias:
--   select uf, cidade, sum(partidas) as partidas
--     from ads_partidas_dia
--    where jogo = 'myeggs' and dia > current_date - 7
--    group by uf, cidade order by partidas desc limit 30;
--
-- Cadastrar um anúncio (exemplo, só em Brasília):
--   insert into ads_anuncios (anunciante, titulo, texto, link, cupom, uf, cidade)
--   values ('Padaria Exemplo', '10% no café da manhã', 'Mostre o cupom no caixa.',
--           'https://wa.me/5561900000000', 'OVO10', 'DF', 'Brasília');
--
-- Relatório de um anúncio:
--   select dia, sum(exibicoes) exibicoes, sum(cliques) cliques
--     from ads_eventos_dia where anuncio_id = 'ID-DO-ANUNCIO'
--    group by dia order by dia desc;
-- =====================================================================
