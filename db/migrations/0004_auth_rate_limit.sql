-- Nail Agenda (Neon) — 0004: limite de tentativas de login e cadastro
-- No Supabase, quem limitava tentativas era o próprio Supabase Auth. No Neon o login roda dentro do site,
-- então o limite fica aqui, no banco (vale para todas as instâncias da Vercel ao mesmo tempo).
-- A chave (ex.: e-mail ou IP) é guardada só como hash. Idempotente: pode rodar de novo.

create table if not exists private.auth_attempts (
  key_hash     text not null,
  attempted_at timestamptz not null default now()
);
create index if not exists auth_attempts_key_idx on private.auth_attempts (key_hash, attempted_at);
alter table private.auth_attempts enable row level security;
revoke all on private.auth_attempts from public, anon, authenticated;

-- Registra uma tentativa e diz se ela ainda está dentro do limite (true = pode seguir).
-- Ex.: private.auth_attempt_allowed('login:maria@x.com', 10, 900) → no máximo 10 tentativas em 15 minutos.
create or replace function private.auth_attempt_allowed(p_key text, p_max integer, p_window_seconds integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash  text := encode(sha256(convert_to(lower(btrim(coalesce(p_key, ''))), 'utf8')), 'hex');
  v_since timestamptz := now() - make_interval(secs => p_window_seconds);
  v_count integer;
begin
  if p_max < 1 or p_window_seconds < 1 then
    raise exception 'invalid_limit';
  end if;
  -- limpeza do que já saiu da janela (desta chave), para a tabela não crescer
  delete from private.auth_attempts where key_hash = v_hash and attempted_at < v_since;
  select count(*) into v_count from private.auth_attempts where key_hash = v_hash and attempted_at >= v_since;
  if v_count >= p_max then
    return false;
  end if;
  insert into private.auth_attempts (key_hash) values (v_hash);
  return true;
end;
$$;
revoke all on function private.auth_attempt_allowed(text, integer, integer) from public;
grant execute on function private.auth_attempt_allowed(text, integer, integer) to authenticated;

-- Depois de um login certo, as tentativas daquela chave são zeradas.
create or replace function private.auth_attempts_reset(p_key text)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from private.auth_attempts
  where key_hash = encode(sha256(convert_to(lower(btrim(coalesce(p_key, ''))), 'utf8')), 'hex');
$$;
revoke all on function private.auth_attempts_reset(text) from public;
grant execute on function private.auth_attempts_reset(text) to authenticated;
