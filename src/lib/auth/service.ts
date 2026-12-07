/**
 * Login, cadastro (com código de convite) e saída, sobre o Better Auth e o Neon.
 * Recebe o Better Auth e o banco por parâmetro (sem depender do Next.js), para ser testado contra o banco de testes.
 */
import type pg from "pg";
import { isAPIError } from "better-auth/api";
import type { Auth } from "@/lib/auth/better-auth";
import { LOGIN_MESSAGES } from "@/lib/auth/login-errors";
import { loginSchema, signupSchema } from "@/lib/auth/schemas";
import { SIGNUP_MESSAGES } from "@/lib/auth/signup-errors";
import { withUser } from "@/lib/db/with-user";

export type AuthDeps = { auth: Auth; pool: pg.Pool };
export type AuthResult = { ok: true; userId: string } | { ok: false; kind: string; error: string };

/** Limites de tentativas (por janela de 15 minutos, salvo indicação). */
export const LIMITS = {
  loginPerEmail: 10,
  loginPerIp: 50,
  signupPerIp: 10,
  window: 15 * 60,
};

/** IP de quem fez o pedido (a Vercel informa em x-forwarded-for). Sem IP, todos caem na mesma chave "desconhecido". */
export function clientIp(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers.get("x-real-ip")?.trim() || "desconhecido";
}

/** Registra a tentativa e diz se ainda está dentro do limite. */
export async function attemptAllowed(pool: pg.Pool, key: string, max: number, windowSeconds = LIMITS.window): Promise<boolean> {
  const { rows } = await withUser(pool, null, (db) => db.query("select private.auth_attempt_allowed($1, $2, $3) as ok", [key, max, windowSeconds]));
  return rows[0].ok === true;
}

function errorCode(error: unknown): string | undefined {
  if (!isAPIError(error)) return undefined;
  const body = error.body as { code?: string } | undefined;
  return body?.code;
}

/** Entra com e-mail e senha. "Lembrar de mim" desligado: o login some ao fechar o navegador. */
export async function signInWithPassword(deps: AuthDeps, values: unknown, headers: Headers): Promise<AuthResult> {
  const parsed = loginSchema.safeParse(values);
  if (!parsed.success) return { ok: false, kind: "validation", error: "Confira o e-mail e a senha." };
  const { email, password, remember } = parsed.data;
  const emailKey = `login:${email}`;

  const okEmail = await attemptAllowed(deps.pool, emailKey, LIMITS.loginPerEmail);
  const okIp = await attemptAllowed(deps.pool, `login-ip:${clientIp(headers)}`, LIMITS.loginPerIp);
  if (!okEmail || !okIp) return { ok: false, kind: "rate-limit", error: LOGIN_MESSAGES["rate-limit"] };

  try {
    const result = await deps.auth.api.signInEmail({ body: { email, password, rememberMe: remember }, headers });
    // login certo: zera as tentativas daquele e-mail
    await withUser(deps.pool, null, (db) => db.query("select private.auth_attempts_reset($1)", [emailKey]));
    return { ok: true, userId: result.user.id };
  } catch (error) {
    const code = errorCode(error);
    if (code === "INVALID_EMAIL_OR_PASSWORD" || code === "INVALID_PASSWORD" || code === "INVALID_EMAIL") {
      return { ok: false, kind: "credentials", error: LOGIN_MESSAGES.credentials };
    }
    return { ok: false, kind: "unknown", error: LOGIN_MESSAGES.unknown };
  }
}

/**
 * Cria a conta com o código de convite e matricula a pessoa no salão como profissional.
 * O código é conferido ANTES de criar a conta (para não sobrar conta sem acesso) e de novo, no banco, na matrícula.
 * Se a matrícula falhar, a conta recém-criada é apagada.
 */
export async function signUpProfessional(deps: AuthDeps, values: unknown, headers: Headers): Promise<AuthResult> {
  const parsed = signupSchema.safeParse(values);
  if (!parsed.success) return { ok: false, kind: "validation", error: "Confira os campos e tente de novo." };
  const { fullName, email, password, inviteCode } = parsed.data;

  if (!(await attemptAllowed(deps.pool, `signup-ip:${clientIp(headers)}`, LIMITS.signupPerIp))) {
    return { ok: false, kind: "rate-limit", error: SIGNUP_MESSAGES["rate-limit"] };
  }

  const { rows } = await withUser(deps.pool, null, (db) => db.query("select private.check_invite_code($1) as ok", [inviteCode]));
  if (rows[0].ok !== true) return { ok: false, kind: "invite", error: SIGNUP_MESSAGES.invite };

  let userId: string;
  try {
    const result = await deps.auth.api.signUpEmail({ body: { name: fullName, email, password, rememberMe: true }, headers });
    userId = result.user.id;
  } catch (error) {
    const code = errorCode(error);
    if (code === "USER_ALREADY_EXISTS" || code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL") {
      return { ok: false, kind: "exists", error: SIGNUP_MESSAGES.exists };
    }
    if (code === "PASSWORD_TOO_SHORT" || code === "PASSWORD_TOO_LONG") {
      return { ok: false, kind: "weak-password", error: SIGNUP_MESSAGES["weak-password"] };
    }
    if (code === "INVALID_EMAIL") return { ok: false, kind: "invalid-email", error: SIGNUP_MESSAGES["invalid-email"] };
    return { ok: false, kind: "unknown", error: SIGNUP_MESSAGES.unknown };
  }

  try {
    await withUser(deps.pool, userId, (db) => db.query("select private.enroll_professional($1)", [inviteCode]));
  } catch (error) {
    // desfaz: sem matrícula, a conta não serve para nada (a sessão some junto, em cascata)
    await deps.pool.query('delete from public."user" where id = $1', [userId]).catch(() => {});
    const message = error instanceof Error ? error.message : "";
    if (message.includes("invalid_invite_code")) return { ok: false, kind: "invite", error: SIGNUP_MESSAGES.invite };
    return { ok: false, kind: "unknown", error: SIGNUP_MESSAGES.unknown };
  }
  return { ok: true, userId };
}

/** Sai só deste aparelho. */
export async function signOut(deps: Pick<AuthDeps, "auth">, headers: Headers): Promise<void> {
  try {
    await deps.auth.api.signOut({ headers });
  } catch {
    // sem sessão válida: já está fora
  }
}
