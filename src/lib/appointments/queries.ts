import { OCCUPYING_STATUSES } from "@/lib/appointments/conflicts";
import type { AppointmentStatus } from "@/lib/appointments/status";
import type { Queryable } from "@/lib/db/with-user";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OverlapRow = {
  id: string;
  start_at: string;
  end_at: string;
  status: AppointmentStatus;
  clients: { full_name: string } | null;
};

/** Atendimentos da mesma profissional que ocupam horário e cruzam o intervalo [start, end). */
export async function findOverlappingAppointments(
  db: Queryable,
  professionalId: string,
  start: Date,
  end: Date,
  excludeId?: string,
): Promise<OverlapRow[]> {
  const exclude = excludeId && UUID.test(excludeId) ? excludeId : null;
  const { rows } = await db.query(
    `select a.id, a.start_at, a.end_at, a.status,
            case when c.id is null then null else json_build_object('full_name', c.full_name) end as clients
     from public.appointments a
     left join public.clients c on c.id = a.client_id
     where a.professional_id = $1
       and a.status = any($2::text[])
       and a.start_at < $4 and a.end_at > $3
       and ($5::uuid is null or a.id <> $5)
     limit 10`,
    [professionalId, [...OCCUPYING_STATUSES], start.toISOString(), end.toISOString(), exclude],
  );
  return rows as OverlapRow[];
}
