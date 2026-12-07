import { describe, expect, it } from "vitest";
import { signupSchema } from "./schemas";
import { SIGNUP_MESSAGES } from "./signup-errors";

const valid = { fullName: "Maria Souza", email: "maria@exemplo.com", password: "senha-1234", confirmPassword: "senha-1234", inviteCode: "convite-123" };

describe("validação do cadastro", () => {
  it("aceita dados corretos e tira espaços das pontas", () => {
    const r = signupSchema.safeParse({ ...valid, fullName: "  Maria Souza ", email: " maria@exemplo.com ", inviteCode: " convite-123 " });
    expect(r.success && r.data).toMatchObject({ fullName: "Maria Souza", email: "maria@exemplo.com", inviteCode: "convite-123" });
  });

  it.each([
    [{ fullName: "" }, "fullName", "Informe seu nome."],
    [{ fullName: "A" }, "fullName", "Informe seu nome."],
    [{ fullName: "x".repeat(61) }, "fullName", "O nome está muito longo."],
    [{ email: "" }, "email", "Informe seu e-mail."],
    [{ email: "nao-e-email" }, "email", "E-mail inválido."],
    [{ password: "curta12", confirmPassword: "curta12" }, "password", "A senha precisa ter pelo menos 8 caracteres."],
    [{ password: "x".repeat(73), confirmPassword: "x".repeat(73) }, "password", "A senha pode ter no máximo 72 caracteres."],
    [{ confirmPassword: "" }, "confirmPassword", "Repita a senha."],
    [{ confirmPassword: "outra-senha" }, "confirmPassword", "As senhas não são iguais."],
    [{ inviteCode: "   " }, "inviteCode", "Informe o código de convite."],
  ])("recusa %j", (patch, field, message) => {
    const r = signupSchema.safeParse({ ...valid, ...patch });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues.find((i) => i.path[0] === field)?.message).toBe(message);
  });

  it("senha de exatamente 8 caracteres é aceita", () => {
    expect(signupSchema.safeParse({ ...valid, password: "12345678", confirmPassword: "12345678" }).success).toBe(true);
  });
});

describe("mensagens de erro do cadastro", () => {
  it("nenhuma mensagem revela detalhes internos", () => {
    for (const m of Object.values(SIGNUP_MESSAGES)) expect(m).not.toMatch(/trigger|database|sql/i);
  });
});
