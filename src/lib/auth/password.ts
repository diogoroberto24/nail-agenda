/**
 * Senhas no Better Auth, aceitando também as que vieram do Supabase.
 *
 * O Supabase guarda as senhas em bcrypt ("$2a$10$..."). Na migração, esse registro é copiado como está,
 * então ninguém precisa criar senha nova: aqui a conferência reconhece o bcrypt. Senhas criadas ou trocadas
 * depois da migração usam o padrão do Better Auth (scrypt).
 */
import bcrypt from "bcryptjs";
import { hashPassword as betterAuthHash, verifyPassword as betterAuthVerify } from "better-auth/crypto";

const BCRYPT = /^\$2[aby]\$\d{2}\$/;

/** O registro de senha veio do Supabase (bcrypt)? */
export function isLegacyBcryptHash(hash: string): boolean {
  return BCRYPT.test(hash);
}

/** Senha nova: sempre no padrão do Better Auth. */
export function hashPassword(password: string): Promise<string> {
  return betterAuthHash(password);
}

/** Confere a senha digitada com o registro guardado, seja bcrypt (Supabase) ou scrypt (Better Auth). */
export async function verifyPassword({ hash, password }: { hash: string; password: string }): Promise<boolean> {
  if (!hash) return false;
  if (isLegacyBcryptHash(hash)) return bcrypt.compare(password, hash);
  return betterAuthVerify({ hash, password });
}
