import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { weekEndUtc } from "@/lib/appointments/home-week";
import { createAppointment } from "@/lib/appointments/service";
import { countPendingConfirmations, listUpcomingAppointments } from "@/lib/queries/appointments";
import { createRecurrence } from "@/lib/recurrence/service";
import { as, cleanup, newProfessional, owner, testSalon, type Session } from "./neon-helpers";

/**
 * Tela Início: atendimentos de recorrência só da semana atual, no banco de TESTES do Neon,
 * com as MESMAS consultas do Início (listUpcomingAppointments e countPendingConfirmations).
 * "Hoje" é fixo (quarta 2031-01-01), então a semana atual é 2030-12-30 a 2031-01-05.
 */
const MARK = "__teste_inicio_semana__";
const TODAY = "2031-01-01";
const NOW = new Date("2031-01-01T12:00:00Z"); // 09:00 em São Paulo
const WEEK_END = weekEndUtc(TODAY); // segunda 2031-01-06 00:00 (São Paulo)

let A: Session;
let clientId: string;
let avulsoNextMonthId: string;

async function upcoming(withLimit: boolean) {
  const rows = await as(A, (db) => listUpcomingAppointments(db, NOW, undefined, 500, withLimit ? WEEK_END : undefined));
  return rows.filter((a) => a.client_id === clientId);
}

beforeAll(async () => {
  const salonId = await testSalon();
  A = await newProfessional(salonId, "Ana", MARK);
  clientId = (await owner.query("insert into public.clients (salon_id, full_name, phone) values ($1, $2, '5511955551111') returning id", [salonId, `${MARK} Cliente`])).rows[0].id;
  const serviceId = (
    await owner.query("insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price) values ($1, $2, $3, 40, 50) returning id", [
      salonId,
      A.actor.professionalId,
      `${MARK} Serviço`,
    ])
  ).rows[0].id;

  // recorrência semanal às quartas, 10:00, a partir de hoje (quarta 01/01/2031): 6 meses de atendimentos
  const rec = await as(A, (db) =>
    createRecurrence(
      db,
      A.actor,
      randomUUID(),
      { clientId, serviceId, frequency: "weekly", intervalDays: "", startDate: "2031-01-01", time: "10:00", durationMinutes: "40", price: "50,00", notes: "", endDate: "" },
      [],
      TODAY,
    ),
  );
  expect(rec.ok).toBe(true);

  // dois atendimentos AVULSOS: um nesta semana (sexta 03/01) e um daqui a um mês (05/02), que devem continuar aparecendo
  const values = (date: string) => ({ clientId, serviceId, date, time: "15:00", durationMinutes: "40", price: "50,00", notes: "" });
  const mk1 = await as(A, (db) => createAppointment(db, A.actor, randomUUID(), values("2031-01-03"), true));
  const mk2 = await as(A, (db) => createAppointment(db, A.actor, randomUUID(), values("2031-02-05"), true));
  expect(mk1.ok && mk2.ok).toBe(true);
  if (mk2.ok) avulsoNextMonthId = mk2.id;
});

afterAll(async () => {
  await cleanup([A], MARK);
});

describe("Início: recorrência só da semana atual", () => {
  it("sem o filtro, os 6 meses da recorrência enchem a lista (o problema)", async () => {
    expect((await upcoming(false)).filter((a) => a.recurrence_id).length).toBeGreaterThan(20);
  });

  it("com o filtro, a recorrência só aparece se começar antes do fim da semana", async () => {
    const recurring = (await upcoming(true)).filter((a) => a.recurrence_id);
    expect(recurring).toHaveLength(1); // só a de hoje, quarta 01/01 às 10:00
    expect(recurring[0].start_at).toBe("2031-01-01T13:00:00.000Z");
  });

  it("atendimentos avulsos continuam todos aparecendo, mesmo os de semanas ou meses à frente", async () => {
    const avulsos = (await upcoming(true)).filter((a) => !a.recurrence_id);
    expect(avulsos).toHaveLength(2);
    expect(avulsos.some((a) => a.id === avulsoNextMonthId)).toBe(true);
  });

  it("a ordem continua do mais cedo para o mais tarde", async () => {
    const list = await upcoming(true);
    expect(list.map((a) => a.start_at)).toEqual([...list.map((a) => a.start_at)].sort());
  });

  it("o contador de confirmações pendentes também só conta a recorrência da semana", async () => {
    // só esta profissional temporária tem atendimentos: o contador dela reflete exatamente o cenário
    const semFiltro = await as(A, (db) => countPendingConfirmations(db, NOW));
    const comFiltro = await as(A, (db) => countPendingConfirmations(db, NOW, undefined, WEEK_END));
    expect(semFiltro).toBeGreaterThan(20);
    expect(comFiltro).toBe(3); // recorrência de hoje + 2 avulsos (todos aguardando confirmação)
  });

  it("a recorrência da semana seguinte só entra quando a semana virar", async () => {
    const nextWeekNow = new Date("2031-01-06T03:00:00Z");
    const rows = await as(A, (db) => listUpcomingAppointments(db, nextWeekNow, undefined, 500, weekEndUtc("2031-01-06")));
    const recurring = rows.filter((a) => a.client_id === clientId && a.recurrence_id);
    expect(recurring.map((a) => a.start_at.slice(0, 10))).toEqual(["2031-01-08"]);
  });
});
