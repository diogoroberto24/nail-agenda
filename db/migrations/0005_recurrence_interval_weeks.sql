-- Recorrência semanal com intervalo: toda semana (1), a cada 2, 3 ou 4 semanas.
-- Sempre no dia da semana do primeiro atendimento. As recorrências que já existem ficam com 1 (sem mudança).
-- Idempotente: pode rodar de novo.

alter table public.recurrences
  add column if not exists interval_weeks smallint not null default 1;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.recurrences'::regclass and conname = 'recurrences_interval_weeks_check') then
    alter table public.recurrences
      add constraint recurrences_interval_weeks_check
      check (interval_weeks between 1 and 4 and (frequency = 'weekly' or interval_weeks = 1));
  end if;
end
$$;
