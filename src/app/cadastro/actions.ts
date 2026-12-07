"use server";

import { headers } from "next/headers";
import { SIGNUP_MESSAGES } from "@/lib/auth/signup-errors";
import { getAuth } from "@/lib/auth/server";
import { signUpProfessional } from "@/lib/auth/service";
import { getPool } from "@/lib/db/pool";

export type SignupActionResult = { ok: true } | { ok: false; error: string };

/** Cria a conta (com código de convite) e já entra, com a sessão lembrada neste aparelho. */
export async function signup(values: unknown): Promise<SignupActionResult> {
  try {
    const result = await signUpProfessional({ auth: getAuth(), pool: getPool() }, values, await headers());
    if (!result.ok) {
      // só o tipo vai para o log do servidor, sem e-mail, nome nem código
      if (!["invite", "exists", "validation"].includes(result.kind)) console.error("[cadastro] falha", { kind: result.kind });
      return { ok: false, error: result.error };
    }
    return { ok: true };
  } catch (e) {
    console.error("[cadastro] exceção", e instanceof Error ? e.message : "desconhecida");
    return { ok: false, error: SIGNUP_MESSAGES.network };
  }
}
