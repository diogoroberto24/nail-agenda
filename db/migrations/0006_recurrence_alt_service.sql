-- Recorrência semanal com dois serviços alternados (ex.: manicure numa semana, manicure e pedicure na outra).
-- Os atendimentos de posição par (1º, 3º, 5º...) usam o serviço principal (service_id, duration_minutes, price);
-- os de posição ímpar (2º, 4º...) usam o alternado, com a duração e o preço padrão dele guardados aqui na criação.
-- Sem alternância, as três colunas ficam vazias (as recorrências existentes não mudam). Idempotente.

alter table public.recurrences
  add column if not exists alt_service_id uuid,
  add column if not exists alt_duration_minutes integer,
  add column if not exists alt_price numeric(10, 2);

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.recurrences'::regclass and conname = 'recurrences_alt_service_check') then
    alter table public.recurrences
      add constraint recurrences_alt_service_check
      check (
        (alt_service_id is null and alt_duration_minutes is null and alt_price is null)
        or (alt_service_id is not null and alt_duration_minutes is not null and alt_price is not null
            and alt_duration_minutes > 0 and alt_price >= 0
            and frequency = 'weekly' and alt_service_id <> service_id)
      );
  end if;
  -- o serviço alternado também precisa ser da própria profissional
  if not exists (select 1 from pg_constraint where conrelid = 'public.recurrences'::regclass and conname = 'recurrences_alt_service_fkey') then
    alter table public.recurrences
      add constraint recurrences_alt_service_fkey
      foreign key (alt_service_id, professional_id) references public.services (id, professional_id) on delete restrict;
  end if;
end
$$;
