import { describe, expect, it } from "vitest";
import { buildClientSearch, clientSearchSql } from "./search";

describe("buildClientSearch", () => {
  it("texto vazio não busca nada", () => {
    expect(buildClientSearch("")).toBeNull();
    expect(buildClientSearch("   ")).toBeNull();
  });

  it("busca por nome em qualquer parte", () => {
    expect(buildClientSearch("maria")).toEqual({ namePattern: "%maria%", phonePattern: null });
    expect(buildClientSearch("  Maria   Silva ")).toEqual({ namePattern: "%Maria Silva%", phonePattern: null });
  });

  it("com 3 ou mais dígitos também busca pelo telefone (só os dígitos)", () => {
    expect(buildClientSearch("(11) 98888")).toEqual({ namePattern: "%(11) 98888%", phonePattern: "%1198888%" });
    expect(buildClientSearch("Ana 12")).toEqual({ namePattern: "%Ana 12%", phonePattern: null }); // só 2 dígitos
  });

  it("curingas do LIKE são procurados como texto", () => {
    expect(buildClientSearch("Ana_Maria")!.namePattern).toBe("%Ana\\_Maria%");
    expect(buildClientSearch("100%")!.namePattern).toBe("%100\\%%");
    expect(buildClientSearch("a\\b")!.namePattern).toBe("%a\\\\b%");
  });

  it("caracteres que eram perigosos no filtro antigo agora são texto comum (vão como parâmetro)", () => {
    expect(buildClientSearch("ana,archived_at.is.null)")!.namePattern).toBe("%ana,archived\\_at.is.null)%");
  });
});

describe("clientSearchSql", () => {
  it("usa parâmetros numerados, nunca o texto digitado", () => {
    expect(clientSearchSql({ name: "c.full_name", phone: "c.phone" }, 2)).toBe(
      "(c.full_name ilike $2 escape '\\' or ($3::text is not null and c.phone like $3))",
    );
  });
});
