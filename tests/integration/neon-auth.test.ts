import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { createAuth } from "@/lib/auth/better-auth";
import { LIMITS, signInWithPassword, signOut, signUpProfessional } from "@/lib/auth/service";
import { changeEmail, changePassword, updateDisplayName } from "@/lib/profile/service";

/**
 * Fase 2 da migração: login, cadastro com convite e perfil com o Better Auth, no banco de TESTES do Neon.
 * Exige NEON_TEST_OWNER_URL e TEST_DATABASE_URL no .env.local (npm run neon:setup).
 */
const env = process.env;
const owner = new pg.Pool({ connectionString: env.NEON_TEST_OWNER_URL, max: 2 });
const pool = new pg.Pool({ connectionString: env.TEST_DATABASE_URL, max: 3 });
const auth = createAuth(pool, { baseURL: "http://localhost:3000", secret: "segredo-so-para-testes-0123456789abcdef" });
const deps = { auth, pool };

const RUN = randomUUID().slice(0, 8);
const INVITE = "codigo-de-teste-123";
const email = (tag: string) => `teste-${RUN}-${tag}@exemplo.com`;
const PASSWORD = "senha-de-teste-1234";
let salonId: string;
let ipCounter = 0;
/** Um IP diferente por chamada, para os limites por IP não se somarem entre testes. */
const freshHeaders = () => new Headers({ "x-forwarded-for": `10.${RUN.charCodeAt(0) % 200}.${Math.floor(ipCounter / 250)}.${ipCounter++ % 250}` });
const signupValues = (tag: string, over: Record<string, string> = {}) => ({
  fullName: `Teste ${tag}`,
  email: email(tag),
  password: PASSWORD,
  confirmPassword: PASSWORD,
  inviteCode: INVITE,
  ...over,
});

/** Entra e devolve os cabeçalhos com o cookie de sessão, para as ações que exigem estar logada. */
async function sessionHeaders(mail: string, password: string, rememberMe = true) {
  const { headers } = await auth.api.signInEmail({ body: { email: mail, password, rememberMe }, returnHeaders: true });
  const cookies = headers.getSetCookie();
  const cookie = cookies.map((c) => c.split(";")[0]).join("; ");
  return { headers: new Headers({ cookie }), setCookies: cookies };
}

async function userByEmail(mail: string) {
  const { rows } = await owner.query('select id, name from public."user" where email = $1', [mail]);
  return rows[0] as { id: string; name: string } | undefined;
}

beforeAll(async () => {
  // o banco de testes precisa de um salão e de um código de convite conhecido (nunca o de verdade)
  const { rows } = await owner.query("select id from public.salons order by created_at limit 1");
  salonId = rows[0]?.id ?? (await owner.query("insert into public.salons (name) values ('Salão de Testes') returning id")).rows[0].id;
  await owner.query("select private.set_invite_code($1)", [INVITE]);
});

afterAll(async () => {
  const { rows } = await owner.query('select id from public."user" where email like $1', [`teste-${RUN}-%`]);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await owner.query("delete from public.professionals where user_id = any($1::uuid[])", [ids]);
    await owner.query("delete from public.salon_members where user_id = any($1::uuid[])", [ids]);
    await owner.query('delete from public."user" where id = any($1::uuid[])', [ids]);
  }
  await owner.end();
  await pool.end();
});

describe("cadastro com código de convite", () => {
  it("código errado: recusado e nenhuma conta é criada", async () => {
    const r = await signUpProfessional(deps, signupValues("errado", { inviteCode: "codigo-errado-999" }), freshHeaders());
    expect(r).toMatchObject({ ok: false, kind: "invite", error: "Código de convite inválido." });
    expect(await userByEmail(email("errado"))).toBeUndefined();
  });

  it("código certo: cria a conta e matricula como profissional, com o nome informado", async () => {
    const r = await signUpProfessional(deps, signupValues("certo", { fullName: "  Maria Souza  " }), freshHeaders());
    expect(r.ok).toBe(true);
    const user = await userByEmail(email("certo"));
    expect(user).toBeDefined();
    const { rows } = await owner.query("select display_name, salon_id from public.professionals where user_id = $1", [user!.id]);
    expect(rows).toEqual([{ display_name: "Maria Souza", salon_id: salonId }]);
    const profile = await owner.query("select full_name from public.profiles where id = $1", [user!.id]);
    expect(profile.rows[0].full_name).toBe("Maria Souza");
  });

  it("e-mail já cadastrado é avisado", async () => {
    await signUpProfessional(deps, signupValues("dup"), freshHeaders());
    const again = await signUpProfessional(deps, signupValues("dup", { fullName: "Outra" }), freshHeaders());
    expect(again).toMatchObject({ ok: false, kind: "exists" });
  });

  it("dados inválidos nem chegam ao banco", async () => {
    expect(await signUpProfessional(deps, signupValues("curta", { password: "curta", confirmPassword: "curta" }), freshHeaders())).toMatchObject({ ok: false, kind: "validation" });
    expect(await userByEmail(email("curta"))).toBeUndefined();
  });

  it("a senha nova é guardada no padrão do Better Auth (nunca em texto puro)", async () => {
    const user = await userByEmail(email("certo"));
    const { rows } = await owner.query(`select "password" from public."account" where "userId" = $1 and "providerId" = 'credential'`, [user!.id]);
    expect(rows[0].password).not.toContain(PASSWORD);
    expect(rows[0].password.startsWith("$2")).toBe(false);
  });

  it("limite de cadastros por IP", async () => {
    const headers = new Headers({ "x-forwarded-for": `172.16.${RUN.charCodeAt(1) % 200}.1` });
    for (let i = 0; i < LIMITS.signupPerIp; i++) await signUpProfessional(deps, signupValues(`lim${i}`, { inviteCode: "errado-errado-1" }), headers);
    const blocked = await signUpProfessional(deps, signupValues("lim-final"), headers);
    expect(blocked).toMatchObject({ ok: false, kind: "rate-limit" });
    expect(await userByEmail(email("lim-final"))).toBeUndefined();
  });
});

describe("login", () => {
  it("senha certa entra; errada não", async () => {
    expect(await signInWithPassword(deps, { email: email("certo"), password: PASSWORD, remember: true }, freshHeaders())).toMatchObject({ ok: true });
    expect(await signInWithPassword(deps, { email: email("certo"), password: "senha-errada-999", remember: true }, freshHeaders())).toMatchObject({
      ok: false,
      kind: "credentials",
      error: "E-mail ou senha incorretos.",
    });
    expect(await signInWithPassword(deps, { email: email("ninguem"), password: PASSWORD, remember: true }, freshHeaders())).toMatchObject({ ok: false, kind: "credentials" });
  });

  it("e-mail com maiúsculas e espaços também entra", async () => {
    expect(await signInWithPassword(deps, { email: `  ${email("certo").toUpperCase()} `, password: PASSWORD, remember: true }, freshHeaders())).toMatchObject({ ok: true });
  });

  it("'lembrar de mim': com ele o cookie tem validade; sem ele, some ao fechar o navegador", async () => {
    const lembrar = await sessionHeaders(email("certo"), PASSWORD, true);
    const naoLembrar = await sessionHeaders(email("certo"), PASSWORD, false);
    const sessionCookie = (list: string[]) => list.find((c) => c.includes("session_token="))!;
    expect(sessionCookie(lembrar.setCookies)).toMatch(/Max-Age=\d+/i);
    expect(sessionCookie(naoLembrar.setCookies)).not.toMatch(/Max-Age=|Expires=/i);
  });

  it("depois de muitas senhas erradas para o mesmo e-mail, bloqueia por um tempo (mesmo com a senha certa)", async () => {
    await signUpProfessional(deps, signupValues("bloq"), freshHeaders());
    for (let i = 0; i < LIMITS.loginPerEmail; i++) {
      await signInWithPassword(deps, { email: email("bloq"), password: `errada-${i}-xyz`, remember: true }, freshHeaders());
    }
    expect(await signInWithPassword(deps, { email: email("bloq"), password: PASSWORD, remember: true }, freshHeaders())).toMatchObject({ ok: false, kind: "rate-limit" });
  });

  it("sair encerra a sessão deste aparelho", async () => {
    const { headers } = await sessionHeaders(email("certo"), PASSWORD);
    expect(await auth.api.getSession({ headers })).not.toBeNull();
    await signOut({ auth }, headers);
    expect(await auth.api.getSession({ headers })).toBeNull();
  });
});

describe("contas vindas do Supabase (senha em bcrypt)", () => {
  const legacyEmail = email("legado");
  const legacyPassword = "SenhaDoSupabase123";
  let legacyId: string;

  beforeAll(async () => {
    // como a cópia dos dados vai gravar: mesmo id, e-mail e o hash bcrypt do Supabase ($2a$10$)
    legacyId = randomUUID();
    const hash = bcrypt.hashSync(legacyPassword, 10).replace(/^\$2b\$/, "$2a$");
    await owner.query('insert into public."user" (id, name, email, "emailVerified") values ($1, $2, $3, true)', [legacyId, "Profissional Legada", legacyEmail]);
    await owner.query(`insert into public."account" ("accountId", "providerId", "userId", "password", "updatedAt") values ($1::text, 'credential', $1::uuid, $2, now())`, [legacyId, hash]);
    await owner.query("insert into public.salon_members (salon_id, user_id) values ($1, $2)", [salonId, legacyId]);
    await owner.query("insert into public.professionals (salon_id, user_id, display_name) values ($1, $2, 'Profissional Legada')", [salonId, legacyId]);
  });

  it("entra com a senha de sempre", async () => {
    expect(await signInWithPassword(deps, { email: legacyEmail, password: legacyPassword, remember: true }, freshHeaders())).toMatchObject({ ok: true, userId: legacyId });
    expect(await signInWithPassword(deps, { email: legacyEmail, password: "outra-senha-qualquer", remember: true }, freshHeaders())).toMatchObject({ ok: false, kind: "credentials" });
  });

  it("ao trocar a senha, ela passa para o padrão novo e a antiga deixa de valer", async () => {
    const { headers } = await sessionHeaders(legacyEmail, legacyPassword);
    expect(await changePassword(deps, legacyId, headers, { currentPassword: "errada-errada", newPassword: "NovaSenha456!", confirmPassword: "NovaSenha456!" })).toMatchObject({
      ok: false,
      error: "Senha atual incorreta.",
    });
    expect(await changePassword(deps, legacyId, headers, { currentPassword: legacyPassword, newPassword: "NovaSenha456!", confirmPassword: "NovaSenha456!" })).toEqual({ ok: true, message: "Senha alterada." });
    const { rows } = await owner.query(`select "password" from public."account" where "userId" = $1`, [legacyId]);
    expect(rows[0].password.startsWith("$2")).toBe(false);
    expect(await signInWithPassword(deps, { email: legacyEmail, password: legacyPassword, remember: true }, freshHeaders())).toMatchObject({ ok: false });
    expect(await signInWithPassword(deps, { email: legacyEmail, password: "NovaSenha456!", remember: true }, freshHeaders())).toMatchObject({ ok: true });
  });
});

describe("perfil", () => {
  it("troca o nome em todos os lugares", async () => {
    const user = await userByEmail(email("certo"));
    const { rows } = await owner.query("select id from public.professionals where user_id = $1", [user!.id]);
    expect(await updateDisplayName(pool, { userId: user!.id, professionalId: rows[0].id }, { displayName: "Maria S." })).toEqual({ ok: true, message: "Nome atualizado." });
    const after = await owner.query(
      'select p.display_name, pr.full_name, u.name from public.professionals p join public.profiles pr on pr.id = p.user_id join public."user" u on u.id = p.user_id where p.user_id = $1',
      [user!.id],
    );
    expect(after.rows[0]).toEqual({ display_name: "Maria S.", full_name: "Maria S.", name: "Maria S." });
  });

  it("não troca o nome de outra profissional", async () => {
    const a = await userByEmail(email("certo"));
    const b = await userByEmail(email("dup"));
    const { rows } = await owner.query("select id from public.professionals where user_id = $1", [b!.id]);
    expect(await updateDisplayName(pool, { userId: a!.id, professionalId: rows[0].id }, { displayName: "Invasora" })).toMatchObject({ ok: false });
    const still = await owner.query("select display_name from public.professionals where id = $1", [rows[0].id]);
    expect(still.rows[0].display_name).not.toBe("Invasora");
  });

  it("troca o e-mail na hora, pedindo a senha atual", async () => {
    await signUpProfessional(deps, signupValues("mail"), freshHeaders());
    const user = await userByEmail(email("mail"));
    expect(await changeEmail(pool, user!.id, email("mail"), { newEmail: email("mail-novo"), currentPassword: "errada-errada" })).toMatchObject({
      ok: false,
      field: "currentPassword",
    });
    expect(await changeEmail(pool, user!.id, email("mail"), { newEmail: email("mail"), currentPassword: PASSWORD })).toMatchObject({ ok: false, field: "newEmail" });
    expect(await changeEmail(pool, user!.id, email("mail"), { newEmail: email("certo"), currentPassword: PASSWORD })).toMatchObject({
      ok: false,
      error: "Não foi possível usar este e-mail.",
    });
    const ok = await changeEmail(pool, user!.id, email("mail"), { newEmail: email("mail-novo").toUpperCase(), currentPassword: PASSWORD });
    expect(ok).toMatchObject({ ok: true });
    expect(await signInWithPassword(deps, { email: email("mail-novo"), password: PASSWORD, remember: true }, freshHeaders())).toMatchObject({ ok: true });
    expect(await signInWithPassword(deps, { email: email("mail"), password: PASSWORD, remember: true }, freshHeaders())).toMatchObject({ ok: false });
  });
});
