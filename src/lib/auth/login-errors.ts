/**
 * Mensagens de erro do login (e das telas que conferem a senha), em português e sem detalhes internos.
 * "Senha incorreta" só aparece quando é mesmo isso; falhas do servidor usam a mensagem genérica.
 */
export const LOGIN_MESSAGES = {
  credentials: "E-mail ou senha incorretos.",
  "rate-limit": "Muitas tentativas. Aguarde alguns minutos e tente de novo.",
  unknown: "Não foi possível entrar agora. Tente de novo em instantes.",
} as const;
