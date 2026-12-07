"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { LoginValues } from "@/lib/auth/schemas";
import { getAuth } from "@/lib/auth/server";
import { signInWithPassword, signOut } from "@/lib/auth/service";
import { getPool } from "@/lib/db/pool";

export type LoginResult = { ok: true } | { ok: false; error: string };

export async function login(values: LoginValues): Promise<LoginResult> {
  try {
    // a validação do navegador não basta: o serviço revalida no servidor
    const result = await signInWithPassword({ auth: getAuth(), pool: getPool() }, values, await headers());
    if (!result.ok) {
      // erros que NÃO são senha errada vão para o log do servidor, sem dados pessoais
      if (result.kind !== "credentials" && result.kind !== "validation") console.error("[login] falha de autenticação", { kind: result.kind });
      return { ok: false, error: result.error };
    }
    return { ok: true };
  } catch (e) {
    console.error("[login] exceção ao autenticar", e instanceof Error ? e.message : "desconhecida");
    return { ok: false, error: "Sem conexão com o servidor. Verifique a internet e tente de novo." };
  }
}

/** Sai só deste aparelho; as sessões em outros aparelhos continuam ("lembrar de mim neste aparelho"). */
export async function logout() {
  await signOut({ auth: getAuth() }, await headers());
  redirect("/login");
}
