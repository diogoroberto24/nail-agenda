import { expect, test } from "@playwright/test";
import { expectLayoutOk } from "./measure";
import { MARK, readFixture, sql } from "./helpers";

/** Telas da recorrência nas larguras 320, 360, 390, 430, tablet e desktop. Exige a migração 20261012000001. */
test("Recorrência: ficha, formulário, conferência das datas e página da recorrência", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  const fx = readFixture();
  // as execuções anteriores (outras larguras) deixaram recorrências e os atendimentos que o app repôs: começa limpo
  const oldIds = (
    await sql<{ id: string }>(
      "select id from public.recurrences where client_id = $1",
      [fx.clientId],
    )
  ).map((r) => r.id);
  await sql(
    "delete from public.appointments where recurrence_id = any($1::uuid[])",
    [oldIds],
  );
  await sql("delete from public.recurrences where id = any($1::uuid[])", [
    oldIds,
  ]);
  const [svc] = await sql<{ id: string }>(
    "select id from public.services where professional_id = $1 and name like $2 limit 1",
    [fx.proA.id, `${MARK}%`],
  );
  const [owner] = await sql<{ user_id: string }>(
    "select user_id from public.professionals where id = $1",
    [fx.proA.id],
  );
  const [rec] = await sql<{ id: string }>(
    `insert into public.recurrences (salon_id, professional_id, client_id, service_id, frequency, start_date, start_time, duration_minutes, price, created_by)
     values ($1, $2, $3, $4, 'monthly', $5, '06:15', 40, 50, $6) returning id`,
    [fx.salonId, fx.proA.id, fx.clientId, svc.id, fx.tomorrow, owner.user_id],
  );
  expect(rec.id).toBeTruthy();

  // ficha com a seção Recorrência
  await page.goto(`/clientes/${fx.clientId}`);
  await expect(
    page.getByRole("heading", { name: "Recorrência" }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: /às 06:15/ })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expectLayoutOk(page);

  // página da recorrência
  await page.goto(`/recorrencias/${rec.id}`);
  await expect(
    page.getByRole("heading", { level: 1, name: "Recorrência" }),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expectLayoutOk(page);

  // formulário vazio e com erros
  await page.goto(`/clientes/${fx.clientId}/recorrencia/nova`);
  await expect(
    page.getByRole("heading", { level: 1, name: "Nova recorrência" }),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expectLayoutOk(page);
  await page.getByRole("button", { name: "Ver as datas" }).click();
  await expect(page.getByText("Escolha o serviço.")).toBeVisible();
  await expectLayoutOk(page);

  // "a cada X dias" aberto + conferência das datas
  await page.getByRole("radio", { name: "A cada X dias" }).click();
  await page
    .getByRole("radio", { name: new RegExp(`${MARK} Esmaltação`) })
    .click();
  await page
    .getByLabel("Primeiro atendimento")
    .filter({ visible: true })
    .fill(fx.tomorrow);
  await page.getByLabel("Horário").filter({ visible: true }).fill("05:10");
  await page
    .getByLabel("De quantos em quantos dias")
    .filter({ visible: true })
    .fill("10");
  await expectLayoutOk(page);
  await page.getByRole("button", { name: "Ver as datas" }).click();
  await expect(
    page.getByRole("heading", { name: "Datas dos próximos 6 meses" }),
  ).toBeVisible();
  await expectLayoutOk(page); // lista longa de datas: sem rolagem lateral, alvos de 44 px e botões acima da barra

  expect(errors, `erros no console: ${errors.join(" | ")}`).toEqual([]);
});
