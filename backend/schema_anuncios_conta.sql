-- =====================================================================
-- Broo Anúncios — passo 5: conta do lojista, 7 dias grátis e Pix pela BrooStore
-- Projeto Supabase: myEggs (opueaziqjfaaakfnbvin)
-- Rode DEPOIS do schema_anuncios_botao.sql. Cole tudo e "Run".
-- Pode rodar mais de uma vez: é idempotente.
--
-- Como funciona:
--   * o lojista cria e-mail e senha no cadastro (Supabase Auth deste projeto);
--     um anúncio por conta;
--   * quando você aprova o anúncio, ele ganha 7 dias grátis (ativo_ate);
--   * o Pix de R$ 29,90 é pago no checkout da BrooStore; a BrooStore grava a
--     licença do e-mail na tabela licenses daqui, e cada licença nova soma os
--     dias comprados ao anúncio (o que sobrou do teste não se perde);
--   * passou do ativo_ate sem pagar, o anúncio sai do jogo sozinho.
-- =====================================================================

-- 1) Espelho das licenças da BrooStore (mesmo formato do BrooStock e do Vire Jogo)
create table if not exists public.licenses (
  email      text primary key,
  ativa      boolean not null default true,
  plano      text,
  is_trial   boolean not null default false,
  expira_em  timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.licenses enable row level security;
revoke all on public.licenses from anon, authenticated;

-- 2) Dono e validade do anúncio
alter table public.ads_anuncios add column if not exists user_id uuid references auth.users (id) on delete set null;
alter table public.ads_anuncios add column if not exists email text;
alter table public.ads_anuncios add column if not exists ativo_ate timestamptz;
create index if not exists ads_anuncios_user_idx on public.ads_anuncios (user_id);
create index if not exists ads_anuncios_email_idx on public.ads_anuncios (lower(email));

-- 3) Aprovou: começam os 7 dias grátis (uma vez só)
create or replace function public.ads_ao_aprovar()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status = 'aprovado' and new.user_id is not null and new.ativo_ate is null then
    new.ativo_ate := now() + interval '7 days';
  end if;
  return new;
end;
$$;
drop trigger if exists ads_ao_aprovar on public.ads_anuncios;
create trigger ads_ao_aprovar before insert or update of status on public.ads_anuncios
  for each row execute function public.ads_ao_aprovar();

-- 4) Licença nova ou renovada na BrooStore: soma os dias comprados ao anúncio do e-mail.
--    A BrooStore renova somando dias (expira nova = expira antiga + 30, ou agora + 30);
--    a diferença é o que foi comprado. Reenvio da mesma licença (reconciliação) soma 0.
create or replace function public.ads_ao_licenciar()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_antes  timestamptz := case when tg_op = 'UPDATE' then old.expira_em end;
  v_base   timestamptz := greatest(coalesce(v_antes, now()), now());
  v_somar  interval;
begin
  if new.ativa is false then
    -- licença cancelada na BrooStore: o anúncio sai agora
    update public.ads_anuncios set ativo_ate = least(coalesce(ativo_ate, now()), now())
     where lower(email) = lower(new.email) and user_id is not null;
    return new;
  end if;
  if new.expira_em is null or new.expira_em <= v_base then
    return new;
  end if;
  v_somar := new.expira_em - v_base;
  update public.ads_anuncios
     set ativo_ate = greatest(coalesce(ativo_ate, now()), now()) + v_somar
   where lower(email) = lower(new.email)
     and user_id is not null
     and status in ('pendente', 'aprovado', 'pausado');
  return new;
end;
$$;
drop trigger if exists ads_ao_licenciar on public.licenses;
create trigger ads_ao_licenciar after insert or update on public.licenses
  for each row execute function public.ads_ao_licenciar();

-- 5) Cadastro: agora com a conta (user_id e e-mail)
drop function if exists public.ads_cadastrar(text, text, text, text, text, text, text, text, text, text, text, text[], text, text, text, text, text);

create or replace function public.ads_cadastrar(
  p_jogo text, p_anunciante text, p_titulo text, p_texto text, p_cupom text,
  p_whatsapp text, p_responsavel text, p_cep text, p_bairro text, p_uf text,
  p_cidade text, p_cidades text[], p_imagem_url text, p_fundo text default null,
  p_destino text default 'whatsapp', p_link text default null, p_endereco text default null,
  p_user uuid default null, p_email text default null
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
  v_painel  uuid;
  v_hoje    int;
  v_destino text := case when p_destino in ('instagram', 'facebook', 'site', 'mapa') and p_link ~ '^https://' then p_destino else 'whatsapp' end;
begin
  select count(*) into v_hoje
    from public.ads_anuncios
   where status = 'pendente' and criado_em > now() - interval '1 day';
  if v_hoje >= 300 then
    raise exception 'muitos cadastros hoje, tente amanhã';
  end if;

  -- um anúncio por conta (cada anúncio é uma assinatura de R$ 29,90 no e-mail da conta)
  if p_user is not null and exists (
    select 1 from public.ads_anuncios
     where user_id = p_user and status in ('pendente', 'aprovado', 'pausado')
  ) then
    raise exception 'ja_tem_anuncio';
  end if;

  if left(v_zap, 2) <> '55' then v_zap := '55' || v_zap; end if;

  select array_agg(distinct upper(split_part(c, '|', 1)) || '|' || public.ads_norm(split_part(c, '|', 2)))
    into v_cidades
    from (select unnest(coalesce(p_cidades, '{}'::text[])) as c limit 40) x
   where split_part(c, '|', 1) ~* '^[a-z]{2}$' and public.ads_norm(split_part(c, '|', 2)) is not null;

  insert into public.ads_anuncios (
    jogo, anunciante, titulo, texto, cupom, link, destino, endereco, imagem_url, fundo,
    pais, uf, cidade, cidades, cep, bairro, responsavel, whatsapp,
    status, ativo, aceitou_regras_em, user_id, email
  ) values (
    coalesce(nullif(p_jogo, ''), 'myeggs'),
    trim(p_anunciante), trim(p_titulo), nullif(trim(coalesce(p_texto, '')), ''),
    nullif(upper(trim(coalesce(p_cupom, ''))), ''),
    case when v_destino = 'whatsapp' then 'https://wa.me/' || v_zap else left(p_link, 300) end,
    v_destino,
    nullif(left(trim(coalesce(p_endereco, '')), 80), ''),
    p_imagem_url,
    case when p_fundo ~ '^[a-z]{3,20}-[1-9]$' then p_fundo end,
    'BR', upper(p_uf), trim(p_cidade), v_cidades,
    regexp_replace(coalesce(p_cep, ''), '\D', '', 'g'),
    nullif(trim(coalesce(p_bairro, '')), ''),
    nullif(trim(coalesce(p_responsavel, '')), ''),
    v_zap,
    'pendente', true, now(), p_user, nullif(lower(trim(coalesce(p_email, ''))), '')
  )
  returning id, painel_token into v_id, v_painel;

  return json_build_object('id', v_id, 'painel', v_painel);
end;
$$;

-- 6) Sorteio: anúncio de lojista só com teste grátis ou Pix em dia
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
     -- anúncio de lojista só aparece no teste grátis ou com o Pix em dia
     and (a.user_id is null or (a.ativo_ate is not null and a.ativo_ate > now()))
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
    'fundo',      v_ad.fundo,
    'destino',    coalesce(v_ad.destino, 'whatsapp'),
    'endereco',   v_ad.endereco,
    'cidade',     v_ad.cidade,
    'uf',         v_ad.uf,
    'cupom',      v_ad.cupom,
    'bairro',     v_ad.bairro,
    'whatsapp',   v_ad.link ~ '^https://(wa\.me|api\.whatsapp\.com)/',
    'local',      (v_ad.cidades is not null or v_ad.cidade is not null or v_ad.uf is not null)
  ));
end;
$$;

-- 7) Painel do lojista logado (chamado pelo navegador com a sessão dele)
create or replace function public.ads_minha_conta()
returns json
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid    uuid := auth.uid();
  v_ad     public.ads_anuncios%rowtype;
  v_painel json;
  v_pago   boolean;
begin
  if v_uid is null then
    return null;
  end if;
  select * into v_ad from public.ads_anuncios
   where user_id = v_uid order by criado_em desc limit 1;
  if not found then
    return json_build_object('anuncio', null);
  end if;
  v_painel := public.ads_painel(v_ad.painel_token);
  select exists (select 1 from public.licenses l
                  where lower(l.email) = lower(v_ad.email) and l.is_trial is false)
    into v_pago;
  return json_build_object(
    'anuncio', v_painel -> 'anuncio',
    'total',   v_painel -> 'total',
    'dias',    v_painel -> 'dias',
    'cidades', v_painel -> 'cidades',
    'conta', json_build_object(
      'email',     v_ad.email,
      'ativo_ate', v_ad.ativo_ate,
      'no_ar',     v_ad.status = 'aprovado' and v_ad.ativo and v_ad.ativo_ate > now(),
      'ja_pagou',  v_pago,
      'dias_restantes', case when v_ad.ativo_ate is null then null
                             else greatest(0, ceil(extract(epoch from (v_ad.ativo_ate - now())) / 86400))::int end
    )
  );
end;
$$;

revoke all on function public.ads_ao_licenciar() from public, anon, authenticated;
revoke all on function public.ads_cadastrar(text, text, text, text, text, text, text, text, text, text, text, text[], text, text, text, text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.ads_cadastrar(text, text, text, text, text, text, text, text, text, text, text, text[], text, text, text, text, text, uuid, text) to service_role;
revoke all on function public.ads_partida(text, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.ads_partida(text, text, text, text, boolean) to service_role;
revoke all on function public.ads_minha_conta() from public, anon;
grant execute on function public.ads_minha_conta() to authenticated;

-- Conferência (aparece no resultado do SQL Editor):
select
  (select count(*) from information_schema.columns where table_name = 'ads_anuncios' and column_name in ('user_id', 'email', 'ativo_ate')) as colunas_novas,
  (select count(*) from pg_proc where proname in ('ads_minha_conta', 'ads_ao_licenciar', 'ads_ao_aprovar')) as funcoes_novas,
  to_regclass('public.licenses') is not null as tabela_licenses;
