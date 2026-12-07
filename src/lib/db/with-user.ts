import type pg from "pg";
import "@/lib/db/types";

/**
 * Executa consultas "em nome" de um usuário logado: abre uma transação, informa ao banco quem é o usuário
 * (request.jwt.claim.sub, válido só nesta transação) e as regras de RLS passam a valer para ele, como no Supabase.
 * Sem usuário (null), nenhuma regra libera dados do salão.
 *
 * Recebe o pool por parâmetro (e não o importa) para poder ser usado também nos testes e nos scripts.
 */
export type Queryable = Pick<pg.PoolClient, "query">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function withUser<T>(pool: Pick<pg.Pool, "connect">, userId: string | null, fn: (db: Queryable) => Promise<T>): Promise<T> {
  if (userId !== null && !UUID.test(userId)) throw new Error("Usuário inválido.");
  const client = await pool.connect();
  try {
    await client.query("begin");
    // is_local = true: o valor some no fim da transação, então uma conexão reaproveitada nunca "herda" o usuário
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [userId ?? ""]);
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
