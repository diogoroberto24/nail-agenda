import "server-only";
import pg from "pg";
import "@/lib/db/types";

/**
 * Conexão do SITE com o Neon: usuário restrito (nail_app, membro de "authenticated"), pelo pooler do Neon.
 * Fica só no servidor; o endereço (DATABASE_URL) nunca vai para o navegador.
 */
declare global {
  var __nailAgendaPool: pg.Pool | undefined;
}

export function getPool(): pg.Pool {
  if (!globalThis.__nailAgendaPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL não configurado.");
    // poucas conexões por instância: na Vercel cada função tem a sua e o pooler do Neon agrega
    globalThis.__nailAgendaPool = new pg.Pool({ connectionString, max: 3, idleTimeoutMillis: 10_000 });
  }
  return globalThis.__nailAgendaPool;
}
