/**
 * Regras de criação e edição de atendimentos. Recebe a transação do banco já aberta "em nome" da usuária
 * logada (assim a RLS continua valendo) e a profissional já autenticada, e não depende do Next.js:
 * por isso pode ser testada contra o banco real.
 */
import { appointmentSchema, toAppointmentRow, toAppointmentTimes } from "@/lib/appointments/schema";
import { findOverlaps } from "@/lib/appointments/conflicts";
import { isAppointmentStatus, type AppointmentStatus } from "@/lib/appointments/status";
import { canTransition } from "@/lib/appointments/transitions";
import { findOverlappingAppointments, type OverlapRow } from "@/lib/appointments/queries";
import type { Queryable } from "@/lib/db/with-user";
import { formatTime, toZonedParts } from "@/lib/timezone";

export type ConflictInfo = { id: string; clientName: string; start: string; end: string };

export type SaveAppointmentResult =
  | { ok: true; id: string; date: string; statusReset?: boolean }
  | { ok: false; code: "conflict"; conflicts: ConflictInfo[] }
  | { ok: false; code: "error"; error: string };

export type Actor = { professionalId: string; salonId: string };

const GENERIC_ERROR = "Não foi possível salvar. Tente de novo.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANGED_ELSEWHERE = "Este atendimento já foi alterado em outro aparelho. A tela foi atualizada.";

export function toConflictInfo(rows: OverlapRow[]): ConflictInfo[] {
  return rows.map((r) => ({
    id: r.id,
    clientName: r.clients?.full_name ?? "cliente",
    start: formatTime(r.start_at),
    end: formatTime(r.end_at),
  }));
}

/** Conflitos de horário da profissional (só aviso; nunca bloqueia). */
export async function checkConflicts(
  db: Queryable,
  actor: Actor,
  input: { date: string; time: string; durationMinutes: string; excludeId?: string },
): Promise<ConflictInfo[]> {
  const parsed = appointmentSchema.pick({ date: true, time: true, durationMinutes: true }).safeParse(input);
  if (!parsed.success) return [];
  const { start, end } = toAppointmentTimes(parsed.data);
  return toConflictInfo(await findOverlappingAppointments(db, actor.professionalId, start, end, input.excludeId));
}

/** O serviço precisa ser da profissional (e estar ativo); a cliente precisa existir (e estar ativa). */
async function validateReferences(
  db: Queryable,
  actor: Actor,
  clientId: string,
  serviceId: string,
  keep?: { clientId: string; serviceId: string },
): Promise<string | null> {
  const { rows: services } = await db.query("select id, active from public.services where id = $1 and professional_id = $2", [
    serviceId,
    actor.professionalId,
  ]);
  const service = services[0];
  if (!service) return "Serviço não encontrado.";
  if (!service.active && serviceId !== keep?.serviceId) return "Este serviço está desativado.";

  const { rows: clients } = await db.query("select id, archived_at from public.clients where id = $1", [clientId]);
  const client = clients[0];
  if (!client) return "Cliente não encontrada.";
  if (client.archived_at && clientId !== keep?.clientId) return "Esta cliente está arquivada. Reative-a antes de agendar.";
  return null;
}

/**
 * Cria um atendimento PARA A PROFISSIONAL LOGADA.
 * `id` vem do formulário: reenviar a mesma tentativa (toque repetido, conexão instável) não duplica.
 */
export async function createAppointment(
  db: Queryable,
  actor: Actor,
  id: string,
  values: unknown,
  confirmConflict: boolean,
): Promise<SaveAppointmentResult> {
  if (!UUID.test(id)) return { ok: false, code: "error", error: GENERIC_ERROR };

  const parsed = appointmentSchema.safeParse(values);
  if (!parsed.success) return { ok: false, code: "error", error: "Confira os campos e tente de novo." };
  const row = toAppointmentRow(parsed.data);

  const refError = await validateReferences(db, actor, row.client_id, row.service_id);
  if (refError) return { ok: false, code: "error", error: refError };

  if (!confirmConflict) {
    const { start, end } = toAppointmentTimes(parsed.data);
    const overlaps = await findOverlappingAppointments(db, actor.professionalId, start, end);
    if (overlaps.length) return { ok: false, code: "conflict", conflicts: toConflictInfo(overlaps) };
  }

  try {
    // "on conflict do nothing": um reenvio da mesma tentativa não derruba a transação
    const inserted = await db.query(
      `insert into public.appointments
         (id, salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking, notes)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (id) do nothing
       returning id`,
      [id, actor.salonId, actor.professionalId, row.client_id, row.service_id, row.start_at, row.end_at, row.duration_minutes_at_booking, row.price_at_booking, row.notes],
    );
    if (inserted.rowCount === 0) {
      // mesma tentativa reenviada: confirma que o atendimento existe e é desta profissional
      const { rows } = await db.query("select id from public.appointments where id = $1 and professional_id = $2", [id, actor.professionalId]);
      if (!rows.length) return { ok: false, code: "error", error: GENERIC_ERROR };
    }
  } catch {
    return { ok: false, code: "error", error: GENERIC_ERROR };
  }

  return { ok: true, id, date: parsed.data.date };
}

/**
 * Altera (ou remarca) um atendimento da própria profissional.
 * Regra: se o atendimento estava CONFIRMADO e a data ou o horário de início mudaram, ele volta para
 * "aguardando confirmação" (a cliente precisa confirmar o novo horário). Outras alterações não mexem no status.
 */
export async function updateAppointment(
  db: Queryable,
  actor: Actor,
  id: string,
  values: unknown,
  confirmConflict: boolean,
): Promise<SaveAppointmentResult> {
  if (!UUID.test(id)) return { ok: false, code: "error", error: "Atendimento não encontrado." };

  const parsed = appointmentSchema.safeParse(values);
  if (!parsed.success) return { ok: false, code: "error", error: "Confira os campos e tente de novo." };
  const row = toAppointmentRow(parsed.data);

  const { rows: found } = await db.query(
    "select id, client_id, service_id, status, start_at from public.appointments where id = $1 and professional_id = $2",
    [id, actor.professionalId],
  );
  const current = found[0];
  if (!current) return { ok: false, code: "error", error: "Atendimento não encontrado." };
  if (current.status !== "awaiting_confirmation" && current.status !== "confirmed") {
    return { ok: false, code: "error", error: "Este atendimento não pode mais ser editado." };
  }

  const refError = await validateReferences(db, actor, row.client_id, row.service_id, {
    clientId: current.client_id,
    serviceId: current.service_id,
  });
  if (refError) return { ok: false, code: "error", error: refError };

  if (!confirmConflict) {
    const { start, end } = toAppointmentTimes(parsed.data);
    const overlaps = findOverlaps(start, end, await findOverlappingAppointments(db, actor.professionalId, start, end, id), id);
    if (overlaps.length) return { ok: false, code: "conflict", conflicts: toConflictInfo(overlaps) };
  }

  const rescheduled = new Date(current.start_at).getTime() !== new Date(row.start_at).getTime();
  const statusReset = current.status === "confirmed" && rescheduled;

  try {
    const updated = await db.query(
      `update public.appointments
         set client_id = $3, service_id = $4, start_at = $5, end_at = $6, duration_minutes_at_booking = $7,
             price_at_booking = $8, notes = $9, status = case when $10::boolean then 'awaiting_confirmation' else status end
       where id = $1 and professional_id = $2`,
      [id, actor.professionalId, row.client_id, row.service_id, row.start_at, row.end_at, row.duration_minutes_at_booking, row.price_at_booking, row.notes, statusReset],
    );
    if (updated.rowCount === 0) return { ok: false, code: "error", error: "Atendimento não encontrado." };
  } catch {
    return { ok: false, code: "error", error: GENERIC_ERROR };
  }

  return { ok: true, id, date: toZonedParts(row.start_at).date, ...(statusReset ? { statusReset: true } : {}) };
}

export type SetStatusResult =
  | { ok: true; status: AppointmentStatus }
  | { ok: false; error: string };

/**
 * Muda o status de um atendimento da própria profissional (confirmar, concluir, não compareceu, cancelar).
 * Só aceita transições permitidas e só se o status ainda for o que a tela mostrava: se outro aparelho
 * já alterou, a mudança não é aplicada às cegas. Cancelar libera o horário (não exige motivo).
 */
export async function setAppointmentStatus(
  db: Queryable,
  actor: Actor,
  id: string,
  next: AppointmentStatus,
  expectedCurrent?: AppointmentStatus,
): Promise<SetStatusResult> {
  if (!UUID.test(id) || !isAppointmentStatus(next)) return { ok: false, error: "Atendimento não encontrado." };

  const { rows } = await db.query("select id, status from public.appointments where id = $1 and professional_id = $2", [id, actor.professionalId]);
  const current = rows[0];
  if (!current) return { ok: false, error: "Atendimento não encontrado." };

  const from = current.status as AppointmentStatus;
  if (expectedCurrent && from !== expectedCurrent) return { ok: false, error: CHANGED_ELSEWHERE };
  if (!canTransition(from, next)) return { ok: false, error: "Esta mudança de status não é permitida." };

  try {
    // o filtro por status atual impede que duas mudanças simultâneas se sobreponham
    const updated = await db.query("update public.appointments set status = $3 where id = $1 and professional_id = $2 and status = $4", [
      id,
      actor.professionalId,
      next,
      from,
    ]);
    if (updated.rowCount === 0) return { ok: false, error: CHANGED_ELSEWHERE };
  } catch {
    return { ok: false, error: GENERIC_ERROR };
  }
  return { ok: true, status: next };
}
