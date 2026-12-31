-- =====================================================================
-- Broo Anúncios — passo 4: botão para WhatsApp, Instagram, Facebook, site ou mapa
-- Projeto Supabase: myEggs (opueaziqjfaaakfnbvin)
-- Rode DEPOIS do schema_anuncios_painel.sql. Cole tudo e "Run".
-- Pode rodar mais de uma vez: é idempotente.
--
-- destino: para onde o botão do anúncio leva. O link é montado e conferido na
-- função do Netlify; aqui só entra link https (ou o wa.me do WhatsApp da loja).
-- endereco: rua ou avenida (opcional). O anúncio mostra "Cidade, rua" (ou
-- "Cidade, bairro") com o link "Como chegar" para o Google Maps.
-- =====================================================================

alter table public.ads_anuncios add column if not exists destino text not null default 'whatsapp';
alter table public.ads_anuncios drop constraint if exists ads_anuncios_destino_chk;
alter table public.ads_anuncios
  add constraint ads_anuncios_destino_chk check (destino in ('whatsapp', 'instagram', 'facebook', 'site', 'mapa'));
alter table public.ads_anuncios add column if not exists endereco text;

-- a versão anterior sai (a nova tem três parâmetros a mais)
drop function if exists public.ads_cadastrar(text, text, text, text, text, text, text, text, text, text, text, text[], text, text);

create or replace function public.ads_cadastrar(
  p_jogo text, p_anunciante text, p_titulo text, p_texto text, p_cupom text,
  p_whatsapp text, p_responsavel text, p_cep text, p_bairro text, p_uf text,
  p_cidade text, p_cidades text[], p_imagem_url text, p_fundo text default null,
  p_destino text default 'whatsapp', p_link text default null, p_endereco text default null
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

  if left(v_zap, 2) <> '55' then v_zap := '55' || v_zap; end if;

  select array_agg(distinct upper(split_part(c, '|', 1)) || '|' || public.ads_norm(split_part(c, '|', 2)))
    into v_cidades
    from (select unnest(coalesce(p_cidades, '{}'::text[])) as c limit 40) x
   where split_part(c, '|', 1) ~* '^[a-z]{2}$' and public.ads_norm(split_part(c, '|', 2)) is not null;

  insert into public.ads_anuncios (
    jogo, anunciante, titulo, texto, cupom, link, destino, endereco, imagem_url, fundo,
    pais, uf, cidade, cidades, cep, bairro, responsavel, whatsapp,
    status, ativo, aceitou_regras_em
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
    'pendente', true, now()
  )
  returning id, painel_token into v_id, v_painel;

  return json_build_object('id', v_id, 'painel', v_painel);
end;
$$;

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

create or replace function public.ads_painel(p_token uuid)
returns json
language sql
security definer
set search_path = public, extensions
as $$
  with a as (
    select * from public.ads_anuncios where painel_token = p_token
  ),
  ev as (
    select e.* from public.ads_eventos_dia e join a on a.id = e.anuncio_id
  )
  select case when not exists (select 1 from a) then null else json_build_object(
    'anuncio', (select json_build_object(
        'anunciante', anunciante, 'titulo', titulo, 'texto', texto, 'cupom', cupom,
        'imagem_url', imagem_url, 'fundo', fundo, 'bairro', bairro, 'destino', coalesce(destino, 'whatsapp'), 'endereco', endereco, 'status', status, 'ativo', ativo,
        'cidade', cidade, 'uf', uf, 'n_cidades', coalesce(array_length(cidades, 1), 1),
        'criado_em', criado_em, 'inicio', inicio, 'fim', fim) from a),
    'total', (select json_build_object(
        'exibicoes', coalesce(sum(exibicoes), 0), 'cliques', coalesce(sum(cliques), 0)) from ev),
    'dias', coalesce((select json_agg(d order by d.dia desc) from (
        select dia, sum(exibicoes) as exibicoes, sum(cliques) as cliques
          from ev where dia > (now() at time zone 'America/Sao_Paulo')::date - 30
         group by dia) d), '[]'::json),
    'cidades', coalesce((select json_agg(c order by c.exibicoes desc) from (
        select nullif(cidade, '') as cidade, sum(exibicoes) as exibicoes, sum(cliques) as cliques
          from ev group by cidade order by sum(exibicoes) desc limit 10) c), '[]'::json)
  ) end;
$$;

revoke all on function public.ads_cadastrar(text, text, text, text, text, text, text, text, text, text, text, text[], text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.ads_cadastrar(text, text, text, text, text, text, text, text, text, text, text, text[], text, text, text, text, text) to service_role;
revoke all on function public.ads_partida(text, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.ads_partida(text, text, text, text, boolean) to service_role;
revoke all on function public.ads_painel(uuid) from public, anon, authenticated;
grant execute on function public.ads_painel(uuid) to service_role;
