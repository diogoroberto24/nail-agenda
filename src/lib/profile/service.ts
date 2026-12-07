/**
 * Regras do perfil (nome, senha, e-mail) sobre o Better Auth e o Neon.
 * Recebem o Better Auth e o banco por parâmetro e não dependem do Next.js, para poderem ser testadas.
 */
import type pg from "pg";
import { isAPIError } from "better-auth/api";
import type { Auth } from "@/lib/auth/better-auth";
import { LOGIN_MESSAGES } from "@/lib/auth/login-errors";
import { verifyPassword } from "@/lib/auth/password";
import { attemptAllowed, LIMITS } from "@/lib/auth/service";
import { withUser } from "@/lib/db/with-user";
import { displayNameSchema, emailChangeSchema, passwordChangeSchema } from "@/lib/profile/schema";

export type ProfileResult = { ok: true; message?: string } | { ok: false; error: string; field?: "currentPassword" | "newPassword" | "newEmail" };
export type ProfileActor = { professionalId: string; userId: string };

const GENERIC_ERROR = "Não foi possível salvar. Tente de novo.";
const WRONG_PASSWORD: ProfileResult = { ok: false, error: "Senha atual incorreta.", field: "currentPassword" };
const TOO_MANY: ProfileResult = { ok: false, error: LOGIN_MESSAGES["rate-limit"] };

/** Atualiza o nome de exibição (agenda, saudação, mensagens) em todos os lugares onde ele aparece. */
export async function updateDisplayName(pool: pg.Pool, actor: ProfileActor, values: unknown): Promise<ProfileResult> {
  const parsed = displayNameSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };
  const name = parsed.data.displayName;

  try {
    return await withUser(pool, actor.userId, async (db) => {
      // a RLS só deixa alterar a própria profissional e o próprio perfil
      const pro = await db.query("update public.professionals set display_name = $1 where id = $2 returning id", [name, actor.professionalId]);
      if (pro.rowCount === 0) throw new Error("not-found");
      await db.query("update public.profiles set full_name = $1 where id = $2", [name, actor.userId]);
      await db.query('update public."user" set "name" = $1, "updatedAt" = now() where "id" = $2', [name, actor.userId]);
      return { ok: true as const, message: "Nome atualizado." };
    });
  } catch {
    return { ok: false, error: GENERIC_ERROR };
  }
}

/** Troca a senha exigindo a senha atual (aceita também a senha antiga vinda do Supabase). */
export async function changePassword(deps: { auth: Auth; pool: pg.Pool }, userId: string, headers: Headers, values: unknown): Promise<ProfileResult> {
  const parsed = passwordChangeSchema.safeParse(values);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue.path[0] === "newPassword" ? "newPassword" : undefined;
    return { ok: false, error: issue.message, field };
  }
  if (!(await attemptAllowed(deps.pool, `password:${userId}`, LIMITS.loginPerEmail))) return TOO_MANY;

  try {
    await deps.auth.api.changePassword({
      body: { currentPassword: parsed.data.currentPassword, newPassword: parsed.data.newPassword, revokeOtherSessions: false },
      headers,
    });
  } catch (error) {
    const code = isAPIError(error) ? (error.body as { code?: string } | undefined)?.code : undefined;
    if (code === "INVALID_PASSWORD") return WRONG_PASSWORD;
    if (code === "PASSWORD_TOO_SHORT" || code === "PASSWORD_TOO_LONG") {
      return { ok: false, error: "Esta senha não é aceita. Escolha outra, mais forte.", field: "newPassword" };
    }
    return { ok: false, error: GENERIC_ERROR };
  }
  return { ok: true, message: "Senha alterada." };
}

/**
 * Troca o e-mail de acesso exigindo a senha atual. A troca é imediata (sem e-mail de confirmação):
 * o próximo login já usa o e-mail novo.
 */
export async function changeEmail(pool: pg.Pool, userId: string, currentEmail: string, values: unknown): Promise<ProfileResult> {
  const parsed = emailChangeSchema.safeParse(values);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: issue.message, field: issue.path[0] === "newEmail" ? "newEmail" : "currentPassword" };
  }
  const newEmail = parsed.data.newEmail.toLowerCase();
  if (newEmail === currentEmail.toLowerCase()) return { ok: false, error: "Este já é o seu e-mail de acesso.", field: "newEmail" };
  if (!(await attemptAllowed(pool, `password:${userId}`, LIMITS.loginPerEmail))) return TOO_MANY;

  const { rows } = await pool.query(`select "password" from public."account" where "userId" = $1 and "providerId" = 'credential'`, [userId]);
  const hash = rows[0]?.password as string | undefined;
  if (!hash || !(await verifyPassword({ hash, password: parsed.data.currentPassword }))) return WRONG_PASSWORD;

  try {
    const updated = await pool.query('update public."user" set "email" = $1, "updatedAt" = now() where "id" = $2', [newEmail, userId]);
    if (updated.rowCount === 0) return { ok: false, error: GENERIC_ERROR };
  } catch (error) {
    // e-mail já usado por outra conta (índice único)
    if ((error as { code?: string }).code === "23505") return { ok: false, error: "Não foi possível usar este e-mail.", field: "newEmail" };
    return { ok: false, error: GENERIC_ERROR };
  }
  return { ok: true, message: `E-mail de acesso alterado para ${newEmail}. Use o novo e-mail no próximo login.` };
}
