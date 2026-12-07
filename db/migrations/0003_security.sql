-- Nail Agenda (Neon) — 0003: segurança (RLS, permissões e cadastro com convite)
-- Mesmas regras do Supabase (estado final), agora para o usuário restrito do site (membro de "authenticated").
-- Execute com o usuário DONO do banco, depois da 0002. Idempotente: pode rodar de novo.
--
-- Modelo:
--  * sem usuário informado na transação, nada do salão é visível
--  * membro do salão lê clientes, serviços e profissionais do salão (cadastro compartilhado)
--  * agenda PRIVADA: cada profissional lê e altera só os próprios atendimentos e recorrências
--  * sem DELETE em clientes, serviços, atendimentos e recorrências (arquivar, desativar, cancelar, encerrar)
--  * salons, salon_members e professionals só mudam pelo dono do banco ou pela matrícula com convite

-- ------------------------------------------------------- funções auxiliares
create or replace function private.is_salon_member(p_salon_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.salon_members m
    where m.salon_id = p_salon_id and m.user_id = (select auth.uid())
  );
$$;

create or replace function private.owns_professional(p_professional_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.professionals p
    where p.id = p_professional_id and p.user_id = (select auth.uid())
  );
$$;

create or replace function private.shares_salon_with(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.salon_members a
    join public.salon_members b on b.salon_id = a.salon_id
    where a.user_id = (select auth.uid()) and b.user_id = p_user_id
  );
$$;

revoke all on function private.is_salon_member(uuid)   from public;
revoke all on function private.owns_professional(uuid) from public;
revoke all on function private.shares_salon_with(uuid) from public;
grant execute on function private.is_salon_member(uuid)   to authenticated;
grant execute on function private.owns_professional(uuid) to authenticated;
grant execute on function private.shares_salon_with(uuid) to authenticated;

-- ------------------------------------------------------------- RLS ligado
alter table public.profiles       enable row level security;
alter table public.salons         enable row level security;
alter table public.salon_members  enable row level security;
alter table public.professionals  enable row level security;
alter table public.clients        enable row level security;
alter table public.services       enable row level security;
alter table public.recurrences    enable row level security;
alter table public.appointments   enable row level security;
alter table public.business_hours enable row level security;
alter table public.blocked_times  enable row level security;
alter table private.invite_codes  enable row level security;

-- ---------------------------------------------------- permissões de tabela
revoke all on public.profiles, public.salons, public.salon_members, public.professionals,
              public.clients, public.services, public.recurrences, public.appointments,
              public.business_hours, public.blocked_times
  from public, anon, authenticated;
revoke all on private.invite_codes from public, anon, authenticated;

grant select on public.salons, public.salon_members to authenticated;
grant select on public.profiles to authenticated;
grant update (full_name) on public.profiles to authenticated;
grant select on public.professionals to authenticated;
grant update (display_name) on public.professionals to authenticated;

grant select, insert on public.clients to authenticated;
grant update (full_name, phone, notes, archived_at, birth_day, birth_month, birth_year) on public.clients to authenticated;

grant select, insert on public.services to authenticated;
grant update (name, description, default_duration_minutes, default_price, active) on public.services to authenticated;

grant select, insert on public.recurrences to authenticated;
grant update (end_date, skipped_dates, ended_at, notes) on public.recurrences to authenticated;

grant select, insert on public.appointments to authenticated;
grant update (professional_id, client_id, service_id, start_at, end_at,
              duration_minutes_at_booking, price_at_booking, status, notes, cancellation_reason)
  on public.appointments to authenticated;

grant select, insert, delete on public.business_hours, public.blocked_times to authenticated;
grant update (weekday, start_time, end_time) on public.business_hours to authenticated;
grant update (kind, start_at, end_at, reason) on public.blocked_times to authenticated;

-- ---------------------------------------------------------------- políticas
do $$
declare r record;
begin
  -- recria todas as políticas das tabelas do salão (idempotente)
  for r in
    select policyname, tablename from pg_policies
    where schemaname = 'public'
      and tablename in ('profiles','salons','salon_members','professionals','clients','services','recurrences','appointments','business_hours','blocked_times')
  loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;
end
$$;

-- profiles
create policy profiles_select on public.profiles for select to authenticated
  using (id = (select auth.uid()) or private.shares_salon_with(id));
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- salons / salon_members: somente leitura para membros
create policy salons_select on public.salons for select to authenticated
  using (private.is_salon_member(id));
create policy salon_members_select on public.salon_members for select to authenticated
  using (private.is_salon_member(salon_id));

-- professionals: todos os membros leem; cada uma altera só o próprio nome de exibição
create policy professionals_select on public.professionals for select to authenticated
  using (private.is_salon_member(salon_id));
create policy professionals_update_own on public.professionals for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- clients: cadastro compartilhado; sem delete (arquivar via archived_at)
create policy clients_select on public.clients for select to authenticated
  using (private.is_salon_member(salon_id));
create policy clients_insert on public.clients for insert to authenticated
  with check (private.is_salon_member(salon_id) and created_by = (select auth.uid()));
create policy clients_update on public.clients for update to authenticated
  using (private.is_salon_member(salon_id)) with check (private.is_salon_member(salon_id));

-- services: todos veem; cada profissional só cria e altera os próprios; sem delete (desativar)
create policy services_select on public.services for select to authenticated
  using (private.is_salon_member(salon_id));
create policy services_insert on public.services for insert to authenticated
  with check (private.is_salon_member(salon_id) and private.owns_professional(professional_id));
create policy services_update on public.services for update to authenticated
  using (private.owns_professional(professional_id))
  with check (private.owns_professional(professional_id));

-- recurrences: PRIVADAS da profissional; sem delete (encerrar via ended_at)
create policy recurrences_select on public.recurrences for select to authenticated
  using (private.owns_professional(professional_id));
create policy recurrences_insert on public.recurrences for insert to authenticated
  with check (private.is_salon_member(salon_id)
              and private.owns_professional(professional_id)
              and created_by = (select auth.uid()));
create policy recurrences_update on public.recurrences for update to authenticated
  using (private.owns_professional(professional_id))
  with check (private.owns_professional(professional_id));

-- appointments: agenda PRIVADA; cada profissional lê, cria e altera só os PRÓPRIOS atendimentos.
-- Sem delete (cancelar via status). Não é possível passar um atendimento para a colega.
create policy appointments_select on public.appointments for select to authenticated
  using (private.owns_professional(professional_id));
create policy appointments_insert on public.appointments for insert to authenticated
  with check (private.is_salon_member(salon_id)
              and private.owns_professional(professional_id)
              and created_by = (select auth.uid()));
create policy appointments_update on public.appointments for update to authenticated
  using (private.owns_professional(professional_id))
  with check (private.is_salon_member(salon_id) and private.owns_professional(professional_id));

-- business_hours e blocked_times: todas leem; cada profissional gerencia só os próprios
create policy business_hours_select on public.business_hours for select to authenticated
  using (private.is_salon_member(salon_id));
create policy business_hours_insert on public.business_hours for insert to authenticated
  with check (private.is_salon_member(salon_id) and private.owns_professional(professional_id));
create policy business_hours_update on public.business_hours for update to authenticated
  using (private.owns_professional(professional_id)) with check (private.owns_professional(professional_id));
create policy business_hours_delete on public.business_hours for delete to authenticated
  using (private.owns_professional(professional_id));

create policy blocked_times_select on public.blocked_times for select to authenticated
  using (private.is_salon_member(salon_id));
create policy blocked_times_insert on public.blocked_times for insert to authenticated
  with check (private.is_salon_member(salon_id) and private.owns_professional(professional_id));
create policy blocked_times_update on public.blocked_times for update to authenticated
  using (private.owns_professional(professional_id)) with check (private.owns_professional(professional_id));
create policy blocked_times_delete on public.blocked_times for delete to authenticated
  using (private.owns_professional(professional_id));

-- -------------------------------------------------- cadastro com convite
create or replace function private.hash_invite_code(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(lower(btrim(coalesce(p_code, ''))), 'utf8')), 'hex');
$$;
revoke all on function private.hash_invite_code(text) from public;

-- define (ou troca) o código de convite; só o dono do banco executa (console do Neon ou script local)
create or replace function private.set_invite_code(p_code text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if length(btrim(coalesce(p_code, ''))) < 8 then
    raise exception 'O código de convite precisa ter pelo menos 8 caracteres.';
  end if;
  insert into private.invite_codes (id, code_hash)
  values (1, private.hash_invite_code(p_code))
  on conflict (id) do update set code_hash = excluded.code_hash, updated_at = now();
end;
$$;
revoke all on function private.set_invite_code(text) from public;

-- o código confere? (o servidor consulta ANTES de criar a conta, para não deixar conta sem acesso)
create or replace function private.check_invite_code(p_code text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from private.invite_codes c where c.code_hash = private.hash_invite_code(p_code));
$$;
revoke all on function private.check_invite_code(text) from public;
grant execute on function private.check_invite_code(text) to authenticated;

-- matrícula da conta logada no salão, como profissional, com o nome do cadastro.
-- Só funciona com o código certo (o banco confere de novo: a porta continua fechada sem código).
create or replace function private.enroll_professional(p_code text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user  uuid := auth.uid();
  v_name  text;
  v_salon uuid;
  v_pro   uuid;
begin
  if v_user is null then
    raise exception 'not_authenticated';
  end if;
  if not exists (select 1 from private.invite_codes c where c.code_hash = private.hash_invite_code(p_code)) then
    raise exception 'invalid_invite_code';
  end if;
  select btrim(u."name") into v_name from public."user" u where u."id" = v_user;
  if v_name is null or length(v_name) < 2 or length(v_name) > 60 then
    raise exception 'invalid_name';
  end if;
  if exists (select 1 from public.salon_members m where m.user_id = v_user) then
    raise exception 'already_enrolled';
  end if;

  select s.id into v_salon from public.salons s order by s.created_at asc limit 1;
  if v_salon is null then
    raise exception 'no_salon';
  end if;

  insert into public.salon_members (salon_id, user_id, role) values (v_salon, v_user, 'professional');
  insert into public.professionals (salon_id, user_id, display_name) values (v_salon, v_user, v_name)
  returning id into v_pro;
  return v_pro;
end;
$$;
revoke all on function private.enroll_professional(text) from public;
grant execute on function private.enroll_professional(text) to authenticated;
