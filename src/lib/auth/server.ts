import "server-only";
import { nextCookies } from "better-auth/next-js";
import { createAuth, type Auth } from "@/lib/auth/better-auth";
import { getPool } from "@/lib/db/pool";

declare global {
  var __nailAgendaAuth: Auth | undefined;
}

/** Instância do Better Auth do site (cookies de sessão gravados pelas ações do servidor do Next.js). */
export function getAuth(): Auth {
  // nextCookies precisa ser o último plugin
  globalThis.__nailAgendaAuth ??= createAuth(getPool(), { plugins: [nextCookies()] });
  return globalThis.__nailAgendaAuth;
}
