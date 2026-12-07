import "@/lib/db/types";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { withUser, type Queryable } from "@/lib/db/with-user";

/**
 * Ajudantes dos testes de integração no banco de TESTES do Neon (nunca no banco de verdade).
 *  - owner: dono do banco (prepara e confere dados, sem RLS), como o "admin" dos testes antigos;
 *  - app:   usuário restrito do site (nail_app), sujeito às regras de segurança;
 *  - cada arquivo cria as próprias profissionais temporárias e apaga tudo no final.
 * Exige NEON_TEST_OWNER_URL e TEST_DATABASE_URL no .env.local (npm run neon:setup).
 */
export const owner = new pg.Pool({ connectionString: process.env.NEON_TEST_OWNER_URL, max: 3 });
export const app = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 });

export type Session = { userId: string; actor: { professionalId: string; salonId: string; userId: string } };

/** Uma linha (ou undefined) de uma consulta feita como dono do banco. */
export async function one<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await owner.query(sql, params)).rows[0] as T | undefined;
}

/** Todas as linhas de uma consulta feita como dono do banco. */
export async function all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await owner.query(sql, params)).rows as T[];
}

/** O salão do banco de testes (cria um, se ainda não houver). */
export async function testSalon(): Promise<string> {
  const found = await one<{ id: string }>("select id from public.salons order by created_at limit 1");
  if (found) return found.id;
  return (await one<{ id: string }>("insert into public.salons (name) values ('Salão de Testes') returning id"))!.id;
}

/** Profissional temporária do salão (conta, matrícula e profissional), criada direto pelo dono do banco. */
export async function newProfessional(salonId: string, name: string, mark: string): Promise<Session> {
  const userId = randomUUID();
  await owner.query('insert into public."user" (id, name, email) values ($1, $2, $3)', [userId, `${mark} ${name}`, `${userId}@teste.invalid`]);
  await owner.query("insert into public.salon_members (salon_id, user_id) values ($1, $2)", [salonId, userId]);
  const pro = await one<{ id: string }>("insert into public.professionals (salon_id, user_id, display_name) values ($1, $2, $3) returning id", [
    salonId,
    userId,
    name,
  ]);
  return { userId, actor: { professionalId: pro!.id, salonId, userId } };
}

/** Executa como a profissional logada (as regras de segurança valem). */
export function as<T>(session: Session, fn: (db: Queryable) => Promise<T>): Promise<T> {
  return withUser(app, session.userId, fn);
}

/** Apaga tudo que as profissionais temporárias e as clientes marcadas criaram, e fecha as conexões. */
export async function cleanup(sessions: Session[], clientMark: string): Promise<void> {
  const pros = sessions.map((s) => s.actor.professionalId);
  const users = sessions.map((s) => s.userId);
  const clients = (await all<{ id: string }>("select id from public.clients where full_name like $1", [`${clientMark}%`])).map((c) => c.id);
  await owner.query("delete from public.appointments where professional_id = any($1::uuid[]) or client_id = any($2::uuid[])", [pros, clients]);
  await owner.query("delete from public.recurrences where professional_id = any($1::uuid[]) or client_id = any($2::uuid[])", [pros, clients]);
  await owner.query("delete from public.services where professional_id = any($1::uuid[])", [pros]);
  await owner.query("delete from public.clients where id = any($1::uuid[])", [clients]);
  await owner.query("delete from public.professionals where id = any($1::uuid[])", [pros]);
  await owner.query("delete from public.salon_members where user_id = any($1::uuid[])", [users]);
  await owner.query('delete from public."user" where id = any($1::uuid[])', [users]);
  await owner.end();
  await app.end();
}
