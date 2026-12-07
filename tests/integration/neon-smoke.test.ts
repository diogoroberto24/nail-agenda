import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { withUser } from "@/lib/db/with-user";

/**
 * Fase 1 da migração para o Neon: o banco REAL do Neon, conectado como o site (usuário nail_app, pelo pooler).
 * Cria um salão de teste com o dono do banco, confere as regras de segurança e apaga tudo no final.
 * Usa o banco de TESTES (NEON_TEST_OWNER_URL e TEST_DATABASE_URL, gravados pelo npm run neon:setup).
 */
const env = process.env;
const owner = new pg.Pool({ connectionString: env.NEON_TEST_OWNER_URL, max: 2 });
const app = new pg.Pool({ connectionString: env.TEST_DATABASE_URL, max: 3 });

const MARK = "__teste_neon__";
const ids = {
  salon: randomUUID(),
  userA: randomUUID(),
  userB: randomUUID(),
  outsider: randomUUID(),
  proA: randomUUID(),
  proB: randomUUID(),
  client: randomUUID(),
  serviceA: randomUUID(),
  apptA: randomUUID(),
};

beforeAll(async () => {
  const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);
  await q('insert into public."user" (id, name, email) values ($1, $2, $3), ($4, $5, $6), ($7, $8, $9)', [
    ids.userA, `${MARK} Ana`, `${ids.userA}@teste.invalid`,
    ids.userB, `${MARK} Bia`, `${ids.userB}@teste.invalid`,
    ids.outsider, `${MARK} Fora`, `${ids.outsider}@teste.invalid`,
  ]);
  await q("insert into public.salons (id, name) values ($1, $2)", [ids.salon, `${MARK} Salão`]);
  await q("insert into public.salon_members (salon_id, user_id, role) values ($1, $2, 'owner'), ($1, $3, 'professional')", [ids.salon, ids.userA, ids.userB]);
  await q("insert into public.professionals (id, salon_id, user_id, display_name) values ($1, $3, $4, 'Ana'), ($2, $3, $5, 'Bia')", [ids.proA, ids.proB, ids.salon, ids.userA, ids.userB]);
  await q("insert into public.clients (id, salon_id, full_name, phone, created_by) values ($1, $2, $3, '5511999990001', $4)", [ids.client, ids.salon, `${MARK} Cliente`, ids.userA]);
  await q("insert into public.services (id, salon_id, professional_id, name, default_duration_minutes, default_price) values ($1, $2, $3, 'Esmaltação', 40, 50)", [ids.serviceA, ids.salon, ids.proA]);
  await q(
    `insert into public.appointments (id, salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking, created_by)
     values ($1, $2, $3, $4, $5, '2031-03-10T13:00:00Z', '2031-03-10T13:40:00Z', 40, 50, $6)`,
    [ids.apptA, ids.salon, ids.proA, ids.client, ids.serviceA, ids.userA],
  );
});

afterAll(async () => {
  await owner.query("delete from public.appointments where salon_id = $1", [ids.salon]);
  await owner.query("delete from public.services where salon_id = $1", [ids.salon]);
  await owner.query("delete from public.clients where salon_id = $1", [ids.salon]);
  await owner.query("delete from public.professionals where salon_id = $1", [ids.salon]);
  await owner.query("delete from public.salon_members where salon_id = $1", [ids.salon]);
  await owner.query("delete from public.salons where id = $1", [ids.salon]);
  await owner.query('delete from public."user" where id = any($1::uuid[])', [[ids.userA, ids.userB, ids.outsider]]);
  await owner.end();
  await app.end();
});

describe("Neon: o site entra com um usuário restrito", () => {
  it("o usuário do site não é dono, nem superusuário, nem ignora as regras", async () => {
    const { rows } = await app.query("select current_user as u, r.rolsuper, r.rolbypassrls from pg_roles r where r.rolname = current_user");
    expect(rows[0]).toEqual({ u: "nail_app", rolsuper: false, rolbypassrls: false });
  });

  it("não consegue apagar tabelas nem ler os códigos de convite", async () => {
    await expect(app.query("drop table public.clients")).rejects.toThrow(/must be owner|permission denied/i);
    await expect(app.query("select * from private.invite_codes")).rejects.toThrow(/permission denied/i);
    await expect(app.query("delete from public.appointments where id = $1", [ids.apptA])).rejects.toThrow(/permission denied/i);
  });
});

describe("Neon: regras de segurança com o usuário logado", () => {
  it("sem usuário informado, nada do salão aparece", async () => {
    const r = await withUser(app, null, (db) => db.query("select id from public.clients where salon_id = $1", [ids.salon]));
    expect(r.rows).toHaveLength(0);
  });

  it("membro do salão vê a cliente (cadastro compartilhado)", async () => {
    const a = await withUser(app, ids.userA, (db) => db.query("select id from public.clients where id = $1", [ids.client]));
    const b = await withUser(app, ids.userB, (db) => db.query("select id from public.clients where id = $1", [ids.client]));
    expect(a.rows).toHaveLength(1);
    expect(b.rows).toHaveLength(1);
  });

  it("agenda privada: a dona vê o atendimento; a colega e quem é de fora, não", async () => {
    const own = await withUser(app, ids.userA, (db) => db.query("select id from public.appointments where id = $1", [ids.apptA]));
    const colleague = await withUser(app, ids.userB, (db) => db.query("select id from public.appointments where id = $1", [ids.apptA]));
    const outsider = await withUser(app, ids.outsider, (db) => db.query("select id from public.clients where salon_id = $1", [ids.salon]));
    expect(own.rows).toHaveLength(1);
    expect(colleague.rows).toHaveLength(0);
    expect(outsider.rows).toHaveLength(0);
  });

  it("a colega não altera o atendimento da outra", async () => {
    const r = await withUser(app, ids.userB, (db) => db.query("update public.appointments set notes = 'x' where id = $1", [ids.apptA]));
    expect(r.rowCount).toBe(0);
  });

  it("o usuário informado vale só dentro da transação: a conexão reaproveitada não o herda", async () => {
    await withUser(app, ids.userA, (db) => db.query("select 1"));
    // mesma pool, fora de withUser: sem usuário
    const { rows } = await app.query("select current_setting('request.jwt.claim.sub', true) as sub");
    expect(rows[0].sub ?? "").toBe("");
    const leak = await app.query("select id from public.appointments where id = $1", [ids.apptA]);
    expect(leak.rows).toHaveLength(0);
  });

  it("erro dentro da transação desfaz tudo", async () => {
    await expect(
      withUser(app, ids.userA, async (db) => {
        await db.query("update public.clients set notes = 'mudou' where id = $1", [ids.client]);
        throw new Error("falha simulada");
      }),
    ).rejects.toThrow("falha simulada");
    const { rows } = await owner.query("select notes from public.clients where id = $1", [ids.client]);
    expect(rows[0].notes).toBeNull();
  });

  it("id de usuário inválido é recusado antes de ir ao banco", async () => {
    await expect(withUser(app, "nao-e-uuid", (db) => db.query("select 1"))).rejects.toThrow("Usuário inválido.");
  });
});

describe("Neon: tabelas de login e cadastro com convite", () => {
  it("o site acessa as tabelas do Better Auth", async () => {
    const { rows } = await app.query('select count(*)::int as n from public."user" where id = $1', [ids.userA]);
    expect(rows[0].n).toBe(1);
  });

  it("toda conta nova ganha um profile", async () => {
    const { rows } = await owner.query("select full_name from public.profiles where id = $1", [ids.userA]);
    expect(rows[0].full_name).toBe(`${MARK} Ana`);
  });

  it("a conferência do convite funciona pelo usuário do site", async () => {
    const r = await withUser(app, ids.outsider, (db) => db.query("select private.check_invite_code($1) as ok", ["codigo-que-nao-existe-123"]));
    expect(r.rows[0].ok).toBe(false);
  });
});
