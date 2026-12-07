import { describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { hashPassword, isLegacyBcryptHash, verifyPassword } from "./password";

describe("senhas vindas do Supabase (bcrypt)", () => {
  // o Supabase usa bcrypt com custo 10 e prefixo $2a$
  const supabaseHash = bcrypt.hashSync("SenhaDoSalao123", bcrypt.genSaltSync(10)).replace(/^\$2b\$/, "$2a$");

  it("reconhece o formato do Supabase", () => {
    expect(supabaseHash.startsWith("$2a$10$")).toBe(true);
    expect(isLegacyBcryptHash(supabaseHash)).toBe(true);
    expect(isLegacyBcryptHash("$2b$12$abcdefghijklmnopqrstuv")).toBe(true);
  });

  it("a senha certa entra; a errada não", async () => {
    expect(await verifyPassword({ hash: supabaseHash, password: "SenhaDoSalao123" })).toBe(true);
    expect(await verifyPassword({ hash: supabaseHash, password: "senhadosalao123" })).toBe(false);
    expect(await verifyPassword({ hash: supabaseHash, password: "" })).toBe(false);
  });
});

describe("senhas novas (padrão do Better Auth)", () => {
  it("gera um registro que não é bcrypt nem a senha em texto", async () => {
    const hash = await hashPassword("NovaSenha456");
    expect(isLegacyBcryptHash(hash)).toBe(false);
    expect(hash).not.toContain("NovaSenha456");
  });

  it("a senha certa entra; a errada não", async () => {
    const hash = await hashPassword("NovaSenha456");
    expect(await verifyPassword({ hash, password: "NovaSenha456" })).toBe(true);
    expect(await verifyPassword({ hash, password: "NovaSenha457" })).toBe(false);
  });

  it("registro vazio nunca confere", async () => {
    expect(await verifyPassword({ hash: "", password: "qualquer" })).toBe(false);
  });
});
