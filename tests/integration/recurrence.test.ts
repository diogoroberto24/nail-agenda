import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { changeRecurrenceFrom, createRecurrence, endRecurrence, previewRecurrence, topUpRecurrences } from "@/lib/recurrence/service";
import { createAppointment, setAppointmentStatus } from "@/lib/appointments/service";
import { horizonEnd } from "@/lib/recurrence/rules";
import { toZonedParts } from "@/lib/timezone";
import { all, as, cleanup, newProfessional, one, testSalon, type Session } from "./neon-helpers";

/**
 * Recorrência contra o banco de TESTES do Neon, com duas profissionais temporárias.
 * "Hoje" é fixo (2031-01-01) para o teste não depender do dia em que roda.
 */
const MARK = "__teste_recorrencia__";
const TODAY = "2031-01-01"; // quarta-feira
const HORIZON = horizonEnd(TODAY); // 2031-07-01

let A: Session;
let B: Session;
let clientId: string;
let svcA: string;
let svcB: string;
let svcA2: string;

const values = (over: Record<string, string> = {}) => ({
  clientId,
  serviceId: svcA,
  frequency: "weekly",
  intervalDays: "",
  startDate: "2031-01-07", // terça-feira
  time: "10:00",
  durationMinutes: "40",
  price: "50,00",
  notes: "",
  endDate: "",
  ...over,
});

const mkId = () => randomUUID();

type Occurrence = { id: string; occurrence_date: string; start_at: string; status: string; price_at_booking: string; duration_minutes_at_booking: number; professional_id: string };

async function occurrencesOf(recId: string, status?: string) {
  return all<Occurrence>(
    `select id, occurrence_date, start_at, status, price_at_booking, duration_minutes_at_booking, professional_id
     from public.appointments where recurrence_id = $1 and ($2::text is null or status = $2) order by occurrence_date`,
    [recId, status ?? null],
  );
}

/** Atualiza como a profissional (a RLS vale); devolve { data } com as linhas alteradas. */
async function upd(s: Session, table: string, patch: Record<string, unknown>, id: string) {
  const keys = Object.keys(patch);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  const { rows } = await as(s, (db) => db.query(`update public.${table} set ${sets} where id = $1 returning id`, [id, ...keys.map((k) => patch[k])]));
  return { data: rows };
}

/** Uma linha (como dono do banco), no formato { data } dos testes antigos. */
async function pick(table: string, cols: string, id: string) {
  return { data: await one<Record<string, any>>(`select ${cols} from public.${table} where id = $1`, [id]) }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const countRecurrences = async (where: string, param: string) =>
  (await one<{ n: number }>(`select count(*)::int as n from public.recurrences where ${where} = $1`, [param]))!.n;

beforeAll(async () => {
  const salonId = await testSalon();
  A = await newProfessional(salonId, "Ana", MARK);
  B = await newProfessional(salonId, "Bia", MARK);
  clientId = (await as(A, (db) => db.query("insert into public.clients (salon_id, full_name, phone) values ($1, $2, '5511966661111') returning id", [salonId, `${MARK} Cliente`]))).rows[0].id;
  const mkSvc = async (s: Session, name: string) =>
    (
      await as(s, (db) =>
        db.query("insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price) values ($1, $2, $3, 40, 50) returning id", [
          s.actor.salonId,
          s.actor.professionalId,
          `${MARK} ${name}`,
        ]),
      )
    ).rows[0].id as string;
  svcA = await mkSvc(A, "Serviço A");
  // segundo serviço da Ana, para alternar: 90 min e R$ 80,00
  svcA2 = (
    await as(A, (db) =>
      db.query("insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price) values ($1, $2, $3, 90, 80) returning id", [
        A.actor.salonId,
        A.actor.professionalId,
        `${MARK} Serviço A2`,
      ]),
    )
  ).rows[0].id as string;
  svcB = await mkSvc(B, "Serviço B");
});

afterAll(async () => {
  await cleanup([A, B], MARK);
});

describe("criar", () => {
  it("semanal: gera os atendimentos de 7 em 7 dias até 6 meses, como aguardando confirmação, com duração e preço da regra", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values(), [], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const occ = await occurrencesOf(r.id);
    expect(occ.length).toBe(r.created);
    expect(occ[0].occurrence_date).toBe("2031-01-07");
    expect(occ.at(-1)!.occurrence_date <= HORIZON).toBe(true);
    expect(occ.length).toBe(26); // 07/01 a 01/07/2031 (o horizonte é inclusivo), de 7 em 7 dias
    expect(occ.every((o) => o.status === "awaiting_confirmation" && o.professional_id === A.actor.professionalId)).toBe(true);
    expect(occ.every((o) => Number(o.price_at_booking) === 50 && o.duration_minutes_at_booking === 40)).toBe(true);
    // horário local 10:00 (UTC-3) em todas as datas
    expect(occ.every((o) => toZonedParts(o.start_at).time === "10:00" && toZonedParts(o.start_at).date === o.occurrence_date)).toBe(true);
  });

  it("mensal no dia 31 usa o último dia dos meses curtos", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ frequency: "monthly", startDate: "2031-01-31", time: "09:00" }), [], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const dates = (await occurrencesOf(r.id)).map((o) => o.occurrence_date);
    expect(dates).toEqual(["2031-01-31", "2031-02-28", "2031-03-31", "2031-04-30", "2031-05-31", "2031-06-30"]);
  });

  it("semanal a cada 2 semanas: mesmo dia da semana, grava o intervalo e a reposição mantém o compasso", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ intervalWeeks: "2", time: "07:00" }), [], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const dates = (await occurrencesOf(r.id)).map((o) => o.occurrence_date);
    expect(dates.slice(0, 4)).toEqual(["2031-01-07", "2031-01-21", "2031-02-04", "2031-02-18"]);
    expect(dates.every((d) => new Date(`${d}T12:00:00Z`).getUTCDay() === 2)).toBe(true); // todas terças
    expect(dates.at(-1)! <= HORIZON).toBe(true);
    const { data } = await pick("recurrences", "frequency, interval_weeks", r.id);
    expect(data).toMatchObject({ frequency: "weekly", interval_weeks: 2 });
    // um mês depois, a reposição só acrescenta datas no mesmo compasso de 2 semanas
    await as(A, (db) => topUpRecurrences(db, A.actor, "2031-02-01"));
    const after = (await occurrencesOf(r.id)).map((o) => o.occurrence_date);
    expect(after.slice(0, dates.length)).toEqual(dates);
    for (let i = 1; i < after.length; i++) {
      expect((Date.parse(after[i]) - Date.parse(after[i - 1])) / 86_400_000).toBe(14);
    }
  });

  it("alterar de toda semana para a cada 2 semanas, a partir de uma data", async () => {
    const old = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ time: "06:00" }), [], TODAY));
    expect(old.ok).toBe(true);
    if (!old.ok) return;
    const r = await as(A, (db) => changeRecurrenceFrom(db, A.actor, old.id, mkId(), values({ time: "06:00", intervalWeeks: "2", startDate: "2031-01-21" }), [], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const dates = (await occurrencesOf(r.id)).map((o) => o.occurrence_date);
    expect(dates.slice(0, 3)).toEqual(["2031-01-21", "2031-02-04", "2031-02-18"]);
    const kept = (await occurrencesOf(old.id)).filter((o) => o.status !== "cancelled").map((o) => o.occurrence_date);
    expect(kept).toEqual(["2031-01-07", "2031-01-14"]);
  });

  it("a cada 10 dias", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ frequency: "every_days", intervalDays: "10", startDate: "2031-01-02", time: "08:00" }), [], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const dates = (await occurrencesOf(r.id)).map((o) => o.occurrence_date);
    expect(dates.slice(0, 4)).toEqual(["2031-01-02", "2031-01-12", "2031-01-22", "2031-02-01"]);
    expect(dates.at(-1)! <= HORIZON).toBe(true);
  });

  it("datas puladas não geram atendimento e ficam registradas na regra", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ time: "11:00", endDate: "2031-02-04" }), ["2031-01-14"], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await occurrencesOf(r.id)).map((o) => o.occurrence_date)).toEqual(["2031-01-07", "2031-01-21", "2031-01-28", "2031-02-04"]);
    const { data } = await pick("recurrences", "skipped_dates, end_date", r.id);
    expect(data).toMatchObject({ skipped_dates: ["2031-01-14"], end_date: "2031-02-04" });
  });

  it("reenviar a mesma tentativa não duplica a recorrência nem os atendimentos", async () => {
    const id = mkId();
    const v = values({ time: "12:00", endDate: "2031-01-28" });
    const first = await as(A, (db) => createRecurrence(db, A.actor, id, v, [], TODAY));
    const second = await as(A, (db) => createRecurrence(db, A.actor, id, v, [], TODAY));
    expect(first).toMatchObject({ ok: true, created: 4 });
    expect(second).toMatchObject({ ok: true, created: 0 });
    expect(await occurrencesOf(id)).toHaveLength(4);
    expect(await countRecurrences("id", id)).toBe(1);
  });

  it("recusa: data de início passada, serviço de outra profissional, serviço desativado, cliente arquivada, dados inválidos", async () => {
    expect(await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ startDate: "2030-12-31" }), [], TODAY))).toMatchObject({ ok: false, error: expect.stringContaining("passada") });
    expect(await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ serviceId: svcB }), [], TODAY))).toMatchObject({ ok: false, error: "Serviço não encontrado." });
    expect(await as(A, (db) => createRecurrence(db, A.actor, "nao-e-uuid", values(), [], TODAY))).toMatchObject({ ok: false });
    expect(await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ frequency: "every_days", intervalDays: "0" }), [], TODAY))).toMatchObject({ ok: false });

    const off = (await as(A, (db) => db.query("insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price, active) values ($1, $2, $3, 30, 10, false) returning id", [A.actor.salonId, A.actor.professionalId, `${MARK} Desativado`]))).rows[0].id;
    expect(await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ serviceId: off }), [], TODAY))).toMatchObject({ ok: false, error: "Este serviço está desativado." });

    const arch = (await as(A, (db) => db.query("insert into public.clients (salon_id, full_name, phone, archived_at) values ($1, $2, '5511966662222', now()) returning id", [A.actor.salonId, `${MARK} Arquivada`]))).rows[0].id;
    expect(await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ clientId: arch }), [], TODAY))).toMatchObject({ ok: false });
  });
});

describe("privacidade", () => {
  it("a colega não enxerga nem altera a recorrência, e a reposição dela não toca a da outra", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ time: "13:00", endDate: "2031-01-21" }), [], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await as(B, (db) => db.query("select id from public.recurrences where id = $1", [r.id]))).rows).toHaveLength(0);
    expect((await as(B, (db) => db.query("select id from public.appointments where recurrence_id = $1", [r.id]))).rows).toHaveLength(0);
    expect(await as(B, (db) => endRecurrence(db, B.actor, r.id, TODAY))).toMatchObject({ ok: false });
    const changed = await upd(B, "recurrences", { ended_at: new Date().toISOString() }, r.id);
    expect(changed.data ?? []).toHaveLength(0);
    expect((await as(B, (db) => topUpRecurrences(db, B.actor, TODAY))).created).toBe(0);
    expect(await occurrencesOf(r.id)).toHaveLength(3);
  });
});

describe("conferir antes de criar", () => {
  it("marca como conflito só a data que cruza outro atendimento da própria profissional", async () => {
    // atendimento avulso na terça 14/01/2031, 20:20–21:00 (horário que nenhuma outra série deste teste usa)
    const avulso = await as(A, (db) => createAppointment(db, A.actor, mkId(), { clientId, serviceId: svcA, date: "2031-01-14", time: "20:20", durationMinutes: "40", price: "50,00", notes: "" }, true));
    expect(avulso.ok).toBe(true);
    const p = await as(A, (db) => previewRecurrence(db, A.actor, values({ time: "20:00", endDate: "2031-01-28" }), { today: TODAY }));
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.occurrences.map((o) => [o.date, o.conflict])).toEqual([["2031-01-07", false], ["2031-01-14", true], ["2031-01-21", false], ["2031-01-28", false]]);
    expect(p.conflicts).toBe(1);
  });

  it("os atendimentos da colega não geram conflito (agenda privada)", async () => {
    const dela = await as(B, (db) => createAppointment(db, B.actor, mkId(), { clientId, serviceId: svcB, date: "2031-02-04", time: "21:00", durationMinutes: "40", price: "50,00", notes: "" }, true));
    expect(dela.ok).toBe(true);
    const p = await as(A, (db) => previewRecurrence(db, A.actor, values({ startDate: "2031-02-04", time: "21:00", endDate: "2031-02-04" }), { today: TODAY }));
    expect(p).toMatchObject({ ok: true, conflicts: 0 });
  });

  it("não grava nada na conferência", async () => {
    const antes = await countRecurrences("client_id", clientId);
    await as(A, (db) => previewRecurrence(db, A.actor, values({ time: "15:00" }), { today: TODAY }));
    expect(await countRecurrences("client_id", clientId)).toBe(antes);
  });
});

describe("repor (ao abrir o app)", () => {
  it("é idempotente, não recria dia cancelado nem data pulada, e avança com o tempo", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ time: "16:00", startDate: "2031-01-07" }), ["2031-01-21"], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const inicial = (await occurrencesOf(r.id)).length;

    // cancela um dia (pelo fluxo normal)
    const [primeiro] = await occurrencesOf(r.id);
    expect(await as(A, (db) => setAppointmentStatus(db, A.actor, primeiro.id, "cancelled"))).toMatchObject({ ok: true });

    // repor no mesmo dia: nada muda
    expect((await as(A, (db) => topUpRecurrences(db, A.actor, TODAY))).created).toBe(0);
    expect(await occurrencesOf(r.id)).toHaveLength(inicial);
    expect((await occurrencesOf(r.id, "cancelled")).map((o) => o.occurrence_date)).toEqual(["2031-01-07"]);
    expect((await occurrencesOf(r.id)).some((o) => o.occurrence_date === "2031-01-21")).toBe(false); // pulada

    // 3 semanas depois o horizonte avança: aparecem as novas datas, e só elas
    const later = "2031-01-22";
    const topUp = await as(A, (db) => topUpRecurrences(db, A.actor, later));
    expect(topUp.created).toBeGreaterThan(0);
    const dates = (await occurrencesOf(r.id)).map((o) => o.occurrence_date);
    expect(new Set(dates).size).toBe(dates.length); // sem duplicata
    expect(dates.at(-1)! <= horizonEnd(later)).toBe(true);
    expect(dates).not.toContain("2031-01-21");
    expect((await as(A, (db) => topUpRecurrences(db, A.actor, later))).created).toBe(0);
  });

  it("duas reposições ao mesmo tempo (dois celulares) não duplicam", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ time: "17:00", startDate: "2031-01-07" }), [], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    await Promise.all([as(A, (db) => topUpRecurrences(db, A.actor, "2031-02-15")), as(A, (db) => topUpRecurrences(db, A.actor, "2031-02-15"))]);
    const dates = (await occurrencesOf(r.id)).map((o) => o.occurrence_date);
    expect(new Set(dates).size).toBe(dates.length);
  });

  it("recorrência encerrada não é reposta", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ time: "18:00" }), [], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(await as(A, (db) => endRecurrence(db, A.actor, r.id, TODAY))).toMatchObject({ ok: true });
    const total = (await occurrencesOf(r.id)).length;
    await as(A, (db) => topUpRecurrences(db, A.actor, "2031-04-01"));
    expect(await occurrencesOf(r.id)).toHaveLength(total);
  });
});

describe("dois serviços alternados", () => {
  type Occ = { occurrence_date: string; service_id: string; duration_minutes_at_booking: number; price_at_booking: string; start_at: string; end_at: string };
  const occ = (recId: string) =>
    all<Occ>(
      "select occurrence_date, service_id, duration_minutes_at_booking, price_at_booking, start_at, end_at from public.appointments where recurrence_id = $1 order by occurrence_date",
      [recId],
    );

  it("alterna os serviços semana a semana, cada um com a duração e o preço padrão dele", async () => {
    // duração e preço digitados são ignorados: alternando, vale o padrão de cada serviço (A: 40 min / R$ 50; A2: 90 min / R$ 80)
    const r = await as(A, (db) =>
      createRecurrence(db, A.actor, mkId(), values({ altServiceId: svcA2, time: "05:00", durationMinutes: "15", price: "1,00" }), [], TODAY),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const list = await occ(r.id);
    expect(list.slice(0, 4).map((o) => [o.occurrence_date, o.service_id === svcA2 ? "A2" : "A", o.duration_minutes_at_booking, Number(o.price_at_booking)])).toEqual([
      ["2031-01-07", "A", 40, 50],
      ["2031-01-14", "A2", 90, 80],
      ["2031-01-21", "A", 40, 50],
      ["2031-01-28", "A2", 90, 80],
    ]);
    expect((Date.parse(list[1].end_at) - Date.parse(list[1].start_at)) / 60_000).toBe(90);
    const { data } = await pick("recurrences", "service_id, duration_minutes, price, alt_service_id, alt_duration_minutes, alt_price", r.id);
    expect(data).toMatchObject({ service_id: svcA, duration_minutes: 40, alt_service_id: svcA2, alt_duration_minutes: 90 });
    expect(Number(data!.price)).toBe(50);
    expect(Number(data!.alt_price)).toBe(80);

    // a reposição, um mês depois, continua a alternância no mesmo compasso
    await as(A, (db) => topUpRecurrences(db, A.actor, "2031-02-01"));
    const after = await occ(r.id);
    after.forEach((o, i) => expect(o.service_id).toBe(i % 2 === 0 ? svcA : svcA2));
  });

  it("pular uma semana não troca a ordem dos serviços", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ altServiceId: svcA2, time: "04:00", endDate: "2031-01-28" }), ["2031-01-14"], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await occ(r.id)).map((o) => [o.occurrence_date, o.service_id === svcA2 ? "A2" : "A"])).toEqual([
      ["2031-01-07", "A"],
      ["2031-01-21", "A"],
      ["2031-01-28", "A2"],
    ]);
  });

  it("a conferência marca o serviço de cada data e usa a duração dele no conflito", async () => {
    const p = await as(A, (db) => previewRecurrence(db, A.actor, values({ altServiceId: svcA2, time: "03:00", endDate: "2031-01-21" }), { today: TODAY }));
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.occurrences.map((o) => [o.date, o.alt])).toEqual([
      ["2031-01-07", false],
      ["2031-01-14", true],
      ["2031-01-21", false],
    ]);
    expect((Date.parse(p.occurrences[1].endAt) - Date.parse(p.occurrences[1].startAt)) / 60_000).toBe(90);
  });

  it("recusa: alternar com serviço da colega, desativado, igual ao principal ou fora da semanal", async () => {
    expect(await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ altServiceId: svcB, time: "02:00" }), [], TODAY))).toMatchObject({ ok: false });
    expect(await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ altServiceId: svcA, time: "02:00" }), [], TODAY))).toMatchObject({ ok: false });
    // mensal ignora a alternância (só vale na semanal)
    const m = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ frequency: "monthly", altServiceId: svcA2, time: "02:30" }), [], TODAY));
    expect(m.ok).toBe(true);
    if (m.ok) expect((await pick("recurrences", "alt_service_id", m.id)).data).toMatchObject({ alt_service_id: null });
    await as(A, (db) => db.query("update public.services set active = false where id = $1", [svcA2]));
    try {
      expect(await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ altServiceId: svcA2, time: "01:00" }), [], TODAY))).toMatchObject({
        ok: false,
        error: "O serviço alternado está desativado.",
      });
    } finally {
      await as(A, (db) => db.query("update public.services set active = true where id = $1", [svcA2]));
    }
  });

  it("alterar a partir de uma data mantém a alternância (começando pelo serviço que caberia na data)", async () => {
    const old = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ altServiceId: svcA2, time: "00:30" }), [], TODAY));
    expect(old.ok).toBe(true);
    if (!old.ok) return;
    // 14/01 seria o serviço alternado: a tela sugere começar por ele (principal e alternado trocados)
    const r = await as(A, (db) =>
      changeRecurrenceFrom(db, A.actor, old.id, mkId(), values({ serviceId: svcA2, altServiceId: svcA, time: "00:30", startDate: "2031-01-14" }), [], TODAY),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await occ(r.id)).slice(0, 3).map((o) => o.service_id)).toEqual([svcA2, svcA, svcA2]);
  });
});

describe("encerrar", () => {
  it("cancela só os futuros que aguardam confirmação; confirmados e concluídos ficam", async () => {
    const r = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ time: "19:00", endDate: "2031-02-11" }), [], TODAY));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const occ = await occurrencesOf(r.id); // 07/01, 14/01, 21/01, 28/01, 04/02, 11/02
    expect(occ).toHaveLength(6);
    await as(A, (db) => setAppointmentStatus(db, A.actor, occ[2].id, "confirmed")); // 21/01
    await as(A, (db) => setAppointmentStatus(db, A.actor, occ[3].id, "completed")); // 28/01

    const end = await as(A, (db) => endRecurrence(db, A.actor, r.id, "2031-01-15"));
    expect(end).toMatchObject({ ok: true, cancelled: 2, kept: 2 }); // de 15/01 em diante: 21/01 e 28/01 ficam; 04/02 e 11/02 são cancelados
    const status = Object.fromEntries((await occurrencesOf(r.id)).map((o) => [o.occurrence_date, o.status]));
    expect(status["2031-01-07"]).toBe("awaiting_confirmation"); // passado: intocado
    expect(status["2031-01-14"]).toBe("awaiting_confirmation"); // antes de "hoje" (15/01): intocado
    expect(status["2031-01-21"]).toBe("confirmed");
    expect(status["2031-01-28"]).toBe("completed");
    expect(status["2031-02-04"]).toBe("cancelled");
    expect(status["2031-02-11"]).toBe("cancelled");
    const { data } = await pick("recurrences", "ended_at", r.id);
    expect(data!.ended_at).not.toBeNull();
    expect(await as(A, (db) => endRecurrence(db, A.actor, r.id, "2031-01-15"))).toMatchObject({ ok: false }); // já encerrada
  });
});

describe("alterar a partir de uma data", () => {
  it("troca horário e preço dali em diante, mantém o passado e os já confirmados", async () => {
    const old = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ time: "08:00", endDate: "2031-02-18" }), [], TODAY));
    expect(old.ok).toBe(true);
    if (!old.ok) return;
    const occ = await occurrencesOf(old.id); // 07/01 14/01 21/01 28/01 04/02 11/02 18/02
    await as(A, (db) => setAppointmentStatus(db, A.actor, occ[4].id, "confirmed")); // 04/02 confirmado: deve ficar

    const newId = mkId();
    const r = await as(A, (db) => changeRecurrenceFrom(db, A.actor, old.id, newId, values({ time: "08:30", price: "70,00", startDate: "2031-01-28", endDate: "2031-02-18" }), ["2031-02-04"], "2031-01-15"));
    expect(r).toMatchObject({ ok: true, cancelled: 3, kept: 1 }); // cancela 28/01, 11/02, 18/02; mantém 04/02 confirmado

    const antigos = Object.fromEntries((await occurrencesOf(old.id)).map((o) => [o.occurrence_date, o.status]));
    expect(antigos["2031-01-07"]).toBe("awaiting_confirmation");
    expect(antigos["2031-01-14"]).toBe("awaiting_confirmation");
    expect(antigos["2031-01-21"]).toBe("awaiting_confirmation");
    expect(antigos["2031-01-28"]).toBe("cancelled");
    expect(antigos["2031-02-04"]).toBe("confirmed");
    expect(antigos["2031-02-11"]).toBe("cancelled");

    const novos = await occurrencesOf(newId);
    expect(novos.map((o) => o.occurrence_date)).toEqual(["2031-01-28", "2031-02-11", "2031-02-18"]); // 04/02 pulada
    expect(novos.every((o) => Number(o.price_at_booking) === 70 && toZonedParts(o.start_at).time === "08:30")).toBe(true);

    const { data: oldRec } = await pick("recurrences", "ended_at, end_date", old.id);
    expect(oldRec).toMatchObject({ end_date: "2031-01-27" });
    expect(oldRec!.ended_at).not.toBeNull();
    // repor depois não mistura as séries
    await as(A, (db) => topUpRecurrences(db, A.actor, "2031-01-15"));
    expect((await occurrencesOf(old.id)).filter((o) => o.occurrence_date >= "2031-01-28" && o.status !== "cancelled" && o.status !== "confirmed")).toHaveLength(0);
  });

  it("não altera recorrência de outra profissional nem já encerrada, e a regra antiga é preservada se os dados forem inválidos", async () => {
    const old = await as(A, (db) => createRecurrence(db, A.actor, mkId(), values({ time: "07:00", endDate: "2031-01-21" }), [], TODAY));
    expect(old.ok).toBe(true);
    if (!old.ok) return;
    expect(await as(B, (db) => changeRecurrenceFrom(db, B.actor, old.id, mkId(), values({ serviceId: svcB, time: "07:30" }), [], TODAY))).toMatchObject({ ok: false });
    expect(await as(A, (db) => changeRecurrenceFrom(db, A.actor, old.id, mkId(), values({ time: "xx" }), [], TODAY))).toMatchObject({ ok: false });
    expect(await as(A, (db) => changeRecurrenceFrom(db, A.actor, old.id, mkId(), values({ serviceId: svcB }), [], TODAY))).toMatchObject({ ok: false });
    expect((await occurrencesOf(old.id, "awaiting_confirmation")).length).toBe(3); // nada foi cancelado
    const { data } = await pick("recurrences", "ended_at", old.id);
    expect(data!.ended_at).toBeNull();
  });
});
