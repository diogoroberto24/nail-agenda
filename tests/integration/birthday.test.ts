import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listBirthdaysToday } from "@/lib/queries/clients";
import { as, cleanup, newProfessional, one, owner, testSalon, type Session } from "./neon-helpers";

/**
 * Aniversário da cliente no banco de TESTES do Neon, com a MESMA consulta do Início (listBirthdaysToday).
 */
const MARK = "__teste_aniversario__";
let A: Session;
let B: Session;
const ids: Record<string, string> = {};

async function birthdaysOn(who: Session, today: string) {
  const rows = await as(who, (db) => listBirthdaysToday(db, today));
  return rows
    .filter((c) => c.full_name.startsWith(MARK))
    .map((c) => c.full_name.replace(`${MARK} `, ""))
    .sort();
}

beforeAll(async () => {
  const salonId = await testSalon();
  A = await newProfessional(salonId, "Ana", MARK);
  B = await newProfessional(salonId, "Bia", MARK);
  const mkClient = async (key: string, phone: string, birth: [number | null, number | null, number | null], archived = false) => {
    const { rows } = await owner.query(
      "insert into public.clients (salon_id, full_name, phone, birth_day, birth_month, birth_year, archived_at) values ($1, $2, $3, $4, $5, $6, $7) returning id",
      [salonId, `${MARK} ${key}`, phone, ...birth, archived ? new Date().toISOString() : null],
    );
    ids[key] = rows[0].id;
  };
  await mkClient("Ana (10/10)", "5511944440001", [10, 10, 1990]);
  await mkClient("Bia (10/10 sem ano)", "5511944440002", [10, 10, null]);
  await mkClient("Carla (11/10)", "5511944440003", [11, 10, null]);
  await mkClient("Dani (10/10 arquivada)", "5511944440004", [10, 10, null], true);
  await mkClient("Eva (sem aniversario)", "5511944440005", [null, null, null]);
  await mkClient("Fabi (29/02)", "5511944440006", [29, 2, null]);
});

afterAll(async () => {
  await cleanup([A, B], MARK);
});

const updateAs = (who: Session, id: string, birth: [number | null, number | null, number | null]) =>
  as(who, (db) => db.query("update public.clients set birth_day = $2, birth_month = $3, birth_year = $4 where id = $1 returning id", [id, ...birth]));

describe("aniversariantes no banco real", () => {
  it("lista só quem faz aniversário no dia, ativa, com ou sem ano", async () => {
    expect(await birthdaysOn(A, "2026-10-10")).toEqual(["Ana (10/10)", "Bia (10/10 sem ano)"]);
  });

  it("a colega vê as mesmas aniversariantes (cadastro compartilhado)", async () => {
    expect(await birthdaysOn(B, "2026-10-10")).toEqual(await birthdaysOn(A, "2026-10-10"));
  });

  it("outro dia mostra outras pessoas; dia sem aniversário, ninguém", async () => {
    expect(await birthdaysOn(A, "2026-10-11")).toEqual(["Carla (11/10)"]);
    expect(await birthdaysOn(A, "2026-05-05")).toEqual([]);
  });

  it("29/02: lembrada em 28/02 de ano não bissexto; em ano bissexto, só em 29/02", async () => {
    expect(await birthdaysOn(A, "2026-02-28")).toEqual(["Fabi (29/02)"]);
    expect(await birthdaysOn(A, "2028-02-28")).toEqual([]);
    expect(await birthdaysOn(A, "2028-02-29")).toEqual(["Fabi (29/02)"]);
  });

  it("arquivada não aparece", async () => {
    expect((await birthdaysOn(A, "2026-10-10")).some((n) => n.startsWith("Dani"))).toBe(false);
  });

  it("o banco recusa datas impossíveis e a profissional edita o aniversário (cadastro compartilhado)", async () => {
    const eva = ids["Eva (sem aniversario)"];
    await expect(updateAs(A, eva, [31, 2, null])).rejects.toThrow(/clients_birthday_valid|check constraint/i);
    await expect(updateAs(A, eva, [10, null, null])).rejects.toThrow(/check constraint/i); // dia sem mês

    const ok = await updateAs(B, eva, [3, 7, 1985]);
    expect(ok.rowCount).toBe(1);
    expect(await one("select birth_day, birth_month, birth_year from public.clients where id = $1", [eva])).toEqual({ birth_day: 3, birth_month: 7, birth_year: 1985 });

    await updateAs(A, eva, [null, null, null]);
    expect((await one<{ birth_day: number | null }>("select birth_day from public.clients where id = $1", [eva]))!.birth_day).toBeNull();
  });
});
