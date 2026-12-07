/**
 * Configuração do Better Auth (login por e-mail e senha), com os usuários guardados no próprio Neon.
 * É uma fábrica: o site usa a instância de src/lib/auth/server.ts; os testes criam a sua com o banco de testes.
 *
 * Não há rota pública do Better Auth (/api/auth/...): login, cadastro, troca de senha e saída passam só pelas
 * ações do servidor deste app, que conferem o código de convite e o limite de tentativas antes.
 */
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import type pg from "pg";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { MAX_PASSWORD, MIN_PASSWORD } from "@/lib/profile/schema";

/** Por quanto tempo o login fica lembrado no aparelho ("lembrar de mim"). */
export const SESSION_DAYS = 30;

export function createAuth(pool: pg.Pool, options: { plugins?: BetterAuthPlugin[]; baseURL?: string; secret?: string } = {}) {
  return betterAuth({
    appName: "Nail Agenda",
    database: pool,
    secret: options.secret ?? process.env.BETTER_AUTH_SECRET,
    baseURL: options.baseURL ?? process.env.BETTER_AUTH_URL,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: MIN_PASSWORD,
      maxPasswordLength: MAX_PASSWORD,
      autoSignIn: true,
      // aceita as senhas vindas do Supabase (bcrypt) e cria as novas no padrão do Better Auth
      password: { hash: hashPassword, verify: verifyPassword },
    },
    session: {
      expiresIn: 60 * 60 * 24 * SESSION_DAYS,
      // renova a validade no máximo uma vez por dia
      updateAge: 60 * 60 * 24,
    },
    advanced: { database: { generateId: "uuid" } },
    // o limite de tentativas fica no banco (private.auth_attempt_allowed), valendo para todas as instâncias
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    plugins: options.plugins ?? [],
  });
}

export type Auth = ReturnType<typeof createAuth>;
