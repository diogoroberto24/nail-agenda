"use server";

import { revalidatePath } from "next/cache";
import { getCurrentProfessional } from "@/lib/auth/session";
import { clientSchema, toClientRow } from "@/lib/clients/schema";
import { findClientsByPhone, isUuid } from "@/lib/data/clients";
import { normalizeBrazilPhone } from "@/lib/phone";
import { asProfessional } from "@/lib/db/current";

export type DuplicateClient = { id: string; fullName: string; archived: boolean };

export type SaveClientResult =
  | { ok: true; id: string }
  | { ok: false; code: "duplicate"; duplicates: DuplicateClient[] }
  | { ok: false; code: "error"; error: string };

const SESSION_EXPIRED = "Sua sessão expirou. Entre novamente.";
const GENERIC_ERROR = "Não foi possível salvar. Tente de novo.";

function toDuplicates(rows: { id: string; full_name: string; archived_at: string | null }[]): DuplicateClient[] {
  return rows.map((r) => ({ id: r.id, fullName: r.full_name, archived: r.archived_at !== null }));
}

/** Verifica, durante o preenchimento, se o telefone já está cadastrado. */
export async function checkClientPhoneAction(phone: string, excludeId?: string): Promise<DuplicateClient[]> {
  const me = await getCurrentProfessional();
  if (!me) return [];
  const normalized = normalizeBrazilPhone(String(phone ?? ""));
  if (!normalized) return [];
  return toDuplicates(await findClientsByPhone(normalized, excludeId));
}

export async function createClientAction(values: unknown, allowDuplicate: boolean): Promise<SaveClientResult> {
  const me = await getCurrentProfessional();
  if (!me) return { ok: false, code: "error", error: SESSION_EXPIRED };

  const parsed = clientSchema.safeParse(values);
  if (!parsed.success) return { ok: false, code: "error", error: "Confira os campos e tente de novo." };
  const row = toClientRow(parsed.data);

  if (!allowDuplicate) {
    const duplicates = await findClientsByPhone(row.phone);
    if (duplicates.length) return { ok: false, code: "duplicate", duplicates: toDuplicates(duplicates) };
  }

  let id: string;
  try {
    // created_by é preenchido pelo banco com a usuária logada (a RLS confere)
    const { rows } = await asProfessional(me, (db) =>
      db.query(
        `insert into public.clients (salon_id, full_name, phone, notes, birth_day, birth_month, birth_year)
         values ($1, $2, $3, $4, $5, $6, $7) returning id`,
        [me.salonId, row.full_name, row.phone, row.notes, row.birth_day, row.birth_month, row.birth_year],
      ),
    );
    id = rows[0].id;
  } catch {
    return { ok: false, code: "error", error: GENERIC_ERROR };
  }

  revalidatePath("/clientes");
  return { ok: true, id };
}

export async function updateClientAction(
  id: string,
  values: unknown,
  allowDuplicate: boolean,
): Promise<SaveClientResult> {
  const me = await getCurrentProfessional();
  if (!me) return { ok: false, code: "error", error: SESSION_EXPIRED };
  if (!isUuid(id)) return { ok: false, code: "error", error: "Cliente não encontrada." };

  const parsed = clientSchema.safeParse(values);
  if (!parsed.success) return { ok: false, code: "error", error: "Confira os campos e tente de novo." };
  const row = toClientRow(parsed.data);

  if (!allowDuplicate) {
    const duplicates = await findClientsByPhone(row.phone, id);
    if (duplicates.length) return { ok: false, code: "duplicate", duplicates: toDuplicates(duplicates) };
  }

  let updated: number;
  try {
    const result = await asProfessional(me, (db) =>
      db.query(
        `update public.clients
         set full_name = $2, phone = $3, notes = $4, birth_day = $5, birth_month = $6, birth_year = $7
         where id = $1`,
        [id, row.full_name, row.phone, row.notes, row.birth_day, row.birth_month, row.birth_year],
      ),
    );
    updated = result.rowCount ?? 0;
  } catch {
    return { ok: false, code: "error", error: GENERIC_ERROR };
  }
  if (updated === 0) return { ok: false, code: "error", error: "Cliente não encontrada." };

  revalidatePath("/clientes");
  revalidatePath(`/clientes/${id}`);
  return { ok: true, id };
}

/** Arquiva (ou reativa) uma cliente. Nunca apaga: o histórico de atendimentos é preservado. */
export async function setClientArchivedAction(
  id: string,
  archived: boolean,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const me = await getCurrentProfessional();
  if (!me) return { ok: false, error: SESSION_EXPIRED };
  if (!isUuid(id)) return { ok: false, error: "Cliente não encontrada." };

  let updated: number;
  try {
    const result = await asProfessional(me, (db) =>
      db.query("update public.clients set archived_at = case when $2::boolean then now() else null end where id = $1", [id, archived]),
    );
    updated = result.rowCount ?? 0;
  } catch {
    return { ok: false, error: GENERIC_ERROR };
  }
  if (updated === 0) return { ok: false, error: "Cliente não encontrada." };

  revalidatePath("/clientes");
  revalidatePath(`/clientes/${id}`);
  return { ok: true };
}
