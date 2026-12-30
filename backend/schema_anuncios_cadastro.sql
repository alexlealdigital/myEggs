-- =====================================================================
-- Broo Anúncios — passo 2: cadastro feito pelo próprio lojista
-- Projeto Supabase: myEggs (opueaziqjfaaakfnbvin)
-- Rode DEPOIS do schema_anuncios.sql. Cole tudo no SQL Editor e "Run".
-- Pode rodar mais de uma vez: é idempotente.
--
-- O que muda
--   * O lojista se cadastra sozinho em /anuncie/cadastrar/: CEP da loja
--     (a cidade e o estado vêm do CEP), oferta, cupom, logo e as cidades
--     vizinhas onde quer aparecer.
--   * Todo cadastro entra como "pendente" e só aparece no jogo depois que
--     você muda o status para "aprovado" (Table Editor > ads_anuncios).
--   * Um anúncio pode valer para várias cidades de estados diferentes
--     (coluna "cidades", ex.: Brasília + Luziânia + Valparaíso).
-- =====================================================================

alter table public.ads_anuncios add column if not exists status text not null default 'aprovado';
alter table public.ads_anuncios add column if not exists cidades text[];          -- 'UF|cidade' normalizada: 'GO|luziania'
alter table public.ads_anuncios add column if not exists cep text;
alter table public.ads_anuncios add column if not exists bairro text;
alter table public.ads_anuncios add column if not exists responsavel text;
alter table public.ads_anuncios add column if not exists whatsapp text;           -- só dígitos, com 55 e DDD
alter table public.ads_anuncios add column if not exists aceitou_regras_em timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'ads_anuncios_status_chk') then
    alter table public.ads_anuncios
      add constraint ads_anuncios_status_chk check (status in ('pendente', 'aprovado', 'recusado', 'pausado'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ads_anuncios_cep_chk') then
    alter table public.ads_anuncios
      add constraint ads_anuncios_cep_chk check (cep is null or cep ~ '^[0-9]{8}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ads_anuncios_whatsapp_chk') then
    alter table public.ads_anuncios
      add constraint ads_anuncios_whatsapp_chk check (whatsapp is null or whatsapp ~ '^55[0-9]{10,11}$');
  end if;
end $$;

create index if not exists ads_anuncios_pendentes_idx
  on public.ads_anuncios (criado_em desc) where status = 'pendente';

-- ---------------------------------------------------------------------
-- Sorteio (substitui o do passo 1): agora respeita o status e a lista
-- de cidades. Pesos: cidade (ou lista de cidades) 3x, estado 2x, Brasil 1x.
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
  v_chave text := coalesce(upper(nullif(trim(p_uf), '')), '') || '|' || coalesce(public.ads_norm(p_cidade), '');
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

  select a.* into v_ad
    from public.ads_anuncios a
   where a.ativo
     and a.status = 'aprovado'
     and (a.jogo = p_jogo or a.jogo = '*')
     and v_hoje >= a.inicio
     and (a.fim is null or v_hoje <= a.fim)
     and (a.pais is null or a.pais = v_pais)
     and (
           (a.cidades is not null and v_cid <> '' and v_chave = any(a.cidades))
        or (a.cidades is null
            and (a.uf is null or a.uf = v_uf)
            and (a.cidade is null or public.ads_norm(a.cidade) = v_cid))
     )
   order by -ln(1 - random())
            / ((case when a.cidades is not null or a.cidade is not null then 3
                     when a.uf is not null then 2 else 1 end) * a.peso)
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
    'bairro',     v_ad.bairro,
    'whatsapp',   v_ad.link ~ '^https://(wa\.me|api\.whatsapp\.com)/',
    'local',      (v_ad.cidades is not null or v_ad.cidade is not null or v_ad.uf is not null)
  ));
end;
$$;

-- ---------------------------------------------------------------------
-- RPC: cadastro do lojista (entra como pendente)
--   p_cidades: lista 'UF|Nome da cidade' (a da loja e as vizinhas escolhidas)
-- ---------------------------------------------------------------------
create or replace function public.ads_cadastrar(
  p_jogo        text,
  p_anunciante  text,
  p_titulo      text,
  p_texto       text,
  p_cupom       text,
  p_whatsapp    text,
  p_responsavel text,
  p_cep         text,
  p_bairro      text,
  p_uf          text,
  p_cidade      text,
  p_cidades     text[],
  p_imagem_url  text
)
returns json
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_zap     text := regexp_replace(coalesce(p_whatsapp, ''), '\D', '', 'g');
  v_cidades text[];
  v_id      uuid;
  v_hoje    int;
begin
  -- freio contra enxurrada: no máximo 300 cadastros pendentes por dia
  select count(*) into v_hoje
    from public.ads_anuncios
   where status = 'pendente' and criado_em > now() - interval '1 day';
  if v_hoje >= 300 then
    raise exception 'muitos cadastros hoje, tente amanhã';
  end if;

  if left(v_zap, 2) <> '55' then v_zap := '55' || v_zap; end if;

  -- 'GO|Luziânia' -> 'GO|luziania' (sem repetir, no máximo 40)
  select array_agg(distinct upper(split_part(c, '|', 1)) || '|' || public.ads_norm(split_part(c, '|', 2)))
    into v_cidades
    from (select unnest(coalesce(p_cidades, '{}'::text[])) as c limit 40) x
   where split_part(c, '|', 1) ~* '^[a-z]{2}$' and public.ads_norm(split_part(c, '|', 2)) is not null;

  insert into public.ads_anuncios (
    jogo, anunciante, titulo, texto, cupom, link, imagem_url,
    pais, uf, cidade, cidades, cep, bairro, responsavel, whatsapp,
    status, ativo, aceitou_regras_em
  ) values (
    coalesce(nullif(p_jogo, ''), 'myeggs'),
    trim(p_anunciante), trim(p_titulo), nullif(trim(coalesce(p_texto, '')), ''),
    nullif(upper(trim(coalesce(p_cupom, ''))), ''),
    'https://wa.me/' || v_zap,
    p_imagem_url,
    'BR', upper(p_uf), trim(p_cidade), v_cidades,
    regexp_replace(coalesce(p_cep, ''), '\D', '', 'g'),
    nullif(trim(coalesce(p_bairro, '')), ''),
    nullif(trim(coalesce(p_responsavel, '')), ''),
    v_zap,
    'pendente', true, now()
  )
  returning id into v_id;

  return json_build_object('id', v_id);
end;
$$;

revoke all on function public.ads_cadastrar(text, text, text, text, text, text, text, text, text, text, text, text[], text)
  from public, anon, authenticated;
grant execute on function public.ads_cadastrar(text, text, text, text, text, text, text, text, text, text, text, text[], text)
  to service_role;
revoke all on function public.ads_partida(text, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.ads_partida(text, text, text, text, boolean) to service_role;

-- =====================================================================
-- Aprovar os cadastros
--   Ver os pendentes:
--     select id, criado_em, anunciante, titulo, cupom, cidade, uf, cidades, whatsapp, responsavel
--       from ads_anuncios where status = 'pendente' order by criado_em desc;
--   Aprovar um:
--     update ads_anuncios set status = 'aprovado' where id = 'ID-DO-ANUNCIO';
--   Recusar:
--     update ads_anuncios set status = 'recusado' where id = 'ID-DO-ANUNCIO';
-- =====================================================================
