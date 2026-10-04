-- =====================================================================
-- myEggs — notificações (Web Push)
-- Cole no SQL Editor do Supabase e clique em "Run".
-- Só CRIA tabelas novas. Não toca em myeggs_stats, myeggs_plays nem
-- myeggs_scores (contador e ranking ficam intactos).
-- Pode rodar mais de uma vez: é idempotente.
-- =====================================================================

-- Inscrições de quem aceitou receber avisos
create table if not exists public.myeggs_push_subs (
  id          bigserial primary key,
  endpoint    text not null unique check (char_length(endpoint) between 20 and 1000),
  p256dh      text not null check (char_length(p256dh) between 20 and 200),
  auth        text not null check (char_length(auth) between 8 and 100),
  fail_count  integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists myeggs_push_subs_created_idx
  on public.myeggs_push_subs (created_at desc);

-- Histórico de envios (o que foi mandado e quantos receberam)
create table if not exists public.myeggs_push_log (
  id          bigserial primary key,
  title       text not null,
  body        text not null,
  url         text,
  status      text not null default 'enviando',
  total       integer not null default 0,
  sent        integer not null default 0,
  removed     integer not null default 0,
  failed      integer not null default 0,
  created_at  timestamptz not null default now(),
  finished_at timestamptz
);

-- Segurança: RLS ligado e SEM políticas públicas (igual às outras tabelas).
-- Só o backend (service_role / secret key) lê e escreve.
alter table public.myeggs_push_subs enable row level security;
alter table public.myeggs_push_log  enable row level security;
