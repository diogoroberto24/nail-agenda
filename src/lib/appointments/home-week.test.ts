import { describe, expect, it } from "vitest";
import { recurrenceWeekSql, weekEndUtc } from "./home-week";

describe("fim da semana atual (segunda a domingo)", () => {
  it.each([
    ["2026-10-05", "2026-10-12"], // segunda
    ["2026-10-07", "2026-10-12"], // quarta
    ["2026-10-10", "2026-10-12"], // sábado
    ["2026-10-11", "2026-10-12"], // domingo: ainda é a semana que começou na segunda 05/10
    ["2026-10-12", "2026-10-19"], // a segunda seguinte já é outra semana
    ["2026-12-31", "2027-01-04"], // virada de ano
  ])("hoje %s → a semana termina na segunda %s às 00:00 (horário de São Paulo)", (today, nextMonday) => {
    // 00:00 de São Paulo (UTC-3) = 03:00 UTC
    expect(weekEndUtc(today).toISOString()).toBe(`${nextMonday}T03:00:00.000Z`);
  });
});

describe("filtro de recorrência na tela Início", () => {
  it("deixa passar o atendimento avulso ou o de recorrência que começa antes do fim da semana (por parâmetro)", () => {
    expect(recurrenceWeekSql(3)).toBe("(recurrence_id is null or start_at < $3)");
    expect(recurrenceWeekSql(4, "a.")).toBe("(a.recurrence_id is null or a.start_at < $4)");
  });
});
