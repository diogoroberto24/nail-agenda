import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { searchActiveClients } from "@/lib/queries/appointments";
import { listClients } from "@/lib/queries/clients";
import { as, cleanup, newProfessional, owner, testSalon, type Session } from "./neon-helpers";

/**
 * Busca de clientes (lista de Clientes e seletor do agendamento) no banco de TESTES do Neon,
 * com as MESMAS consultas do app (src/lib/queries).
 */
const MARK = "__teste_busca__";
let A: Session;

async function search(q: string) {
  const rows = await as(A, (db) => listClients(db, { q }));
  return rows
    .filter((c) => c.full_name.startsWith(MARK))
    .map((c) => c.full_name.replace(`${MARK} `, ""))
    .sort((a, b) => a.localeCompare(b));
}

beforeAll(async () => {
  const salonId = await testSalon();
  A = await newProfessional(salonId, "Ana", MARK);
  for (const [name, phone] of [
    ["Ana_Maria Silva", "5511977770001"],
    ["AnaXMaria Souza", "5511977770002"],
    ["100% Feliz", "5511977770003"],
    ["José da Conceição", "5511977770004"],
  ]) {
    await owner.query("insert into public.clients (salon_id, full_name, phone) values ($1, $2, $3)", [salonId, `${MARK} ${name}`, phone]);
  }
});

afterAll(async () => {
  await cleanup([A], MARK);
});

describe("busca de clientes no banco real", () => {
  it("por trecho do nome, sem diferenciar maiúsculas", async () => {
    expect(await search("ana")).toEqual(["Ana_Maria Silva", "AnaXMaria Souza"].sort((a, b) => a.localeCompare(b)));
    expect(await search("SILVA")).toEqual(["Ana_Maria Silva"]);
  });

  it("underline é texto e não curinga: 'Ana_Maria' acha só quem tem o underline", async () => {
    expect(await search("Ana_Maria")).toEqual(["Ana_Maria Silva"]);
    expect(await search("Ana_")).toEqual(["Ana_Maria Silva"]);
  });

  it("porcentagem é texto e não curinga: '%' sozinho acha só o nome com %", async () => {
    expect(await search("100%")).toEqual(["100% Feliz"]);
    expect(await search("%")).toEqual(["100% Feliz"]);
  });

  it("por telefone, em qualquer formato digitado", async () => {
    expect(await search("11977770001")).toEqual(["Ana_Maria Silva"]);
    expect(await search("(11) 97777-0003")).toEqual(["100% Feliz"]);
    expect(await search("977770")).toHaveLength(4);
  });

  it("sem resultado e entradas estranhas não quebram a busca (o texto vai como parâmetro)", async () => {
    expect(await search("zzz-nao-existe")).toEqual([]);
    expect(await search('Ana,archived_at.is.null)"\\')).toEqual([]);
    expect(await search("'; drop table public.clients; --")).toEqual([]);
    expect(await search("   ")).toHaveLength(4); // sem filtro: lista tudo (dos de teste)
  });

  it("acento: a busca diferencia (limitação conhecida) mas o nome completo acha", async () => {
    expect(await search("José")).toEqual(["José da Conceição"]);
  });

  it("o seletor do agendamento usa a mesma busca e respeita o limite", async () => {
    const rows = await as(A, (db) => searchActiveClients(db, `${MARK} Ana`, 1));
    expect(rows).toHaveLength(1);
    expect(rows[0].full_name.startsWith(`${MARK} Ana`)).toBe(true);
  });
});
