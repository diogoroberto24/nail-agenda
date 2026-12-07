import { buildClientSearch, clientSearchSql } from "@/lib/clients/search";
import { isUuid } from "@/lib/queries/clients";
import type { Queryable } from "@/lib/db/with-user";
import { pickRecentClients, type RecentClient, type RecentClientRow } from "@/lib/appointments/recent-clients";
import { recurrenceWeekSql } from "@/lib/appointments/home-week";
import type { AppointmentStatus } from "@/lib/appointments/status";

export type AppointmentItem = {
  id: string;
  professional_id: string;
  client_id: string;
  service_id: string;
  start_at: string;
  end_at: string;
  status: AppointmentStatus;
  duration_minutes_at_booking: number;
  price_at_booking: string | number;
  notes: string | null;
  recurrence_id: string | null;
  clients: { id: string; full_name: string; phone: string } | null;
  services: { name: string } | null;
  professionals: { display_name: string } | null;
};

/**
 * Atendimento com cliente, serviço e profissional embutidos (mesmo formato que o app usava).
 * A RLS vale também para as tabelas ligadas: se a ligação não estiver visível, vem null.
 */
const APPOINTMENT_SELECT = `
  select a.id, a.professional_id, a.client_id, a.service_id, a.start_at, a.end_at, a.status,
         a.duration_minutes_at_booking, a.price_at_booking, a.notes, a.recurrence_id,
         case when c.id is null then null else json_build_object('id', c.id, 'full_name', c.full_name, 'phone', c.phone) end as clients,
         case when s.id is null then null else json_build_object('name', s.name) end as services,
         case when p.id is null then null else json_build_object('display_name', p.display_name) end as professionals
  from public.appointments a
  left join public.clients c on c.id = a.client_id
  left join public.services s on s.id = a.service_id
  left join public.professionals p on p.id = a.professional_id`;

/**
 * Atendimentos no intervalo [from, to), do mais cedo para o mais tarde.
 * Cancelados ficam de fora: eles saem da agenda (continuam no banco e no histórico da cliente).
 */
export async function listAppointmentsInRange(db: Queryable, from: Date, to: Date): Promise<AppointmentItem[]> {
    const { rows } = await db.query(
    `${APPOINTMENT_SELECT}
     where a.start_at >= $1 and a.start_at < $2 and a.status <> 'cancelled'
     order by a.start_at asc
     limit 500`,
    [from.toISOString(), to.toISOString()],
  );
  return rows as AppointmentItem[];
}

export async function getAppointment(db: Queryable, id: string): Promise<AppointmentItem | null> {
  if (!isUuid(id)) return null;
    const { rows } = await db.query(`${APPOINTMENT_SELECT} where a.id = $1`, [id]);
  return (rows[0] as AppointmentItem | undefined) ?? null;
}

/** Busca clientes ativas para o seletor do agendamento. */
export async function searchActiveClients(db: Queryable, q: string, limit = 8): Promise<{ id: string; full_name: string; phone: string }[]> {
  const search = buildClientSearch(q);
  const params: unknown[] = [limit];
  let where = "archived_at is null";
  if (search) {
    params.push(search.namePattern, search.phonePattern);
    where += ` and ${clientSearchSql({ name: "full_name", phone: "phone" }, 2)}`;
  }
  const { rows } = await db.query(`select id, full_name, phone from public.clients where ${where} order by full_name asc limit $1`, params);
  return rows;
}

/**
 * Próximos atendimentos (aguardando confirmação ou confirmados) que ainda não terminaram,
 * do mais cedo ao mais tarde. Passa de hoje para os dias seguintes se hoje já acabou.
 * `recurringUntil`: os atendimentos de recorrência só entram se começarem antes desse instante (fim da semana atual).
 */
export async function listUpcomingAppointments(db: Queryable, now: Date, professionalId?: string, limit = 6, recurringUntil?: Date): Promise<AppointmentItem[]> {
    const params: unknown[] = [now.toISOString(), limit];
  let where = "a.status in ('awaiting_confirmation', 'confirmed') and a.end_at >= $1";
  if (professionalId) {
    params.push(professionalId);
    where += ` and a.professional_id = $${params.length}`;
  }
  if (recurringUntil) {
    params.push(recurringUntil.toISOString());
    where += ` and ${recurrenceWeekSql(params.length, "a.")}`;
  }
  const { rows } = await db.query(`${APPOINTMENT_SELECT} where ${where} order by a.start_at asc limit $2`, params);
  return rows as AppointmentItem[];
}

/** Quantos atendimentos aguardam confirmação, de `from` em diante (os de recorrência só até `recurringUntil`, se informado). */
export async function countPendingConfirmations(db: Queryable, from: Date, professionalId?: string, recurringUntil?: Date): Promise<number> {
    const params: unknown[] = [from.toISOString()];
  let where = "status = 'awaiting_confirmation' and start_at >= $1";
  if (professionalId) {
    params.push(professionalId);
    where += ` and professional_id = $${params.length}`;
  }
  if (recurringUntil) {
    params.push(recurringUntil.toISOString());
    where += ` and ${recurrenceWeekSql(params.length)}`;
  }
  const { rows } = await db.query(`select count(*)::int as n from public.appointments where ${where}`, params);
  return rows[0].n as number;
}

/**
 * Últimas clientes que a profissional agendou (as mais recentes primeiro, sem repetir e sem arquivadas).
 * Alimenta "Clientes recentes" na primeira etapa do novo agendamento.
 */
export async function listRecentClients(db: Queryable, professionalId: string, limit = 4): Promise<RecentClient[]> {
    const { rows } = await db.query(
    `select a.client_id,
            case when c.id is null then null
                 else json_build_object('id', c.id, 'full_name', c.full_name, 'phone', c.phone, 'archived_at', c.archived_at) end as clients
     from public.appointments a
     left join public.clients c on c.id = a.client_id
     where a.professional_id = $1
     order by a.created_at desc
     limit 80`,
    [professionalId],
  );
  return pickRecentClients(rows as RecentClientRow[], limit);
}

/**
 * Intervalos ocupados da profissional em [from, to): só atendimentos que ocupam o horário
 * (cancelados e faltas liberam). Usado para marcar os horários na etapa "Data e horário".
 */
export async function listBusyIntervals(db: Queryable, professionalId: string, from: Date, to: Date): Promise<{ startAt: string; endAt: string }[]> {
  const { rows } = await db.query(
    `select start_at, end_at from public.appointments
     where professional_id = $1 and status in ('awaiting_confirmation', 'confirmed', 'completed')
       and start_at < $3 and end_at > $2
     order by start_at asc
     limit 300`,
    [professionalId, from.toISOString(), to.toISOString()],
  );
  return rows.map((r) => ({ startAt: r.start_at as string, endAt: r.end_at as string }));
}
