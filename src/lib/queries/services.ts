import { isUuid } from "@/lib/queries/clients";
import type { Queryable } from "@/lib/db/with-user";

export type ServiceRow = {
  id: string;
  professional_id: string;
  name: string;
  description: string | null;
  default_duration_minutes: number;
  default_price: string | number;
  active: boolean;
};

const SERVICE_COLUMNS = "id, professional_id, name, description, default_duration_minutes, default_price, active";

/** Serviços de uma profissional: ativos primeiro, depois por nome. */
export async function listServicesOf(db: Queryable, professionalId: string): Promise<ServiceRow[]> {
    const { rows } = await db.query(`select ${SERVICE_COLUMNS} from public.services where professional_id = $1 limit 500`, [professionalId]);
  return (rows as ServiceRow[]).sort(
    (a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name, "pt-BR", { sensitivity: "base" }),
  );
}

export async function getService(db: Queryable, id: string): Promise<ServiceRow | null> {
  if (!isUuid(id)) return null;
    const { rows } = await db.query(`select ${SERVICE_COLUMNS} from public.services where id = $1`, [id]);
  return (rows[0] as ServiceRow | undefined) ?? null;
}
