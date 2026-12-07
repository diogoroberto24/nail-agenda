import "server-only";
import { getCurrentProfessional } from "@/lib/auth/session";
import { getPool } from "@/lib/db/pool";
import { withUser, type Queryable } from "@/lib/db/with-user";

export class SessionExpiredError extends Error {
  constructor() {
    super("Sua sessão expirou. Entre novamente.");
  }
}

/**
 * Consultas "em nome" da profissional logada (a RLS do banco vale para ela).
 * Sem sessão válida, lança SessionExpiredError (as páginas já passaram pelo AuthGate antes).
 */
export async function withCurrentUser<T>(fn: (db: Queryable) => Promise<T>): Promise<T> {
  const me = await getCurrentProfessional();
  if (!me) throw new SessionExpiredError();
  return withUser(getPool(), me.userId, fn);
}

/** Consultas em nome de uma profissional já conferida pela ação (evita buscar a sessão duas vezes). */
export function asProfessional<T>(me: { userId: string }, fn: (db: Queryable) => Promise<T>): Promise<T> {
  return withUser(getPool(), me.userId, fn);
}
