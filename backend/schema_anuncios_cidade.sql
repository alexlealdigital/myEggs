-- =====================================================================
-- Broo Anúncios — passo 7: partidas da cidade no painel do anunciante
-- Projeto Supabase: myEggs (opueaziqjfaaakfnbvin)
-- Rode DEPOIS do schema_anuncios_instantaneo.sql. Cole tudo e "Run". Idempotente.
--
-- Cada jogo é um produto: a página pública mostra o total do jogo no Brasil e, no
-- painel, o anunciante vê as partidas do jogo dele nos últimos 7 dias, no Brasil e
-- na cidade dele (mesmo período), para conferir nos 7 dias grátis, antes de pagar.
-- A soma da rede inteira fica para o site da Lizards.
-- =====================================================================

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
  v_cidade bigint;
  v_brasil bigint;
  v_jogos  text[];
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
  -- partidas na cidade do anúncio nos últimos 7 dias, somando todos os jogos da rede
  -- números do jogo do anúncio (cada jogo é um produto; a rede inteira fica no site da Lizards)
  select coalesce(sum(p.partidas), 0) into v_cidade
    from public.ads_partidas_dia p
   where (v_ad.jogo = '*' or p.jogo = v_ad.jogo)
     and p.uf = upper(coalesce(v_ad.uf, ''))
     and p.cidade = coalesce(public.ads_norm(v_ad.cidade), '')
     and p.dia > (now() at time zone 'America/Sao_Paulo')::date - 7;
  -- e no Brasil inteiro, no mesmo período (para comparar)
  select coalesce(sum(p.partidas), 0), coalesce(array_agg(distinct p.jogo order by p.jogo), '{}')
    into v_brasil, v_jogos
    from public.ads_partidas_dia p
   where (v_ad.jogo = '*' or p.jogo = v_ad.jogo)
     and p.dia > (now() at time zone 'America/Sao_Paulo')::date - 7;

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
      'partidas_cidade_7d', v_cidade,
      'partidas_brasil_7d', v_brasil,
      'jogos_7d',  v_jogos,
      'dias_restantes', case when v_ad.ativo_ate is null then null
                             else greatest(0, ceil(extract(epoch from (v_ad.ativo_ate - now())) / 86400))::int end
    )
  );
end;
$$;

revoke all on function public.ads_minha_conta() from public, anon;
grant execute on function public.ads_minha_conta() to authenticated;

select 'ok' as painel_com_partidas_da_cidade;
