import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { checkConflicts, createAppointment, setAppointmentStatus, updateAppointment } from "@/lib/appointments/service";
import { getAppointment, listAppointmentsInRange } from "@/lib/queries/appointments";
import { toZonedParts, zonedDateTimeToUtc, zonedDayRange } from "@/lib/timezone";
import { as, cleanup, newProfessional, one, testSalon, type Session } from "./neon-helpers";

/**
 * Regras de agendamento contra o banco de TESTES do Neon, com duas profissionais temporárias.
 * Usa datas em 2031. Tudo que cria é apagado no final.
 */
const MARK = "__teste_agenda__";
const DAY = "2031-03-10";

let A: Session;
let B: Session;
let clientId: string;
let archivedClientId: string;
let svcA: string;
let svcAInactive: string;
let svcB: string;

const values = (over: Record<string, string> = {}) => ({
  clientId,
  serviceId: svcA,
  date: DAY,
  time: "10:00",
  durationMinutes: "40",
  price: "50,00",
  notes: "",
  ...over,
});

async function create(s: Session, over: Record<string, string> = {}, confirm = false, id = randomUUID()) {
  const result = await as(s, (db) => createAppointment(db, s.actor, id, values(over), confirm));
  return { result, id };
}

/** Cria um atendimento de preparação e falha o teste se ele não foi gravado. */
async function setup(s: Session, over: Record<string, string> = {}, id = randomUUID()) {
  const r = await create(s, over, true, id);
  expect(r.result.ok, `preparação falhou: ${JSON.stringify(r.result)}`).toBe(true);
  return r.id;
}

async function countById(id: string) {
  return (await one<{ n: number }>("select count(*)::int as n from public.appointments where id = $1", [id]))!.n;
}

/** Uma linha (como dono do banco), no formato { data } dos testes antigos. */
async function pick(table: string, cols: string, id: string) {
  return { data: await one<Record<string, any>>(`select ${cols} from public.${table} where id = $1`, [id]) }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** Atualiza como a profissional (a RLS vale); devolve { data } com as linhas alteradas. */
async function upd(s: Session, table: string, patch: Record<string, unknown>, id: string) {
  const keys = Object.keys(patch);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  const { rows } = await as(s, (db) => db.query(`update public.${table} set ${sets} where id = $1 returning id`, [id, ...keys.map((k) => patch[k])]));
  return { data: rows };
}

/** Ids dos atendimentos do dia (mesma consulta da agenda), vistos pela profissional. */
async function dayIds(s: Session, date: string) {
  const { start, end } = zonedDayRange(date);
  return (await as(s, (db) => listAppointmentsInRange(db, start, end))).map((r) => r.id);
}

beforeAll(async () => {
  const salonId = await testSalon();
  A = await newProfessional(salonId, "Ana", MARK);
  B = await newProfessional(salonId, "Bia", MARK);

  clientId = (await as(A, (db) => db.query("insert into public.clients (salon_id, full_name, phone) values ($1, $2, '5511999991111') returning id", [salonId, `${MARK} Cliente`]))).rows[0].id;
  archivedClientId = (
    await as(A, (db) =>
      db.query("insert into public.clients (salon_id, full_name, phone, archived_at) values ($1, $2, '5511999992222', now()) returning id", [salonId, `${MARK} Arquivada`]),
    )
  ).rows[0].id;

  const mkSvc = async (s: Session, name: string, minutes: number, price: number, active = true) =>
    (
      await as(s, (db) =>
        db.query(
          "insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price, active) values ($1, $2, $3, $4, $5, $6) returning id",
          [s.actor.salonId, s.actor.professionalId, `${MARK} ${name}`, minutes, price, active],
        ),
      )
    ).rows[0].id as string;
  svcA = await mkSvc(A, "Esmaltação", 40, 50);
  svcAInactive = await mkSvc(A, "Desativado", 30, 20, false);
  svcB = await mkSvc(B, "Alongamento", 120, 180);
});

afterAll(async () => {
  await cleanup([A, B], MARK);
});

describe("criar atendimento", () => {
  it("grava horário em UTC, copia duração e preço, status inicial e dono", async () => {
    const { result, id } = await create(A, { time: "09:00" });
    expect(result.ok).toBe(true);
    const { data } = await pick("appointments", "*", id);
    expect(data!.start_at).toBe("2031-03-10T12:00:00.000Z");
    expect(data!.end_at).toBe("2031-03-10T12:40:00.000Z");
    expect(data!.duration_minutes_at_booking).toBe(40);
    expect(Number(data!.price_at_booking)).toBe(50);
    expect(data!.status).toBe("awaiting_confirmation");
    expect(data!.professional_id).toBe(A.actor.professionalId);
    expect(data!.created_by).toBe(A.userId);
  });

  it("duração e preço editados valem só para este atendimento (o serviço não muda)", async () => {
    const { result, id } = await create(A, { time: "07:00", durationMinutes: "75", price: "65,50" });
    expect(result.ok).toBe(true);
    const { data } = await pick("appointments", "duration_minutes_at_booking, price_at_booking, start_at, end_at", id);
    expect(data!.duration_minutes_at_booking).toBe(75);
    expect(Number(data!.price_at_booking)).toBe(65.5);
    expect(new Date(data!.end_at).getTime() - new Date(data!.start_at).getTime()).toBe(75 * 60_000);
    const svc = await pick("services", "default_duration_minutes, default_price", svcA);
    expect(svc.data!.default_duration_minutes).toBe(40);
    expect(Number(svc.data!.default_price)).toBe(50);
  });

  it("sobreposição da mesma profissional: AVISA com nome e horário, não grava; confirmando, grava", async () => {
    const { result: first } = await create(A, { time: "14:00" });
    expect(first.ok).toBe(true);

    const attempt = await create(A, { time: "14:20" });
    expect(attempt.result.ok).toBe(false);
    if (!attempt.result.ok && attempt.result.code === "conflict") {
      expect(attempt.result.conflicts[0]).toMatchObject({ clientName: `${MARK} Cliente`, start: "14:00", end: "14:40" });
    } else {
      throw new Error("esperava conflito");
    }
    expect(await countById(attempt.id)).toBe(0);

    const confirmed = await create(A, { time: "14:20" }, true);
    expect(confirmed.result.ok).toBe(true);
    expect(await countById(confirmed.id)).toBe(1);
  });

  it("atendimentos consecutivos (fim = início) não geram aviso", async () => {
    await create(A, { time: "16:00" }); // 16:00–16:40
    const next = await create(A, { time: "16:40" });
    expect(next.result.ok).toBe(true);
    const before = await create(A, { time: "15:20" }); // 15:20–16:00
    expect(before.result.ok).toBe(true);
  });

  it("profissionais diferentes no mesmo horário: sem aviso e sem bloqueio", async () => {
    await create(A, { time: "11:00" });
    const other = await create(B, { time: "11:00", serviceId: svcB, durationMinutes: "120", price: "180" });
    expect(other.result.ok).toBe(true);
  });

  it("reenvio da mesma tentativa não duplica (toque repetido / conexão instável)", async () => {
    const id = randomUUID();
    const one = await create(A, { time: "12:30" }, false, id);
    const two = await create(A, { time: "12:30" }, true, id);
    expect(one.result.ok).toBe(true);
    expect(two.result.ok).toBe(true);
    expect(await countById(id)).toBe(1);
  });

  it("outra profissional não consegue 'reaproveitar' o id de um atendimento alheio", async () => {
    const id = randomUUID();
    await setup(A, { time: "12:00" }, id);
    const hijack = await as(B, (db) => createAppointment(db, B.actor, id, values({ serviceId: svcB, time: "12:00", durationMinutes: "120", price: "180" }), true));
    expect(hijack.ok).toBe(false);
  });

  it("recusa serviço de outra profissional, serviço desativado e cliente arquivada", async () => {
    const wrongService = await create(A, { serviceId: svcB, time: "08:00" });
    expect(wrongService.result).toMatchObject({ ok: false, error: "Serviço não encontrado." });
    const inactive = await create(A, { serviceId: svcAInactive, time: "08:00" });
    expect(inactive.result).toMatchObject({ ok: false, error: "Este serviço está desativado." });
    const archived = await create(A, { clientId: archivedClientId, time: "08:00" });
    expect(archived.result).toMatchObject({ ok: false });
    expect(await countById(wrongService.id)).toBe(0);
  });

  it("recusa dados inválidos no servidor", async () => {
    const r = await create(A, { time: "25:00" });
    expect(r.result).toMatchObject({ ok: false, code: "error" });
    const r2 = await create(A, { durationMinutes: "0" });
    expect(r2.result).toMatchObject({ ok: false, code: "error" });
  });

  it("cancelado e 'não compareceu' liberam o horário", async () => {
    const first = await create(A, { time: "18:00" });
    expect(first.result.ok).toBe(true);
    await upd(A, "appointments", { status: "cancelled" }, first.id);
    const afterCancel = await create(A, { time: "18:10" });
    expect(afterCancel.result.ok).toBe(true);
    await upd(A, "appointments", { status: "no_show" }, afterCancel.id);
    const afterNoShow = await create(A, { time: "18:20" });
    expect(afterNoShow.result.ok).toBe(true);
  });

  it("checkConflicts reproduz o aviso em tempo real", async () => {
    await create(A, { time: "19:00" });
    const found = await as(A, (db) => checkConflicts(db, A.actor, { date: DAY, time: "19:10", durationMinutes: "30" }));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ start: "19:00", end: "19:40" });
    expect(await as(A, (db) => checkConflicts(db, A.actor, { date: DAY, time: "19:40", durationMinutes: "30" }))).toHaveLength(0);
    expect(await as(A, (db) => checkConflicts(db, A.actor, { date: "lixo", time: "x", durationMinutes: "y" }))).toEqual([]);
  });
});

describe("editar e remarcar", () => {
  it("editar sem mudar o horário não conflita consigo mesmo", async () => {
    const id = await setup(A, { time: "20:00" });
    const r = await as(A, (db) => updateAppointment(db, A.actor, id, values({ time: "20:00", notes: "trocou observação" }), false));
    expect(r.ok).toBe(true);
    const { data } = await pick("appointments", "notes", id);
    expect(data!.notes).toBe("trocou observação");
  });

  it("remarcar muda data/horário; mover sobre outro atendimento avisa", async () => {
    const a1 = await setup(A, { time: "21:00" });
    const a2 = await setup(A, { time: "22:00" });
    await setup(A, { time: "23:00" });

    const moved = await as(A, (db) => updateAppointment(db, A.actor, a1, values({ date: "2031-03-11", time: "09:30" }), false));
    expect(moved).toMatchObject({ ok: true, date: "2031-03-11" });
    const { data } = await pick("appointments", "start_at", a1);
    expect(toZonedParts(data!.start_at)).toEqual({ date: "2031-03-11", time: "09:30" });

    const conflict = await as(A, (db) => updateAppointment(db, A.actor, a2, values({ time: "22:50" }), false));
    expect(conflict.ok).toBe(false);
    expect(conflict).toMatchObject({ code: "conflict" });
    const confirmed = await as(A, (db) => updateAppointment(db, A.actor, a2, values({ time: "22:50" }), true));
    expect(confirmed.ok).toBe(true);
  });

  it("remarcar um atendimento CONFIRMADO o devolve para aguardando confirmação", async () => {
    const dateChange = await setup(A, { date: "2031-06-01", time: "08:00" });
    await upd(A, "appointments", { status: "confirmed" }, dateChange);
    const r1 = await as(A, (db) => updateAppointment(db, A.actor, dateChange, values({ date: "2031-06-02", time: "08:00" }), true));
    expect(r1).toMatchObject({ ok: true, statusReset: true });
    expect((await pick("appointments", "status", dateChange)).data!.status).toBe("awaiting_confirmation");

    const timeChange = await setup(A, { date: "2031-06-03", time: "08:00" });
    await upd(A, "appointments", { status: "confirmed" }, timeChange);
    const r2 = await as(A, (db) => updateAppointment(db, A.actor, timeChange, values({ date: "2031-06-03", time: "09:00" }), true));
    expect(r2).toMatchObject({ ok: true, statusReset: true });
    expect((await pick("appointments", "status", timeChange)).data!.status).toBe("awaiting_confirmation");
  });

  it("alterar só observação, preço ou duração de um confirmado NÃO muda o status", async () => {
    const id = await setup(A, { date: "2031-06-04", time: "08:00" });
    await upd(A, "appointments", { status: "confirmed" }, id);
    const r = await as(A, (db) => updateAppointment(db, A.actor, id, values({ date: "2031-06-04", time: "08:00", notes: "só obs", price: "70", durationMinutes: "50" }), true));
    expect(r.ok).toBe(true);
    expect(r).not.toHaveProperty("statusReset");
    const { data } = await pick("appointments", "status, notes, duration_minutes_at_booking", id);
    expect(data).toMatchObject({ status: "confirmed", notes: "só obs", duration_minutes_at_booking: 50 });
  });

  it("remarcar um atendimento que já aguarda confirmação continua aguardando (sem aviso de reset)", async () => {
    const id = await setup(A, { date: "2031-06-05", time: "08:00" });
    const r = await as(A, (db) => updateAppointment(db, A.actor, id, values({ date: "2031-06-05", time: "09:00" }), true));
    expect(r.ok).toBe(true);
    expect(r).not.toHaveProperty("statusReset");
    expect((await pick("appointments", "status", id)).data!.status).toBe("awaiting_confirmation");
  });

  it("a colega não consegue editar o atendimento (nem existe para ela como editável)", async () => {
    const id = await setup(A, { time: "06:00" });
    const r = await as(B, (db) => updateAppointment(db, B.actor, id, values({ serviceId: svcB, time: "06:30" }), true));
    expect(r).toMatchObject({ ok: false, error: "Atendimento não encontrado." });
    const { data } = await pick("appointments", "start_at", id);
    expect(toZonedParts(data!.start_at).time).toBe("06:00");
  });

  it("atendimento concluído, cancelado ou com falta não pode mais ser editado", async () => {
    for (const status of ["completed", "cancelled", "no_show"]) {
      const id = await setup(A, { time: "05:00" });
      await upd(A, "appointments", { status }, id);
      const r = await as(A, (db) => updateAppointment(db, A.actor, id, values({ time: "05:30" }), true));
      expect(r).toMatchObject({ ok: false, error: "Este atendimento não pode mais ser editado." });
    }
  });

  it("serviço desativado depois continua válido no atendimento já existente, mas não em novo serviço", async () => {
    const svc = (
      await as(A, (db) =>
        db.query(
          "insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price) values ($1, $2, $3, 30, 10) returning id",
          [A.actor.salonId, A.actor.professionalId, `${MARK} Temporário`],
        ),
      )
    ).rows[0].id as string;
    const { id } = await create(A, { serviceId: svc, time: "04:00", durationMinutes: "30", price: "10" });
    await upd(A, "services", { active: false }, svc);
    const keep = await as(A, (db) => updateAppointment(db, A.actor, id, values({ serviceId: svc, time: "04:10", durationMinutes: "30", price: "10" }), true));
    expect(keep.ok).toBe(true);
    const other = (await create(A, { time: "03:00" })).id;
    const change = await as(A, (db) => updateAppointment(db, A.actor, other, values({ serviceId: svc, time: "03:00" }), true));
    expect(change).toMatchObject({ ok: false, error: "Este serviço está desativado." });
  });
});

describe("agenda do dia no fuso do salão", () => {
  it("23:30 pertence ao dia; 00:00 do dia seguinte não; cancelado fica fora da lista", async () => {
    const late = await create(A, { date: "2031-04-01", time: "23:30", durationMinutes: "30" });
    const midnight = await create(A, { date: "2031-04-02", time: "00:00", durationMinutes: "30" });
    const cancelled = await create(A, { date: "2031-04-01", time: "08:00" });
    await upd(A, "appointments", { status: "cancelled" }, cancelled.id);

    const ids = await dayIds(A, "2031-04-01");
    expect(ids).toContain(late.id);
    expect(ids).not.toContain(midnight.id);
    expect(ids).not.toContain(cancelled.id);
    expect(zonedDateTimeToUtc("2031-04-01", "23:30").toISOString()).toBe("2031-04-02T02:30:00.000Z");
  });

  it("a agenda é privada: a colega NÃO enxerga o atendimento (nem o altera); a dona enxerga", async () => {
    const id = await setup(A, { time: "02:00" });
    expect(await as(B, (db) => getAppointment(db, id))).toBeNull();
    const mine = await as(A, (db) => getAppointment(db, id));
    expect(mine?.professionals?.display_name).toBeTruthy();
    expect(mine?.clients?.full_name).toBe(`${MARK} Cliente`);
    expect(mine?.services?.name).toBe(`${MARK} Esmaltação`);
    const edit = await upd(B, "appointments", { notes: "x" }, id);
    expect(edit.data ?? []).toHaveLength(0);
  });
});

describe("operações simultâneas dos dois celulares", () => {
  it("as duas marcam ao mesmo tempo no mesmo horário: ambas conseguem", async () => {
    const [a, b] = await Promise.all([
      create(A, { date: "2031-05-05", time: "10:00" }),
      create(B, { date: "2031-05-05", time: "10:00", serviceId: svcB, durationMinutes: "120", price: "180" }),
    ]);
    expect(a.result.ok).toBe(true);
    expect(b.result.ok).toBe(true);
  });

  it("dois envios simultâneos da mesma tentativa resultam em um único atendimento", async () => {
    const id = randomUUID();
    const [x, y] = await Promise.all([
      create(A, { date: "2031-05-06", time: "10:00" }, true, id),
      create(A, { date: "2031-05-06", time: "10:00" }, true, id),
    ]);
    expect(x.result.ok).toBe(true);
    expect(y.result.ok).toBe(true);
    expect(await countById(id)).toBe(1);
  });
});

describe("status do atendimento", () => {
  const statusOf = async (id: string) => (await pick("appointments", "status, cancellation_reason", id)).data!;

  it("fluxo: aguardando → confirmado → concluído, tudo manual", async () => {
    const id = await setup(A, { date: "2031-07-01", time: "08:00" });
    expect((await statusOf(id)).status).toBe("awaiting_confirmation");
    expect(await as(A, (db) => setAppointmentStatus(db, A.actor, id, "confirmed", "awaiting_confirmation"))).toEqual({ ok: true, status: "confirmed" });
    expect(await as(A, (db) => setAppointmentStatus(db, A.actor, id, "completed", "confirmed"))).toEqual({ ok: true, status: "completed" });
    expect((await statusOf(id)).status).toBe("completed");
  });

  it("o horário passar não muda o status sozinho (atendimento no passado continua aguardando)", async () => {
    const id = await setup(A, { date: "2020-01-15", time: "10:00" });
    expect((await statusOf(id)).status).toBe("awaiting_confirmation");
  });

  it("concluído só pode ser reaberto (confirmado); outras mudanças e status inválidos são recusados", async () => {
    const id = await setup(A, { date: "2031-07-02", time: "08:00" });
    await as(A, (db) => setAppointmentStatus(db, A.actor, id, "completed"));
    for (const next of ["cancelled", "no_show", "awaiting_confirmation", "completed"] as const) {
      const r = await as(A, (db) => setAppointmentStatus(db, A.actor, id, next));
      expect(r).toMatchObject({ ok: false, error: "Esta mudança de status não é permitida." });
    }
    expect((await statusOf(id)).status).toBe("completed");

    const other = await setup(A, { date: "2031-07-03", time: "08:00" });
    expect(await as(A, (db) => setAppointmentStatus(db, A.actor, other, "awaiting_confirmation"))).toMatchObject({ ok: false });
    expect(await as(A, (db) => setAppointmentStatus(db, A.actor, other, "qualquer" as never))).toMatchObject({ ok: false });
  });

  it("reabrir um concluído por engano: volta para confirmado, fica editável e pode ser concluído de novo", async () => {
    const id = await setup(A, { date: "2031-07-10", time: "08:00" });
    await as(A, (db) => setAppointmentStatus(db, A.actor, id, "completed", "awaiting_confirmation"));
    // concluído não é editável
    expect(await as(A, (db) => updateAppointment(db, A.actor, id, values({ date: "2031-07-10", time: "09:00" }), true))).toMatchObject({ ok: false });

    expect(await as(A, (db) => setAppointmentStatus(db, A.actor, id, "confirmed", "completed"))).toEqual({ ok: true, status: "confirmed" });
    expect((await statusOf(id)).status).toBe("confirmed");
    // reaberto volta a ser editável
    expect(await as(A, (db) => updateAppointment(db, A.actor, id, values({ date: "2031-07-10", time: "08:00", notes: "reaberto" }), true))).toMatchObject({ ok: true });
    expect(await as(A, (db) => setAppointmentStatus(db, A.actor, id, "completed", "confirmed"))).toEqual({ ok: true, status: "completed" });
  });

  it("reabrir um não compareceu por engano também volta para confirmado; cancelado não reabre", async () => {
    const noShow = await setup(A, { date: "2031-07-11", time: "08:00" });
    await as(A, (db) => setAppointmentStatus(db, A.actor, noShow, "no_show"));
    expect(await as(A, (db) => setAppointmentStatus(db, A.actor, noShow, "confirmed"))).toEqual({ ok: true, status: "confirmed" });

    const cancelled = await setup(A, { date: "2031-07-12", time: "08:00" });
    await as(A, (db) => setAppointmentStatus(db, A.actor, cancelled, "cancelled"));
    expect(await as(A, (db) => setAppointmentStatus(db, A.actor, cancelled, "confirmed"))).toMatchObject({ ok: false, error: "Esta mudança de status não é permitida." });
    expect((await statusOf(cancelled)).status).toBe("cancelled");
  });

  it("a colega não reabre atendimento alheio", async () => {
    const id = await setup(A, { date: "2031-07-13", time: "08:00" });
    await as(A, (db) => setAppointmentStatus(db, A.actor, id, "completed"));
    expect(await as(B, (db) => setAppointmentStatus(db, B.actor, id, "confirmed"))).toMatchObject({ ok: false, error: "Atendimento não encontrado." });
    expect((await statusOf(id)).status).toBe("completed");
  });

  it("cancelar não exige motivo, libera o horário e tira o atendimento da agenda", async () => {
    const id = await setup(A, { date: "2031-07-04", time: "09:00" });
    expect(await as(A, (db) => setAppointmentStatus(db, A.actor, id, "cancelled"))).toEqual({ ok: true, status: "cancelled" });
    expect((await statusOf(id)).cancellation_reason).toBeNull();

    expect(await as(A, (db) => checkConflicts(db, A.actor, { date: "2031-07-04", time: "09:00", durationMinutes: "40" }))).toHaveLength(0);
    const again = await create(A, { date: "2031-07-04", time: "09:00" });
    expect(again.result.ok).toBe(true);

    expect(await dayIds(A, "2031-07-04")).not.toContain(id);
    // o histórico guarda: continua no banco
    expect(await countById(id)).toBe(1);
  });

  it("'não compareceu' também libera o horário", async () => {
    const id = await setup(A, { date: "2031-07-05", time: "09:00" });
    await as(A, (db) => setAppointmentStatus(db, A.actor, id, "no_show"));
    expect(await as(A, (db) => checkConflicts(db, A.actor, { date: "2031-07-05", time: "09:00", durationMinutes: "40" }))).toHaveLength(0);
  });

  it("a colega não muda o status de atendimento alheio", async () => {
    const id = await setup(A, { date: "2031-07-06", time: "09:00" });
    const r = await as(B, (db) => setAppointmentStatus(db, B.actor, id, "confirmed"));
    expect(r).toMatchObject({ ok: false, error: "Atendimento não encontrado." });
    expect((await statusOf(id)).status).toBe("awaiting_confirmation");
  });

  it("dois celulares: se o status já mudou, a segunda alteração não é aplicada às cegas", async () => {
    const id = await setup(A, { date: "2031-07-07", time: "09:00" });
    await as(A, (db) => setAppointmentStatus(db, A.actor, id, "confirmed", "awaiting_confirmation"));
    // o outro aparelho ainda acha que está "aguardando" e tenta cancelar
    const stale = await as(A, (db) => setAppointmentStatus(db, A.actor, id, "cancelled", "awaiting_confirmation"));
    expect(stale).toMatchObject({ ok: false });
    if (!stale.ok) expect(stale.error).toContain("outro aparelho");
    expect((await statusOf(id)).status).toBe("confirmed");
  });

  it("cliques simultâneos: só uma mudança vence e o resultado fica coerente", async () => {
    const id = await setup(A, { date: "2031-07-08", time: "09:00" });
    const [x, y] = await Promise.all([
      as(A, (db) => setAppointmentStatus(db, A.actor, id, "completed", "awaiting_confirmation")),
      as(A, (db) => setAppointmentStatus(db, A.actor, id, "cancelled", "awaiting_confirmation")),
    ]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    const finalStatus = (await statusOf(id)).status;
    expect(["completed", "cancelled"]).toContain(finalStatus);
    expect(finalStatus).toBe(x.ok ? "completed" : "cancelled");
  });

  it("depois de confirmado, remarcar volta para aguardando; depois de concluído, não edita mais", async () => {
    const id = await setup(A, { date: "2031-07-09", time: "09:00" });
    await as(A, (db) => setAppointmentStatus(db, A.actor, id, "confirmed"));
    const moved = await as(A, (db) => updateAppointment(db, A.actor, id, values({ date: "2031-07-09", time: "10:00" }), true));
    expect(moved).toMatchObject({ ok: true, statusReset: true });
    expect((await statusOf(id)).status).toBe("awaiting_confirmation");
    await as(A, (db) => setAppointmentStatus(db, A.actor, id, "completed"));
    expect(await as(A, (db) => updateAppointment(db, A.actor, id, values({ date: "2031-07-09", time: "11:00" }), true))).toMatchObject({ ok: false });
  });
});
