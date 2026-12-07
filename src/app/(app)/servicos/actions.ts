"use server";

import { revalidatePath } from "next/cache";
import { getCurrentProfessional } from "@/lib/auth/session";
import { isUuid } from "@/lib/data/clients";
import { serviceSchema, toServiceRow } from "@/lib/services/schema";
import { asProfessional } from "@/lib/db/current";

export type SaveServiceResult = { ok: true; id: string } | { ok: false; error: string };

const SESSION_EXPIRED = "Sua sessão expirou. Entre novamente.";
const GENERIC_ERROR = "Não foi possível salvar. Tente de novo.";

/** Cria um serviço PARA A PROFISSIONAL LOGADA (nunca para a colega). */
export async function createServiceAction(values: unknown): Promise<SaveServiceResult> {
  const me = await getCurrentProfessional();
  if (!me) return { ok: false, error: SESSION_EXPIRED };

  const parsed = serviceSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: "Confira os campos e tente de novo." };

  const row = toServiceRow(parsed.data);
  let id: string;
  try {
    const { rows } = await asProfessional(me, (db) =>
      db.query(
        `insert into public.services (salon_id, professional_id, name, description, default_duration_minutes, default_price)
         values ($1, $2, $3, $4, $5, $6) returning id`,
        [me.salonId, me.professionalId, row.name, row.description, row.default_duration_minutes, row.default_price],
      ),
    );
    id = rows[0].id;
  } catch {
    return { ok: false, error: GENERIC_ERROR };
  }

  revalidatePath("/servicos");
  return { ok: true, id };
}

/** Altera só serviços da própria profissional; o preço de atendimentos já marcados não muda. */
export async function updateServiceAction(id: string, values: unknown): Promise<SaveServiceResult> {
  const me = await getCurrentProfessional();
  if (!me) return { ok: false, error: SESSION_EXPIRED };
  if (!isUuid(id)) return { ok: false, error: "Serviço não encontrado." };

  const parsed = serviceSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: "Confira os campos e tente de novo." };

  const row = toServiceRow(parsed.data);
  let updated: number;
  try {
    const result = await asProfessional(me, (db) =>
      db.query(
        `update public.services set name = $3, description = $4, default_duration_minutes = $5, default_price = $6
         where id = $1 and professional_id = $2`,
        [id, me.professionalId, row.name, row.description, row.default_duration_minutes, row.default_price],
      ),
    );
    updated = result.rowCount ?? 0;
  } catch {
    return { ok: false, error: GENERIC_ERROR };
  }
  if (updated === 0) return { ok: false, error: "Serviço não encontrado." };

  revalidatePath("/servicos");
  return { ok: true, id };
}

/** Desativa (ou reativa) um serviço. Serviços inativos continuam no histórico. */
export async function setServiceActiveAction(
  id: string,
  active: boolean,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const me = await getCurrentProfessional();
  if (!me) return { ok: false, error: SESSION_EXPIRED };
  if (!isUuid(id)) return { ok: false, error: "Serviço não encontrado." };

  let updated: number;
  try {
    const result = await asProfessional(me, (db) =>
      db.query("update public.services set active = $3 where id = $1 and professional_id = $2", [id, me.professionalId, active]),
    );
    updated = result.rowCount ?? 0;
  } catch {
    return { ok: false, error: GENERIC_ERROR };
  }
  if (updated === 0) return { ok: false, error: "Serviço não encontrado." };

  revalidatePath("/servicos");
  return { ok: true };
}
