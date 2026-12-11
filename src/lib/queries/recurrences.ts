import { isUuid } from "@/lib/queries/clients";
import type { Queryable } from "@/lib/db/with-user";
import { RECURRENCE_COLUMNS, type RecurrenceRow } from "@/lib/recurrence/service";

export type RecurrenceItem = RecurrenceRow & {
  services: { name: string } | null;
  /** serviço alternado (2º, 4º... atendimento), quando a recorrência alterna dois serviços */
  alt_services: { name: string } | null;
  clients: { id: string; full_name: string } | null;
};

const WITH_RELATIONS = `
  select ${RECURRENCE_COLUMNS.split(", ").map((c) => `r.${c}`).join(", ")},
         case when s.id is null then null else json_build_object('name', s.name) end as services,
         case when s2.id is null then null else json_build_object('name', s2.name) end as alt_services,
         case when c.id is null then null else json_build_object('id', c.id, 'full_name', c.full_name) end as clients
  from public.recurrences r
  left join public.services s on s.id = r.service_id
  left join public.services s2 on s2.id = r.alt_service_id
  left join public.clients c on c.id = r.client_id`;

/** Recorrências ATIVAS da profissional logada para uma cliente (a RLS já limita às dela). */
export async function listActiveRecurrencesOfClient(db: Queryable, clientId: string): Promise<RecurrenceItem[]> {
  if (!isUuid(clientId)) return [];
    const { rows } = await db.query(`${WITH_RELATIONS} where r.client_id = $1 and r.ended_at is null order by r.start_date asc`, [clientId]);
  return rows as RecurrenceItem[];
}

export async function getRecurrence(db: Queryable, id: string): Promise<RecurrenceItem | null> {
  if (!isUuid(id)) return null;
    const { rows } = await db.query(`${WITH_RELATIONS} where r.id = $1`, [id]);
  return (rows[0] as RecurrenceItem | undefined) ?? null;
}

/** Ids das clientes que têm recorrência ativa com a profissional logada (para a etiqueta na lista). */
export async function listClientIdsWithActiveRecurrence(db: Queryable): Promise<Set<string>> {
    const { rows } = await db.query("select distinct client_id from public.recurrences where ended_at is null limit 1000");
  return new Set(rows.map((r) => r.client_id as string));
}

export type SeriesOccurrence = { id: string; start_at: string; end_at: string; status: string; occurrence_date: string; service_name: string | null };

/** Próximos atendimentos da série (que ainda não terminaram e não foram cancelados). */
export async function listUpcomingOccurrences(db: Queryable, recurrenceId: string, now: Date, limit = 60): Promise<SeriesOccurrence[]> {
  if (!isUuid(recurrenceId)) return [];
    const { rows } = await db.query(
    `select a.id, a.start_at, a.end_at, a.status, a.occurrence_date, s.name as service_name
     from public.appointments a left join public.services s on s.id = a.service_id
     where a.recurrence_id = $1 and a.status <> 'cancelled' and a.end_at >= $2
     order by a.start_at asc limit $3`,
    [recurrenceId, now.toISOString(), limit],
  );
  return rows as SeriesOccurrence[];
}
