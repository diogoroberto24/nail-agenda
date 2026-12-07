import { cleanup, closeDb, loadEnv } from "./helpers";

/** Apaga todos os dados criados pelos testes E2E (mesmo os criados pela interface) e as contas de teste. */
export default async function globalTeardown() {
  loadEnv();
  await cleanup();
  await closeDb();
}
