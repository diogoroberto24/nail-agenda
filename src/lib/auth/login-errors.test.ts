import { describe, expect, it } from "vitest";
import { LOGIN_MESSAGES } from "./login-errors";

describe("mensagens do login", () => {
  it("só a de credenciais fala em senha", () => {
    expect(LOGIN_MESSAGES.credentials).toBe("E-mail ou senha incorretos.");
    expect(LOGIN_MESSAGES.unknown).not.toContain("senha");
    expect(LOGIN_MESSAGES["rate-limit"]).not.toContain("senha");
  });
});
