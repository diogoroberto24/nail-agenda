-- Nail Agenda (Neon) — 0002: tabelas do salão
-- Mesmo esquema do Supabase (estado final das migrações 20261009000001 a 20261012000001), com o usuário
-- vindo da tabela de login do Better Auth (public."user") em vez de auth.users.
-- Execute com o usuário DONO do banco, depois da 0001. Idempotente: pode rodar de novo.
--
-- Convenções (iguais às de antes):
--  * horários em timestamptz (UTC); o fuso do salão (America/Sao_Paulo) fica em salons.timezone
--  * dinheiro em numeric(10,2)
--  * telefone guardado só com dígitos, com DDI: 55 + DDD + número (12 ou 13 dígitos)
--  * integridade entre salão, profissional, cliente e serviço por chaves estrangeiras compostas
--  * NÃO existe restrição de sobreposição de horários: o sistema apenas AVISA (decisão do produto)

-- ---------------------------------------------------------------- profiles
create table if not exists public.profiles (
  id          uuid primary key references public."user" ("id") on delete cascade,
  full_name   text not null default '',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- toda conta nova ganha um profile com o nome do cadastro (a matrícula no salão é feita à parte, com convite)
create or replace function private.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, full_name) values (new."id", btrim(coalesce(new."name", '')))
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_user_created on public."user";
create trigger on_user_created
  after insert on public."user"
  for each row execute function private.handle_new_user();

-- ------------------------------------------------------------------ salons
create table if not exists public.salons (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(trim(name)) > 0),
  timezone    text not null default 'America/Sao_Paulo',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ----------------------------------------------------------- salon_members
create table if not exists public.salon_members (
  salon_id    uuid not null references public.salons (id) on delete cascade,
  user_id     uuid not null references public."user" ("id") on delete cascade,
  role        text not null default 'professional' check (role in ('owner', 'professional')),
  created_at  timestamptz not null default now(),
  primary key (salon_id, user_id)
);
create index if not exists salon_members_user_idx on public.salon_members (user_id);

-- ----------------------------------------------------------- professionals
create table if not exists public.professionals (
  id            uuid primary key default gen_random_uuid(),
  salon_id      uuid not null,
  user_id       uuid not null,
  display_name  text not null check (length(trim(display_name)) > 0),
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (id, salon_id),
  unique (salon_id, user_id),
  foreign key (salon_id, user_id) references public.salon_members (salon_id, user_id) on delete restrict
);

-- ----------------------------------------------------------------- clients
create table if not exists public.clients (
  id          uuid primary key default gen_random_uuid(),
  salon_id    uuid not null references public.salons (id) on delete cascade,
  full_name   text not null check (length(trim(full_name)) > 0),
  phone       text not null check (phone ~ '^[0-9]{12,13}$'),
  notes       text,
  archived_at timestamptz,
  created_by  uuid default auth.uid() references public."user" ("id") on delete set null,
  -- aniversário: dia e mês (o ano é opcional); tudo vazio = sem aniversário
  birth_day   smallint,
  birth_month smallint,
  birth_year  smallint,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (id, salon_id),
  constraint clients_birthday_valid check (
    (birth_day is null and birth_month is null and birth_year is null)
    or (
      birth_day is not null
      and birth_month is not null
      and birth_month between 1 and 12
      and birth_day >= 1
      and birth_day <= case birth_month when 2 then 29 when 4 then 30 when 6 then 30 when 9 then 30 when 11 then 30 else 31 end
      and (birth_year is null or birth_year between 1900 and 2100)
      and not (
        birth_year is not null and birth_month = 2 and birth_day = 29
        and not ((birth_year % 4 = 0 and birth_year % 100 <> 0) or birth_year % 400 = 0)
      )
    )
  )
);
-- telefone repetido não é bloqueado: a aplicação avisa e oferece abrir o cadastro existente
create index if not exists clients_salon_phone_idx on public.clients (salon_id, phone);
create index if not exists clients_salon_name_idx on public.clients (salon_id, lower(full_name));

-- ---------------------------------------------------------------- services
-- Serviço pertence a UMA profissional (cada uma define seus serviços e preços).
create table if not exists public.services (
  id                        uuid primary key default gen_random_uuid(),
  salon_id                  uuid not null,
  professional_id           uuid not null,
  name                      text not null check (length(trim(name)) > 0),
  description               text,
  default_duration_minutes  integer not null check (default_duration_minutes between 5 and 720),
  default_price             numeric(10, 2) not null check (default_price >= 0),
  active                    boolean not null default true,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (id, professional_id),
  foreign key (professional_id, salon_id) references public.professionals (id, salon_id) on delete restrict
);
create index if not exists services_professional_idx on public.services (professional_id) where active;

-- ------------------------------------------------------------- recurrences
-- Regra PRIVADA da profissional ("toda terça às 10:00", "todo dia 15", "a cada 10 dias").
create table if not exists public.recurrences (
  id               uuid primary key default gen_random_uuid(),
  salon_id         uuid not null,
  professional_id  uuid not null,
  client_id        uuid not null,
  service_id       uuid not null,
  frequency        text not null check (frequency in ('weekly', 'monthly', 'every_days')),
  interval_days    integer check (interval_days between 1 and 365),
  start_date       date not null,
  start_time       time not null,
  duration_minutes integer not null check (duration_minutes > 0),
  price            numeric(10, 2) not null check (price >= 0),
  notes            text,
  end_date         date,
  skipped_dates    date[] not null default '{}',
  ended_at         timestamptz,
  created_by       uuid not null default auth.uid() references public."user" ("id") on delete restrict,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check ((frequency = 'every_days') = (interval_days is not null)),
  check (end_date is null or end_date >= start_date),
  unique (id, professional_id),
  foreign key (professional_id, salon_id)   references public.professionals (id, salon_id) on delete restrict,
  foreign key (client_id, salon_id)         references public.clients (id, salon_id)       on delete restrict,
  foreign key (service_id, professional_id) references public.services (id, professional_id) on delete restrict
);
create index if not exists recurrences_professional_idx on public.recurrences (professional_id) where ended_at is null;
create index if not exists recurrences_client_idx on public.recurrences (client_id);

-- ------------------------------------------------------------ appointments
create table if not exists public.appointments (
  id                          uuid primary key default gen_random_uuid(),
  salon_id                    uuid not null,
  professional_id             uuid not null,
  client_id                   uuid not null,
  service_id                  uuid not null,
  start_at                    timestamptz not null,
  end_at                      timestamptz not null,
  -- duração e preço são cópias feitas no agendamento; mudar o serviço depois não altera o histórico
  duration_minutes_at_booking integer not null check (duration_minutes_at_booking > 0),
  price_at_booking            numeric(10, 2) not null check (price_at_booking >= 0),
  status                      text not null default 'awaiting_confirmation'
    check (status in ('awaiting_confirmation', 'confirmed', 'completed', 'cancelled', 'no_show')),
  notes                       text,
  cancellation_reason         text,
  -- atendimento gerado por recorrência: a série e a data da ocorrência (as duas ou nenhuma)
  recurrence_id               uuid,
  occurrence_date             date,
  created_by                  uuid not null default auth.uid() references public."user" ("id") on delete restrict,
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),
  check (end_at > start_at),
  check (end_at = start_at + make_interval(mins => duration_minutes_at_booking)),
  constraint appointments_recurrence_pair check ((recurrence_id is null) = (occurrence_date is null)),
  foreign key (professional_id, salon_id)   references public.professionals (id, salon_id) on delete restrict,
  foreign key (client_id, salon_id)         references public.clients (id, salon_id)       on delete restrict,
  foreign key (service_id, professional_id) references public.services (id, professional_id) on delete restrict,
  constraint appointments_recurrence_fk foreign key (recurrence_id, professional_id)
    references public.recurrences (id, professional_id) on delete restrict
);
create index if not exists appointments_salon_start_idx        on public.appointments (salon_id, start_at);
create index if not exists appointments_professional_start_idx on public.appointments (professional_id, start_at);
create index if not exists appointments_client_start_idx       on public.appointments (client_id, start_at desc);
-- (série, data) único: reposição idempotente e sem duplicar entre aparelhos
create unique index if not exists appointments_recurrence_occurrence_uniq
  on public.appointments (recurrence_id, occurrence_date) where recurrence_id is not null;

-- ---------------------------------------------------------- business_hours
-- Disponibilidade OPCIONAL (sem tela por enquanto). weekday: 0 = domingo ... 6 = sábado.
create table if not exists public.business_hours (
  id               uuid primary key default gen_random_uuid(),
  salon_id         uuid not null,
  professional_id  uuid not null,
  weekday          smallint not null check (weekday between 0 and 6),
  start_time       time not null,
  end_time         time not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check (end_time > start_time),
  foreign key (professional_id, salon_id) references public.professionals (id, salon_id) on delete cascade
);
create index if not exists business_hours_professional_idx on public.business_hours (professional_id, weekday);

-- ------------------------------------------------------------ blocked_times
create table if not exists public.blocked_times (
  id               uuid primary key default gen_random_uuid(),
  salon_id         uuid not null,
  professional_id  uuid not null,
  kind             text not null default 'block' check (kind in ('day_off', 'vacation', 'block')),
  start_at         timestamptz not null,
  end_at           timestamptz not null,
  reason           text,
  created_by       uuid default auth.uid() references public."user" ("id") on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check (end_at > start_at),
  foreign key (professional_id, salon_id) references public.professionals (id, salon_id) on delete cascade
);
create index if not exists blocked_times_professional_idx on public.blocked_times (professional_id, start_at);

-- ------------------------------------------------------ código de convite
-- Um único código vigente, guardado só como hash (nenhum papel do app lê esta tabela).
create table if not exists private.invite_codes (
  id          smallint primary key default 1 check (id = 1),
  code_hash   text not null,
  updated_at  timestamptz not null default now()
);

-- --------------------------------------------------------- updated_at triggers
do $$
declare t text;
begin
  foreach t in array array['profiles','salons','professionals','clients','services','recurrences','appointments','business_hours','blocked_times'] loop
    execute format('drop trigger if exists set_updated_at on public.%I', t);
    execute format('create trigger set_updated_at before update on public.%I for each row execute function private.set_updated_at()', t);
  end loop;
end
$$;
