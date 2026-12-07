import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { hashPassword } from "../../src/lib/auth/password";
import { addDays, toZonedParts, zonedDateTimeToUtc } from "../../src/lib/timezone";
import { AUTH_DIR, FIXTURE_FILE, MARK, cleanup, closeDb, createSessionState, loadEnv, sql, type Fixture } from "./helpers";

/**
 * 1) Cria duas profissionais de teste no banco de TESTES do Neon (senha aleatória, nunca mostrada) e a sessão
 *    da primeira pelo Better Auth, gravada como cookies do navegador: os testes entram já logados.
 * 2) Prepara dados de exemplo (marcados com __e2e__) para as telas terem conteúdo real.
 */
async function newProfessional(salonId: string, name: string, password: string) {
  const userId = randomUUID();
  const email = `e2e-${userId.slice(0, 8)}@teste.invalid`;
  await sql('insert into public."user" (id, name, email, "emailVerified") values ($1, $2, $3, true)', [userId, name, email]);
  await sql(`insert into public."account" ("accountId", "providerId", "userId", "password", "updatedAt") values ($1::text, 'credential', $1::uuid, $2, now())`, [
    userId,
    await hashPassword(password),
  ]);
  await sql("insert into public.salon_members (salon_id, user_id) values ($1, $2)", [salonId, userId]);
  const [pro] = await sql<{ id: string }>("insert into public.professionals (salon_id, user_id, display_name) values ($1, $2, $3) returning id", [salonId, userId, name]);
  return { userId, email, professionalId: pro.id, name };
}

export default async function globalSetup() {
  loadEnv();
  mkdirSync(AUTH_DIR, { recursive: true });
  await cleanup(); // sobras de uma execução interrompida

  const [salon] = await sql<{ id: string }>("select id from public.salons order by created_at limit 1");
  const salonId = salon?.id ?? (await sql<{ id: string }>("insert into public.salons (name) values ('Salão de Testes') returning id"))[0].id;

  const password = randomBytes(18).toString("base64url");
  const proA = await newProfessional(salonId, "Profissional E2E A", password);
  const proB = await newProfessional(salonId, "Profissional E2E B", randomBytes(18).toString("base64url"));

  // ---- sessão (mesmos cookies que o app grava ao fazer login)
  writeFileSync(`${AUTH_DIR}/pro-a.json`, JSON.stringify(await createSessionState(proA.email, password)));

  // ---- dados de exemplo
  const today = toZonedParts(new Date()).date;
  const tomorrow = addDays(today, 1);

  const [client] = await sql<{ id: string }>("insert into public.clients (salon_id, full_name, phone) values ($1, $2, '5511999990001') returning id", [salonId, `${MARK} Maria Fixa`]);
  const mkService = async (professionalId: string, name: string, minutes: number, price: number) =>
    (
      await sql<{ id: string }>(
        "insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price) values ($1, $2, $3, $4, $5) returning id",
        [salonId, professionalId, `${MARK} ${name}`, minutes, price],
      )
    )[0].id;
  const svcA = await mkService(proA.professionalId, "Esmaltação", 40, 50);
  const svcB = await mkService(proB.professionalId, "Alongamento", 120, 180);

  const mkAppt = async (pro: typeof proA, svc: string, date: string, time: string, mins: number, status: string) => {
    const start = zonedDateTimeToUtc(date, time);
    const [row] = await sql<{ id: string }>(
      `insert into public.appointments (salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking, status, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, 50, $8, $9) returning id`,
      [salonId, pro.professionalId, client.id, svc, start.toISOString(), new Date(start.getTime() + mins * 60_000).toISOString(), mins, status, pro.userId],
    );
    return row.id;
  };

  const fixture: Fixture = {
    salonId,
    proA: { id: proA.professionalId, name: proA.name, email: proA.email, password },
    proB: { id: proB.professionalId, name: proB.name },
    clientName: `${MARK} Maria Fixa`,
    clientId: client.id,
    today,
    tomorrow,
    appointments: {
      confirmedA: await mkAppt(proA, svcA, tomorrow, "09:00", 40, "confirmed"),
      awaitingA: await mkAppt(proA, svcA, tomorrow, "14:00", 40, "awaiting_confirmation"),
      awaitingB: await mkAppt(proB, svcB, tomorrow, "09:00", 120, "awaiting_confirmation"),
      todayA: await mkAppt(proA, svcA, today, "23:00", 40, "awaiting_confirmation"),
    },
  };
  writeFileSync(FIXTURE_FILE, JSON.stringify(fixture));
  await closeDb();
}
