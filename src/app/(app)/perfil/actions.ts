"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { getCurrentProfessional } from "@/lib/auth/session";
import { getAuth } from "@/lib/auth/server";
import { getPool } from "@/lib/db/pool";
import { changeEmail, changePassword, updateDisplayName, type ProfileResult } from "@/lib/profile/service";

export type { ProfileResult };

const SESSION_EXPIRED: ProfileResult = { ok: false, error: "Sua sessão expirou. Entre novamente." };

export async function updateDisplayNameAction(values: unknown): Promise<ProfileResult> {
  const me = await getCurrentProfessional();
  if (!me) return SESSION_EXPIRED;
  const result = await updateDisplayName(getPool(), me, values);
  if (result.ok) revalidatePath("/", "layout");
  return result;
}

export async function changePasswordAction(values: unknown): Promise<ProfileResult> {
  const me = await getCurrentProfessional();
  if (!me) return SESSION_EXPIRED;
  return changePassword({ auth: getAuth(), pool: getPool() }, me.userId, await headers(), values);
}

/** Troca o e-mail de acesso na hora, exigindo a senha atual. */
export async function requestEmailChangeAction(values: unknown): Promise<ProfileResult> {
  const me = await getCurrentProfessional();
  if (!me?.email) return SESSION_EXPIRED;
  const result = await changeEmail(getPool(), me.userId, me.email, values);
  if (result.ok) revalidatePath("/perfil");
  return result;
}
