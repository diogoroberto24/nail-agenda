import { expect, test } from "@playwright/test";
import { expectLayoutOk } from "./measure";
import { MARK, readFixture, sql } from "./helpers";

/** "Aniversariantes de hoje" no Início e o campo de aniversário nas larguras 320, 360, 390, 430, tablet e desktop. */
test("Aniversariantes de hoje e campo Aniversário", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  const fx = readFixture();
  const [, month, day] = fx.today.split("-");
  // nome longo de propósito: precisa truncar sem estourar a largura
  const name = `${MARK} Aniversariante com um nome bem comprido para testar o corte ${info.project.name}`;
  await sql(
    "insert into public.clients (salon_id, full_name, phone, birth_day, birth_month, birth_year) values ($1, $2, '5511977770001', $3, $4, 1990)",
    [fx.salonId, name, Number(day), Number(month)],
  );

  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Aniversariantes de hoje" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Enviar parabéns" }).first(),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expectLayoutOk(page);

  await page.goto("/clientes/novo");
  await expect(
    page.getByLabel(/Aniversário/).filter({ visible: true }),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expectLayoutOk(page);

  expect(errors, `erros no console: ${errors.join(" | ")}`).toEqual([]);
});
