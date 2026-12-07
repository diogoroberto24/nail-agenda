import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TABLES, runBackup } from "../../scripts/backup.mjs";
import { runRestore } from "../../scripts/restore.mjs";
import { all, cleanup, newProfessional, one, owner, testSalon, type Session } from "./neon-helpers";

/**
 * Backup e restauração (scripts/backup.mjs e scripts/restore.mjs) no banco de TESTES do Neon:
 * o backup grava tudo e confere; a restauração devolve só o que falta, idêntico, sem tocar no resto.
 */
const MARK = "__teste_backup__";
const url = process.env.NEON_TEST_OWNER_URL;
type Report = Record<string, { noBackup: number; faltando: number; restauradas: number }>;

let dir: string;
let A: Session;
let ids: { client: string; service: string; appointment: string };
let original: { client: unknown; service: unknown; appointment: unknown };

const rowOf = (table: string, id: string) => one(`select * from public.${table} where id = $1`, [id]);
const countOf = async (table: string) => (await one<{ n: number }>(`select count(*)::int as n from public."${table}"`))!.n;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "nail-backup-"));
  const salonId = await testSalon();
  A = await newProfessional(salonId, "Ana", MARK);
  // um registro de senha, como o de qualquer conta, para conferir que o login também volta na restauração
  await owner.query(`insert into public."account" ("accountId", "providerId", "userId", "password", "updatedAt") values ($1::text, 'credential', $1::uuid, 'hash-de-teste', now())`, [A.userId]);
  const client = await one<{ id: string }>("insert into public.clients (salon_id, full_name, phone, notes) values ($1, $2, '5511966660000', 'acentuação: ção, é, ü') returning id", [
    salonId,
    `${MARK} Cliente`,
  ]);
  const service = await one<{ id: string }>(
    "insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price) values ($1, $2, $3, 40, 55.5) returning id",
    [salonId, A.actor.professionalId, `${MARK} Serviço`],
  );
  const appointment = await one<{ id: string }>(
    `insert into public.appointments (salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking, status, notes, created_by)
     values ($1, $2, $3, $4, '2031-12-01T13:00:00Z', '2031-12-01T13:40:00Z', 40, 55.5, 'confirmed', 'obs', $5) returning id`,
    [salonId, A.actor.professionalId, client!.id, service!.id, A.userId],
  );
  ids = { client: client!.id, service: service!.id, appointment: appointment!.id };
  original = { client: await rowOf("clients", ids.client), service: await rowOf("services", ids.service), appointment: await rowOf("appointments", ids.appointment) };
});

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await cleanup([A], MARK);
});

describe("backup e restauração", () => {
  it("o backup grava todas as tabelas (inclusive contas e registros de senha) e confere as contagens", async () => {
    const manifest = (await runBackup(dir, { url })) as unknown as { counts: Record<string, number>; source: string };
    for (const t of TABLES as string[]) expect(existsSync(path.join(dir, `${t}.json`)), t).toBe(true);
    const clients = JSON.parse(readFileSync(path.join(dir, "clients.json"), "utf8"));
    expect(clients.some((c: { id: string }) => c.id === ids.client)).toBe(true);
    expect(manifest.counts.clients).toBe(clients.length);
    expect(manifest.counts.user).toBe(await countOf("user"));
    expect(manifest.source).toBe("neon"); // o endereço do banco não vai no manifesto
    // sessões e tokens temporários não entram
    expect(existsSync(path.join(dir, "session.json"))).toBe(false);
    expect(existsSync(path.join(dir, "verification.json"))).toBe(false);
  });

  it("depois de apagar os dados, a simulação mostra o que falta e NÃO grava nada", async () => {
    await owner.query("delete from public.appointments where id = $1", [ids.appointment]);
    await owner.query("delete from public.services where id = $1", [ids.service]);
    await owner.query("delete from public.clients where id = $1", [ids.client]);

    const report = (await runRestore(dir, { confirm: false, url })) as Report;
    expect(report.clients.faltando).toBe(1);
    expect(report.services.faltando).toBe(1);
    expect(report.appointments.faltando).toBe(1);
    expect(report.clients.restauradas).toBe(0);
    expect(await rowOf("clients", ids.client)).toBeUndefined();
  });

  it("a restauração devolve cliente, serviço e atendimento idênticos ao original (ordem das dependências respeitada)", async () => {
    const before = { clients: await countOf("clients"), salons: await countOf("salons"), professionals: await countOf("professionals") };
    const report = (await runRestore(dir, { confirm: true, url })) as Report;
    expect(report.clients.restauradas).toBe(1);
    expect(report.services.restauradas).toBe(1);
    expect(report.appointments.restauradas).toBe(1);
    expect(await rowOf("clients", ids.client)).toEqual(original.client);
    expect(await rowOf("services", ids.service)).toEqual(original.service);
    expect(await rowOf("appointments", ids.appointment)).toEqual(original.appointment);
    expect(await countOf("clients")).toBe(before.clients + 1);
    expect(await countOf("salons")).toBe(before.salons);
    expect(await countOf("professionals")).toBe(before.professionals);
  });

  it("rodar a restauração de novo não muda nada (idempotente) e não altera dados existentes", async () => {
    const [someClient] = await all<{ id: string }>("select id from public.clients limit 1");
    const snapshot = await rowOf("clients", someClient.id);
    const report = (await runRestore(dir, { confirm: true, url })) as Report;
    for (const t of TABLES as string[]) expect(report[t].faltando, t).toBe(0);
    expect(await rowOf("clients", someClient.id)).toEqual(snapshot); // inclusive updated_at: nada foi reescrito
  });

  it("uma conta apagada volta com o mesmo login (registro de senha restaurado)", async () => {
    // apaga a conta e tudo que depende dela (na ordem das dependências)
    await owner.query("delete from public.appointments where professional_id = $1", [A.actor.professionalId]);
    await owner.query("delete from public.services where professional_id = $1", [A.actor.professionalId]);
    await owner.query("delete from public.professionals where user_id = $1", [A.userId]);
    await owner.query("delete from public.salon_members where user_id = $1", [A.userId]);
    await owner.query('delete from public."user" where id = $1', [A.userId]);
    expect(await one('select id from public."account" where "userId" = $1', [A.userId])).toBeUndefined(); // a senha some junto
    const report = (await runRestore(dir, { confirm: true, url })) as Report;
    expect(report.user.restauradas).toBe(1);
    expect(await one('select id from public."user" where id = $1', [A.userId])).toBeDefined();
    expect(report.professionals.restauradas).toBe(1);
    expect(report.account.restauradas).toBe(1);
    expect(await one('select id from public."account" where "userId" = $1', [A.userId])).toBeDefined();
  });

  it("pasta inválida é recusada com mensagem clara", async () => {
    await expect(runRestore(path.join(dir, "nao-existe"), { confirm: true, url })).rejects.toThrow(/Pasta de backup inválida/);
  });
});
