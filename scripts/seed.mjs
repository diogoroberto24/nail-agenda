// Cria o salão e as duas profissionais de teste no banco do Neon (ambiente novo ou de testes).
// Uso:  npm run seed      (lê o .env.local; usa o dono do banco, NEON_OWNER_URL)
// É idempotente: pode rodar de novo sem duplicar nada (contas são reconhecidas pelo e-mail).
// Roda só na sua máquina. Em produção as profissionais se cadastram pela tela /cadastro, com o código de convite.

import { hashPassword } from "better-auth/crypto";
import { connectOwner } from "./backup.mjs";

const env = process.env;
const required = ["SEED_PRO1_EMAIL", "SEED_PRO1_PASSWORD", "SEED_PRO2_EMAIL", "SEED_PRO2_PASSWORD"];
const missing = required.filter((k) => !env[k]);
if (missing.length) {
  console.error(`Faltam variáveis no .env.local: ${missing.join(", ")}`);
  process.exit(1);
}
for (const k of ["SEED_PRO1_PASSWORD", "SEED_PRO2_PASSWORD"]) {
  if (env[k].length < 8) {
    console.error(`${k} precisa ter pelo menos 8 caracteres.`);
    process.exit(1);
  }
}

const db = await connectOwner();
try {
  await db.query("begin");
  const salonName = env.SEED_SALON_NAME || "Salão de Unhas";
  let [salon] = (await db.query("select id from public.salons where name = $1", [salonName])).rows;
  salon ??= (await db.query("insert into public.salons (name) values ($1) returning id", [salonName])).rows[0];

  const pros = [
    { email: env.SEED_PRO1_EMAIL, password: env.SEED_PRO1_PASSWORD, name: env.SEED_PRO1_NAME || "Profissional 1", role: "owner" },
    { email: env.SEED_PRO2_EMAIL, password: env.SEED_PRO2_PASSWORD, name: env.SEED_PRO2_NAME || "Profissional 2", role: "professional" },
  ];
  for (const p of pros) {
    const email = p.email.trim().toLowerCase();
    let [user] = (await db.query('select id from public."user" where email = $1', [email])).rows;
    if (!user) {
      user = (await db.query('insert into public."user" (name, email, "emailVerified") values ($1, $2, true) returning id', [p.name, email])).rows[0];
      await db.query(
        `insert into public."account" ("accountId", "providerId", "userId", "password", "updatedAt") values ($1::text, 'credential', $1::uuid, $2, now())`,
        [user.id, await hashPassword(p.password)],
      );
    }
    await db.query("insert into public.salon_members (salon_id, user_id, role) values ($1, $2, $3) on conflict (salon_id, user_id) do nothing", [salon.id, user.id, p.role]);
    await db.query(
      "insert into public.professionals (salon_id, user_id, display_name) values ($1, $2, $3) on conflict (salon_id, user_id) do nothing",
      [salon.id, user.id, p.name],
    );
    console.log(`OK: ${p.name}`);
  }
  await db.query("commit");
  console.log("Seed concluído.");
} catch (e) {
  await db.query("rollback").catch(() => {});
  console.error(`Seed FALHOU: ${e.message}`);
  process.exit(1);
} finally {
  await db.end();
}
