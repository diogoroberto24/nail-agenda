import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listBusyIntervals, listRecentClients } from "@/lib/queries/appointments";
import { as, cleanup, newProfessional, owner, testSalon, type Session } from "./neon-helpers";

/**
 * "Clientes recentes" (etapa 1) e "horários ocupados" (etapa 3) do novo agendamento, no banco de TESTES do Neon,
 * com as MESMAS consultas do app (src/lib/queries/appointments.ts).
 */
const MARK = "__teste_recentes__";
let A: Session;
let B: Session;
let salonId: string;
const ids: Record<string, string> = {};

async function book(clientId: string, who: Session, serviceId: string, day: string) {
  const start = new Date(`${day}T13:00:00Z`);
  await owner.query(
    `insert into public.appointments (salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking, created_by)
     values ($1, $2, $3, $4, $5, $6, 30, 10, $7)`,
    [salonId, who.actor.professionalId, clientId, serviceId, start.toISOString(), new Date(start.getTime() + 30 * 60000).toISOString(), who.userId],
  );
  await new Promise((r) => setTimeout(r, 30)); // created_at diferente em cada marcação
}

const names = (rows: { fullName: string }[]) => rows.filter((c) => c.fullName.startsWith(MARK)).map((c) => c.fullName.replace(`${MARK} `, ""));

beforeAll(async () => {
  salonId = await testSalon();
  A = await newProfessional(salonId, "Ana", MARK);
  B = await newProfessional(salonId, "Bia", MARK);

  for (const [key, name, phone, archived] of [
    ["ana", "Ana", "5511955550001", false],
    ["bia", "Bia", "5511955550002", false],
    ["carla", "Carla", "5511955550003", false],
    ["dani", "Dani (arquivada)", "5511955550004", true],
    ["eva", "Eva (só da colega)", "5511955550005", false],
  ] as const) {
    const { rows } = await owner.query("insert into public.clients (salon_id, full_name, phone, archived_at) values ($1, $2, $3, $4) returning id", [
      salonId,
      `${MARK} ${name}`,
      phone,
      archived ? new Date().toISOString() : null,
    ]);
    ids[key] = rows[0].id;
  }
  const mkService = async (who: Session, name: string) =>
    (
      await owner.query("insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price) values ($1, $2, $3, 30, 10) returning id", [
        salonId,
        who.actor.professionalId,
        `${MARK} ${name}`,
      ])
    ).rows[0].id as string;
  const serviceA = await mkService(A, "Serviço A");
  const serviceB = await mkService(B, "Serviço B");

  // ordem das marcações feitas por A: ana, bia, ana (de novo), dani (arquivada), carla
  await book(ids.ana, A, serviceA, "2031-11-01");
  await book(ids.bia, A, serviceA, "2031-11-02");
  await book(ids.ana, A, serviceA, "2031-11-03");
  await book(ids.dani, A, serviceA, "2031-11-04");
  await book(ids.carla, A, serviceA, "2031-11-05");
  await book(ids.eva, B, serviceB, "2031-11-06"); // marcação da colega
});

afterAll(async () => {
  await cleanup([A, B], MARK);
});

describe("clientes recentes no banco real", () => {
  it("as últimas agendadas por MIM, da mais recente para a mais antiga, sem repetir e sem arquivadas", async () => {
    // Carla (última marcação), Ana (marcou duas vezes: conta uma, na posição da mais recente), Bia; sem Dani (arquivada)
    expect(names(await as(A, (db) => listRecentClients(db, A.actor.professionalId, 10)))).toEqual(["Carla", "Ana", "Bia"]);
  });

  it("clientes que só a colega atendeu não aparecem nas minhas recentes", async () => {
    const recent = await as(A, (db) => listRecentClients(db, A.actor.professionalId, 10));
    expect(recent.some((c) => c.fullName.includes("Eva"))).toBe(false);
    // e, com a agenda privada, eu nem consigo consultar as marcações dela
    expect(await as(A, (db) => listRecentClients(db, B.actor.professionalId, 10))).toEqual([]);
  });

  it("o limite é respeitado e as relações (nome e telefone) vêm junto", async () => {
    const two = await as(A, (db) => listRecentClients(db, A.actor.professionalId, 2));
    expect(two).toHaveLength(2);
    expect(two[0]).toMatchObject({ phone: expect.stringMatching(/^\(\d{2}\) 9?\d{4}-\d{4}$|^55\d{10,11}$/) });
    expect(two[0].fullName.length).toBeGreaterThan(0);
  });
});

const busy = (who: Session, professionalId: string, from: string, to: string) =>
  as(who, (db) => listBusyIntervals(db, professionalId, new Date(from), new Date(to)));

describe("horários ocupados no banco real (etapa Data e horário)", () => {
  it("devolve só os atendimentos da PRÓPRIA profissional no período, e não os da colega", async () => {
    expect(await busy(A, A.actor.professionalId, "2031-11-01T00:00:00Z", "2031-11-08T00:00:00Z")).toHaveLength(5);
    // os atendimentos da colega ficam invisíveis para mim (agenda privada)
    expect(await busy(A, B.actor.professionalId, "2031-11-01T00:00:00Z", "2031-11-08T00:00:00Z")).toHaveLength(0);
  });

  it("respeita os limites do período (meio aberto)", async () => {
    expect(await busy(A, A.actor.professionalId, "2031-11-02T00:00:00Z", "2031-11-03T00:00:00Z")).toHaveLength(1);
    // fim do atendimento (13:30) igual ao início do período não conta
    expect(await busy(A, A.actor.professionalId, "2031-11-01T13:30:00Z", "2031-11-01T14:00:00Z")).toHaveLength(0);
    expect(await busy(A, A.actor.professionalId, "2031-11-01T13:29:00Z", "2031-11-01T14:00:00Z")).toHaveLength(1);
  });

  it("cancelado e falta liberam o horário", async () => {
    await owner.query("update public.appointments set status = 'cancelled' where professional_id = $1 and start_at >= '2031-11-02T00:00:00Z' and start_at < '2031-11-03T00:00:00Z'", [A.actor.professionalId]);
    expect(await busy(A, A.actor.professionalId, "2031-11-02T00:00:00Z", "2031-11-03T00:00:00Z")).toHaveLength(0);
    await owner.query("update public.appointments set status = 'no_show' where professional_id = $1 and start_at >= '2031-11-03T00:00:00Z' and start_at < '2031-11-04T00:00:00Z'", [A.actor.professionalId]);
    expect(await busy(A, A.actor.professionalId, "2031-11-03T00:00:00Z", "2031-11-04T00:00:00Z")).toHaveLength(0);
  });
});
