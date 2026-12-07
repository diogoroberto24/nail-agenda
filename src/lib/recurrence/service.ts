/**
 * Recorrência de atendimentos: criar, repor, alterar e encerrar. Recebe a transação do banco já aberta "em nome"
 * da usuária logada (a RLS continua valendo) e a profissional já autenticada; não depende do Next.js, então é
 * testável contra o banco real. A recorrência é uma regra PRIVADA da profissional; cada atendimento gerado é um
 * atendimento comum, ligado à série por (recurrence_id, occurrence_date), par único: gerar duas vezes nunca duplica.
 *
 * Tudo roda numa única transação: se algo falhar no meio, nada fica "pela metade".
 */
import { OCCUPYING_STATUSES } from "@/lib/appointments/conflicts";
import type { BusyInterval } from "@/lib/appointments/slots";
import type { Queryable } from "@/lib/db/with-user";
import { recurrenceSchema, toRecurrenceRow, toRule, type RecurrenceFormValues } from "@/lib/recurrence/schema";
import { horizonEnd, occurrenceDates, planOccurrences, type PlannedOccurrence, type RecurrenceRule } from "@/lib/recurrence/rules";
import { addDays, todayInZone, zonedDateTimeToUtc, zonedDayRange } from "@/lib/timezone";

export type Actor = { professionalId: string; salonId: string };

const GENERIC_ERROR = "Não foi possível salvar. Tente de novo.";
const NOT_FOUND = "Recorrência não encontrada ou já encerrada.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RecurrenceRow = {
  id: string;
  client_id: string;
  service_id: string;
  frequency: "weekly" | "monthly" | "every_days";
  interval_days: number | null;
  start_date: string;
  start_time: string;
  duration_minutes: number;
  price: number | string;
  notes: string | null;
  end_date: string | null;
  skipped_dates: string[];
  ended_at: string | null;
};

const RECURRENCE_COLUMNS =
  "id, client_id, service_id, frequency, interval_days, start_date, start_time, duration_minutes, price, notes, end_date, skipped_dates, ended_at";

const hhmm = (time: string) => time.slice(0, 5);

export function ruleOf(row: Pick<RecurrenceRow, "frequency" | "interval_days" | "start_date" | "end_date" | "skipped_dates">): RecurrenceRule {
  return { frequency: row.frequency, intervalDays: row.interval_days, startDate: row.start_date, endDate: row.end_date, skippedDates: row.skipped_dates ?? [] };
}

/** O serviço precisa ser da profissional e estar ativo; a cliente precisa existir e estar ativa. */
async function validateReferences(db: Queryable, actor: Actor, clientId: string, serviceId: string): Promise<string | null> {
  const { rows: services } = await db.query("select id, active from public.services where id = $1 and professional_id = $2", [serviceId, actor.professionalId]);
  if (!services[0]) return "Serviço não encontrado.";
  if (!services[0].active) return "Este serviço está desativado.";
  const { rows: clients } = await db.query("select id, archived_at from public.clients where id = $1", [clientId]);
  if (!clients[0]) return "Cliente não encontrada.";
  if (clients[0].archived_at) return "Esta cliente está arquivada. Reative-a antes de criar a recorrência.";
  return null;
}

/** Intervalos ocupados da profissional em [from, to] (datas locais). `ignore` tira de cena a parte da série que será substituída. */
async function loadBusy(
  db: Queryable,
  professionalId: string,
  from: string,
  to: string,
  ignore?: { recurrenceId: string; fromDate: string },
): Promise<BusyInterval[]> {
  const { rows } = await db.query(
    `select start_at, end_at, status, recurrence_id, occurrence_date from public.appointments
     where professional_id = $1 and status = any($2::text[]) and start_at < $4 and end_at > $3
     limit 2000`,
    [professionalId, [...OCCUPYING_STATUSES], zonedDayRange(from).start.toISOString(), zonedDayRange(to).end.toISOString()],
  );
  return rows
    .filter((a) => !(ignore && a.recurrence_id === ignore.recurrenceId && a.status === "awaiting_confirmation" && a.occurrence_date >= ignore.fromDate))
    .map((a) => ({ startAt: a.start_at as string, endAt: a.end_at as string }));
}

export type PreviewResult =
  | { ok: true; occurrences: PlannedOccurrence[]; conflicts: number }
  | { ok: false; error: string };

/** Mostra as datas que seriam criadas, com a marca de conflito, antes de qualquer gravação. */
export async function previewRecurrence(
  db: Queryable,
  actor: Actor,
  values: unknown,
  opts: { today?: string; ignore?: { recurrenceId: string; fromDate: string } } = {},
): Promise<PreviewResult> {
  const parsed = recurrenceSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Confira os campos e tente de novo." };
  const v = parsed.data;
  const today = opts.today ?? todayInZone();
  if (v.startDate < today) return { ok: false, error: "A data do primeiro atendimento não pode ser passada." };

  const refError = await validateReferences(db, actor, v.clientId, v.serviceId);
  if (refError) return { ok: false, error: refError };

  const until = horizonEnd(today);
  const rule = toRule(v);
  const range = { from: v.startDate, until };
  const dates = occurrenceDates(rule, range);
  if (dates.length === 0) return { ok: false, error: "Nenhum atendimento cabe nos próximos 6 meses com essas datas." };

  const busy = await loadBusy(db, actor.professionalId, dates[0], dates[dates.length - 1], opts.ignore);
  const occurrences = planOccurrences(rule, v.time, Number(v.durationMinutes), busy, range);
  return { ok: true, occurrences, conflicts: occurrences.filter((o) => o.conflict).length };
}

/** Insere as ocorrências que ainda não existem para a série; devolve quantas foram criadas. */
async function insertMissingOccurrences(
  db: Queryable,
  actor: Actor,
  rec: Pick<RecurrenceRow, "id" | "client_id" | "service_id" | "start_time" | "duration_minutes" | "price" | "notes">,
  dates: string[],
): Promise<number> {
  if (dates.length === 0) return 0;
  const starts = dates.map((date) => zonedDateTimeToUtc(date, hhmm(rec.start_time)));
  const ends = starts.map((start) => new Date(start.getTime() + rec.duration_minutes * 60_000));
  // (série, data) é único: o que já existe (ou o que outro aparelho criou ao mesmo tempo) é simplesmente ignorado
  const result = await db.query(
    `insert into public.appointments
       (salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking, notes, recurrence_id, occurrence_date)
     select $1, $2, $3, $4, s, e, $5, $6, $7, $8, d
     from unnest($9::timestamptz[], $10::timestamptz[], $11::date[]) as t(s, e, d)
     on conflict (recurrence_id, occurrence_date) where recurrence_id is not null do nothing`,
    [
      actor.salonId,
      actor.professionalId,
      rec.client_id,
      rec.service_id,
      rec.duration_minutes,
      Number(rec.price),
      rec.notes,
      rec.id,
      starts.map((s) => s.toISOString()),
      ends.map((e) => e.toISOString()),
      dates,
    ],
  );
  return result.rowCount ?? 0;
}

export type CreateResult =
  | { ok: true; id: string; created: number }
  | { ok: false; error: string };

/**
 * Cria a recorrência e gera os atendimentos até 6 meses à frente (menos as datas puladas).
 * `id` vem do formulário: reenviar a mesma tentativa não cria uma segunda recorrência.
 */
export async function createRecurrence(
  db: Queryable,
  actor: Actor,
  id: string,
  values: unknown,
  skippedDates: string[],
  today: string = todayInZone(),
): Promise<CreateResult> {
  if (!UUID.test(id)) return { ok: false, error: GENERIC_ERROR };
  const parsed = recurrenceSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: "Confira os campos e tente de novo." };
  const v = parsed.data;
  if (v.startDate < today) return { ok: false, error: "A data do primeiro atendimento não pode ser passada." };
  const skipped = [...new Set(skippedDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();

  const refError = await validateReferences(db, actor, v.clientId, v.serviceId);
  if (refError) return { ok: false, error: refError };

  const dates = occurrenceDates(toRule(v, skipped), { from: v.startDate, until: horizonEnd(today) });
  const row = toRecurrenceRow(v, skipped);

  try {
    const inserted = await db.query(
      `insert into public.recurrences
         (id, salon_id, professional_id, client_id, service_id, frequency, interval_days, start_date, start_time,
          duration_minutes, price, notes, end_date, skipped_dates)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::date[])
       on conflict (id) do nothing
       returning id`,
      [id, actor.salonId, actor.professionalId, row.client_id, row.service_id, row.frequency, row.interval_days, row.start_date, row.start_time,
        row.duration_minutes, row.price, row.notes, row.end_date, row.skipped_dates],
    );
    if (inserted.rowCount === 0) {
      // mesma tentativa reenviada: só segue se a recorrência existir e for desta profissional
      const { rows } = await db.query("select id from public.recurrences where id = $1 and professional_id = $2", [id, actor.professionalId]);
      if (!rows.length) return { ok: false, error: GENERIC_ERROR };
    }
    const { rows } = await db.query(`select ${RECURRENCE_COLUMNS} from public.recurrences where id = $1`, [id]);
    const created = await insertMissingOccurrences(db, actor, rows[0] as RecurrenceRow, dates);
    return { ok: true, id, created };
  } catch {
    // a transação inteira é desfeita: não sobra recorrência "pela metade"
    return { ok: false, error: GENERIC_ERROR };
  }
}

/**
 * Repõe, para cada recorrência ATIVA da profissional, os atendimentos que faltam até 6 meses à frente.
 * Roda quando ela abre o app; é idempotente. Datas puladas e dias cancelados não são recriados.
 */
export async function topUpRecurrences(db: Queryable, actor: Actor, today: string = todayInZone()): Promise<{ created: number }> {
  const { rows } = await db.query(`select ${RECURRENCE_COLUMNS} from public.recurrences where professional_id = $1 and ended_at is null`, [actor.professionalId]);
  const until = horizonEnd(today);
  let created = 0;
  for (const row of rows as RecurrenceRow[]) {
    const dates = occurrenceDates(ruleOf(row), { from: today, until });
    created += await insertMissingOccurrences(db, actor, row, dates);
  }
  return { created };
}

export type EndResult =
  | { ok: true; cancelled: number; kept: number }
  | { ok: false; error: string };

/**
 * Cancela, a partir de `fromDate`, os atendimentos da série que ainda aguardam confirmação e corta a regra.
 * Os já confirmados, concluídos ou com falta NÃO são tocados (`kept` diz quantos ficaram).
 */
async function cutSeries(db: Queryable, actor: Actor, recurrenceId: string, fromDate: string): Promise<{ cancelled: number; kept: number } | null> {
  const { rows: found } = await db.query("select id, start_date, ended_at from public.recurrences where id = $1 and professional_id = $2", [
    recurrenceId,
    actor.professionalId,
  ]);
  const rec = found[0];
  if (!rec || rec.ended_at) return null;

  const cancelled = await db.query(
    `update public.appointments set status = 'cancelled'
     where recurrence_id = $1 and professional_id = $2 and status = 'awaiting_confirmation' and occurrence_date >= $3`,
    [recurrenceId, actor.professionalId, fromDate],
  );
  const { rows: keptRows } = await db.query(
    `select count(*)::int as n from public.appointments
     where recurrence_id = $1 and occurrence_date >= $2 and status in ('confirmed', 'completed', 'no_show')`,
    [recurrenceId, fromDate],
  );

  // a regra acaba no dia anterior ao corte (ou fica sem data final se o corte é no primeiro dia)
  const lastDay = addDays(fromDate, -1);
  await db.query("update public.recurrences set ended_at = now(), end_date = $3 where id = $1 and professional_id = $2", [
    recurrenceId,
    actor.professionalId,
    lastDay >= (rec.start_date as string) ? lastDay : null,
  ]);
  return { cancelled: cancelled.rowCount ?? 0, kept: keptRows[0].n as number };
}

/** Encerra a recorrência: cancela os futuros que ainda aguardam confirmação e para de gerar novos. */
export async function endRecurrence(db: Queryable, actor: Actor, id: string, today: string = todayInZone()): Promise<EndResult> {
  if (!UUID.test(id)) return { ok: false, error: "Recorrência não encontrada." };
  try {
    const r = await cutSeries(db, actor, id, today);
    if (!r) return { ok: false, error: NOT_FOUND };
    return { ok: true, ...r };
  } catch {
    return { ok: false, error: GENERIC_ERROR };
  }
}

export type ChangeResult =
  | { ok: true; id: string; created: number; cancelled: number; kept: number }
  | { ok: false; error: string };

/**
 * "Alterar a partir de uma data": encerra a série antiga nessa data (cancelando os futuros que aguardam
 * confirmação; os confirmados ficam) e cria uma série nova, começando em `values.startDate`.
 * As duas coisas acontecem juntas: se a nova não puder ser criada, a antiga volta como estava.
 */
export async function changeRecurrenceFrom(
  db: Queryable,
  actor: Actor,
  oldId: string,
  newId: string,
  values: unknown,
  skippedDates: string[],
  today: string = todayInZone(),
): Promise<ChangeResult> {
  if (!UUID.test(oldId) || !UUID.test(newId)) return { ok: false, error: "Recorrência não encontrada." };
  const parsed = recurrenceSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: "Confira os campos e tente de novo." };

  const { rows } = await db.query("select id, client_id, ended_at from public.recurrences where id = $1 and professional_id = $2", [oldId, actor.professionalId]);
  const old = rows[0];
  if (!old || old.ended_at) return { ok: false, error: NOT_FOUND };
  if (old.client_id !== parsed.data.clientId) return { ok: false, error: "A recorrência é de outra cliente." };

  const fromDate = parsed.data.startDate;
  const refError = await validateReferences(db, actor, parsed.data.clientId, parsed.data.serviceId);
  if (refError) return { ok: false, error: refError };
  if (fromDate < today) return { ok: false, error: "A data do primeiro atendimento não pode ser passada." };

  await db.query("savepoint change_recurrence");
  try {
    const cut = await cutSeries(db, actor, oldId, fromDate);
    if (!cut) {
      await db.query("rollback to savepoint change_recurrence");
      return { ok: false, error: NOT_FOUND };
    }
    const created = await createRecurrence(db, actor, newId, values, skippedDates, today);
    if (!created.ok) {
      // devolve a série antiga ao estado anterior
      await db.query("rollback to savepoint change_recurrence");
      return { ok: false, error: created.error };
    }
    return { ok: true, id: newId, created: created.created, cancelled: cut.cancelled, kept: cut.kept };
  } catch {
    await db.query("rollback to savepoint change_recurrence").catch(() => {});
    return { ok: false, error: GENERIC_ERROR };
  }
}

export type { RecurrenceFormValues };
export { RECURRENCE_COLUMNS };
