-- Nail Agenda (Neon) — 0001: base
-- Execute com o usuário DONO do banco (neondb_owner), antes das demais. Idempotente: pode rodar de novo.
--
-- Como a segurança funciona no Neon:
--  * o site entra no banco com um usuário restrito (nail_app), membro do papel "authenticated";
--  * a cada pedido, o servidor informa ao banco QUEM está logado (configuração request.jwt.claim.sub,
--    válida só dentro da transação) e auth.uid() devolve esse usuário;
--  * as regras de RLS (0003) são as mesmas do Supabase: usam auth.uid() e o papel "authenticated";
--  * sem usuário informado, auth.uid() é nulo e nenhuma regra libera dados do salão.
--  * o dono do banco (neondb_owner) fica só para migrações, backup e scripts locais: nunca vai para a Vercel.

-- ------------------------------------------------------------------- papéis
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
end
$$;

-- ------------------------------------------------------------------ esquemas
create schema if not exists private;
create schema if not exists auth;

revoke all on schema private from public;
revoke all on schema auth from public;
grant usage on schema auth to authenticated, anon;
grant usage on schema private to authenticated;

-- usuário logado da transação atual (o servidor define com set_config(..., true) a cada pedido)
create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
revoke all on function auth.uid() from public;
grant execute on function auth.uid() to authenticated, anon;

create or replace function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ------------------------------------------------ login (tabelas do Better Auth)
-- Ids em uuid (Better Auth com advanced.database.generateId = "uuid"), para as demais tabelas
-- referenciarem o usuário como antes. Nomes de coluna em camelCase, como o Better Auth espera.
create table if not exists public."user" (
  "id"            uuid primary key default gen_random_uuid(),
  "name"          text not null,
  "email"         text not null unique,
  "emailVerified" boolean not null default false,
  "image"         text,
  "createdAt"     timestamptz not null default now(),
  "updatedAt"     timestamptz not null default now()
);

create table if not exists public."session" (
  "id"        uuid primary key default gen_random_uuid(),
  "expiresAt" timestamptz not null,
  "token"     text not null unique,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null,
  "ipAddress" text,
  "userAgent" text,
  "userId"    uuid not null references public."user" ("id") on delete cascade
);
create index if not exists session_user_idx on public."session" ("userId");

create table if not exists public."account" (
  "id"                    uuid primary key default gen_random_uuid(),
  "accountId"             text not null,
  "providerId"            text not null,
  "userId"                uuid not null references public."user" ("id") on delete cascade,
  "accessToken"           text,
  "refreshToken"          text,
  "idToken"               text,
  "accessTokenExpiresAt"  timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope"                 text,
  -- hash da senha: bcrypt para quem veio do Supabase, scrypt (padrão do Better Auth) para as novas
  "password"              text,
  "createdAt"             timestamptz not null default now(),
  "updatedAt"             timestamptz not null
);
create index if not exists account_user_idx on public."account" ("userId");

create table if not exists public."verification" (
  "id"         uuid primary key default gen_random_uuid(),
  "identifier" text not null,
  "value"      text not null,
  "expiresAt"  timestamptz not null,
  "createdAt"  timestamptz not null default now(),
  "updatedAt"  timestamptz not null default now()
);
create index if not exists verification_identifier_idx on public."verification" ("identifier");

-- só o servidor (via nail_app) mexe nas tabelas de login; nenhum outro papel
revoke all on public."user", public."session", public."account", public."verification" from public, anon;
grant select, insert, update, delete on public."user", public."session", public."account", public."verification" to authenticated;
