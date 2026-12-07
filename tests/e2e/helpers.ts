import "../../src/lib/db/types";
import pg from "pg";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createAuth } from "../../src/lib/auth/better-auth";

/** Marca de todos os dados criados pelos testes E2E (usada para limpar). */
export const MARK = "__e2e__";
export const AUTH_DIR = path.resolve("tests/e2e/.auth");
export const FIXTURE_FILE = path.join(AUTH_DIR, "fixture.json");

/** Os E2E usam SEMPRE o banco de TESTES do Neon (o servidor dos testes também: ver playwright.config.ts). */
export function loadEnv() {
  if (!process.env.TEST_DATABASE_URL && existsSync(".env.local")) process.loadEnvFile(".env.local");
  for (const k of ["NEON_TEST_OWNER_URL", "TEST_DATABASE_URL", "BETTER_AUTH_SECRET"]) {
    if (!process.env[k]) throw new Error(`Falta ${k} no .env.local (rode npm run neon:setup).`);
  }
}

let ownerPool: pg.Pool | undefined;
/** Dono do banco de testes: prepara e confere dados (sem as regras de segurança). */
export async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  ownerPool ??= new pg.Pool({ connectionString: process.env.NEON_TEST_OWNER_URL, max: 2 });
  return (await ownerPool.query(text, params)).rows as T[];
}

export async function closeDb() {
  await ownerPool?.end();
  ownerPool = undefined;
}

export type Fixture = {
  salonId: string;
  proA: { id: string; name: string; email: string; password: string };
  proB: { id: string; name: string };
  clientName: string;
  clientId: string;
  today: string;
  tomorrow: string;
  appointments: { confirmedA: string; awaitingA: string; awaitingB: string; todayA: string };
};

export function readFixture(): Fixture {
  return JSON.parse(readFileSync(FIXTURE_FILE, "utf8"));
}

/** Apaga tudo que os testes E2E criaram (inclusive o que foi criado pela interface) e as contas de teste. */
export async function cleanup() {
  const clients = (await sql<{ id: string }>("select id from public.clients where full_name like $1", [`${MARK}%`])).map((c) => c.id);
  const users = (await sql<{ id: string }>('select id from public."user" where email like $1', ["e2e-%@teste.invalid"])).map((u) => u.id);
  const pros = (await sql<{ id: string }>("select id from public.professionals where user_id = any($1::uuid[])", [users])).map((p) => p.id);
  await sql("delete from public.appointments where client_id = any($1::uuid[]) or professional_id = any($2::uuid[])", [clients, pros]);
  // a recorrência referencia a cliente e o serviço: vem depois dos atendimentos e antes deles
  await sql("delete from public.recurrences where client_id = any($1::uuid[]) or professional_id = any($2::uuid[])", [clients, pros]);
  await sql("delete from public.services where name like $1 or professional_id = any($2::uuid[])", [`${MARK}%`, pros]);
  await sql("delete from public.clients where id = any($1::uuid[])", [clients]);
  await sql("delete from public.professionals where id = any($1::uuid[])", [pros]);
  await sql("delete from public.salon_members where user_id = any($1::uuid[])", [users]);
  await sql('delete from public."user" where id = any($1::uuid[])', [users]);
}

/**
 * Cria uma sessão NOVA pelo Better Auth (a mesma chamada que o app faz no login) e devolve os cookies no
 * formato do Playwright. Não digita senha em nenhum formulário.
 */
export async function createSessionState(email: string, password: string) {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
  try {
    const auth = createAuth(pool, { baseURL: "http://localhost:3100" });
    const { headers } = await auth.api.signInEmail({ body: { email, password, rememberMe: true }, returnHeaders: true });
    const expires = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
    const cookies = headers.getSetCookie().map((raw) => {
      const [pair, ...attrs] = raw.split(";").map((p) => p.trim());
      const eq = pair.indexOf("=");
      return {
        name: pair.slice(0, eq),
        value: pair.slice(eq + 1),
        domain: "localhost",
        path: "/",
        expires,
        httpOnly: attrs.some((a) => a.toLowerCase() === "httponly"),
        secure: false,
        sameSite: "Lax" as const,
      };
    });
    if (!cookies.some((c) => c.name.includes("session_token"))) throw new Error("Sessão de teste não criada.");
    return { cookies, origins: [] as never[] };
  } finally {
    await pool.end();
  }
}
