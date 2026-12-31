-- =====================================================================
-- Broo Anúncios — passo 6: anúncio instantâneo
-- Projeto Supabase: myEggs (opueaziqjfaaakfnbvin)
-- Rode DEPOIS do schema_anuncios_conta.sql. Cole tudo e "Run". Idempotente.
--
-- O anúncio entra no jogo assim que é criado (status 'aprovado' e 7 dias grátis
-- a partir dali). Só fica 'pendente' se o filtro da função do Netlify achar
-- palavra de categoria proibida (política, bebida, aposta...).
-- O logo enviado pelo lojista só aparece no jogo depois de conferido (logo_ok);
-- até lá o anúncio sai com a arte do ramo, que é nossa.
--   Liberar um logo:   update ads_anuncios set logo_ok = true where email = 'email@da.loja';
--   Tirar do ar:       update ads_anuncios set status = 'recusado' where email = 'email@da.loja';
--   Novos do dia:      select criado_em, anunciante, titulo, cidade, email, status, logo_ok, imagem_url
--                        from ads_anuncios where criado_em > now() - interval '1 day' order by criado_em desc;
-- =====================================================================

alter table public.ads_anuncios add column if not exists logo_ok boolean not null default false;
-- logos de anúncios que já existiam foram conferidos à mão
update public.ads_anuncios set logo_ok = true where imagem_url is not null and criado_em < now() - interval '1 minute' and logo_ok = false;

-- Publica na hora (chamada pela função do Netlify logo depois do cadastro)
create or replace function public.ads_publicar(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.ads_anuncios set status = 'aprovado'
   where id = p_id and status = 'pendente';
  return found;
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
    -- logo do lojista só depois de conferido (a arte do ramo é nossa e entra na hora)
    'imagem_url', case when v_ad.logo_ok or v_ad.user_id is null then v_ad.imagem_url end,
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
      'logo_ok',   v_ad.logo_ok or v_ad.imagem_url is null,
      'dias_restantes', case when v_ad.ativo_ate is null then null
                             else greatest(0, ceil(extract(epoch from (v_ad.ativo_ate - now())) / 86400))::int end
    )
  );
end;
$$;

revoke all on function public.ads_publicar(uuid) from public, anon, authenticated;
grant execute on function public.ads_publicar(uuid) to service_role;
revoke all on function public.ads_partida(text, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.ads_partida(text, text, text, text, boolean) to service_role;
revoke all on function public.ads_minha_conta() from public, anon;
grant execute on function public.ads_minha_conta() to authenticated;

select
  (select count(*) from information_schema.columns where table_name = 'ads_anuncios' and column_name = 'logo_ok') as coluna_logo_ok,
  (select count(*) from pg_proc where proname = 'ads_publicar') as funcao_publicar;
