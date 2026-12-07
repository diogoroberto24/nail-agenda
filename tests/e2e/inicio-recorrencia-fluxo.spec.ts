import { expect, test } from "@playwright/test";
import { MARK, readFixture, sql } from "./helpers";
import {
  addDays,
  startOfWeek,
  zonedDateTimeToUtc,
} from "../../src/lib/timezone";

/**
 * Início: os atendimentos de uma recorrência só aparecem se forem da semana atual (segunda a domingo).
 * Os 6 meses reservados à frente não enchem "Próximos atendimentos". Exige a migração 20261012000001.
 */
test("Início mostra da recorrência só a semana atual; atendimentos avulsos continuam como antes", async ({
  page,
}) => {
  const fx = readFixture();
  const [owner] = await sql<{ user_id: string }>(
    "select user_id from public.professionals where id = $1",
    [fx.proA.id],
  );
  const userId = owner.user_id;
  const [service] = await sql<{ id: string }>(
    "select id from public.services where professional_id = $1 and name like $2 limit 1",
    [fx.proA.id, `${MARK}%`],
  );
  const svc = service.id;

  // recorrência semanal criada direto no banco; as ocorrências: hoje (23:20), na semana que vem e na seguinte
  const [created] = await sql<{ id: string }>(
    `insert into public.recurrences (salon_id, professional_id, client_id, service_id, frequency, start_date, start_time, duration_minutes, price, created_by)
     values ($1, $2, $3, $4, 'weekly', $5, '23:20', 30, 50, $6) returning id`,
    [fx.salonId, fx.proA.id, fx.clientId, svc, fx.today, userId],
  );
  const rec = created.id;

  const nextMonday = addDays(startOfWeek(fx.today, 1), 7);
  const occurrences = [
    fx.today,
    nextMonday,
    addDays(nextMonday, 7),
    addDays(nextMonday, 14),
  ];
  for (const date of occurrences) {
    const start = zonedDateTimeToUtc(date, "23:20");
    await sql(
      `insert into public.appointments (salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking, created_by, recurrence_id, occurrence_date)
       values ($1, $2, $3, $4, $5, $6, 30, 50, $7, $8, $9)`,
      [
        fx.salonId,
        fx.proA.id,
        fx.clientId,
        svc,
        start.toISOString(),
        new Date(start.getTime() + 30 * 60_000).toISOString(),
        userId,
        rec,
        date,
      ],
    );
  }

  try {
    await page.goto("/");
    const lista = page
      .getByRole("heading", { name: "Próximos atendimentos" })
      .locator("xpath=ancestor::section[1]");
    await expect(lista).toBeVisible();

    // a recorrência de HOJE aparece, com a etiqueta
    const deHoje = lista
      .locator("li")
      .filter({ hasText: "23:20" })
      .filter({ hasText: "Recorrente" });
    await expect(deHoje).toHaveCount(1);

    // as das semanas seguintes NÃO aparecem
    await expect(
      lista.locator("li").filter({ hasText: "Recorrente" }),
    ).toHaveCount(1);

    // atendimento avulso (o da fixture, hoje às 23:00) continua aparecendo e não tem a etiqueta
    const avulso = lista.locator("li").filter({ hasText: "23:00" });
    await expect(avulso.first()).toBeVisible();
    await expect(avulso.first().getByText("Recorrente")).toHaveCount(0);

    // e a agenda do dia da semana que vem continua mostrando a recorrência normalmente
    await page.goto(`/agenda?data=${nextMonday}`);
    // só o que está visível (o Next mantém uma cópia escondida de telas já visitadas)
    await expect(
      page
        .locator("li")
        .filter({ visible: true })
        .filter({ hasText: "23:20" })
        .filter({ hasText: "Recorrente" }),
    ).toBeVisible();
  } finally {
    // não deixa recorrência para os outros testes (a abertura do app também repõe atendimentos da série)
    await sql("delete from public.appointments where recurrence_id = $1", [
      rec,
    ]);
    await sql("delete from public.recurrences where id = $1", [rec]);
  }
});
