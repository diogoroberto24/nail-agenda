// Copia todos os dados do Supabase para o Neon (migração). Só LÊ o Supabase: nada é alterado lá.
//
// Uso:
//   npm run migrate:supabase                        → copia para o banco de TESTES (padrão, ensaio)
//   npm run migrate:supabase -- --replace           → idem, apagando antes o que houver no destino
//   npm run migrate:supabase -- --target prod --confirm [--replace]
//                                                   → copia para o banco DE VERDADE (só na virada)
//
// Precisa no .env.local: SUPABASE_DB_URL (Supabase, conexão "session pooler" com a senha do banco),
// NEON_TEST_OWNER_URL (ensaio) ou NEON_OWNER_URL (virada). Opcional: SUPABASE_CA_FILE (certificado do
// Supabase, para verificar o certificado do servidor; sem ele a conexão é criptografada mas não verificada).
//
// O que faz:
//  1. lê o Supabase numa "foto" consistente (transação só leitura, repeatable read);
//  2. no Neon, numa ÚNICA transação: contas (com o mesmo id, e-mail e senha bcrypt), perfis, salão,
//     membros, profissionais, clientes, serviços, recorrências, atendimentos, expediente, bloqueios e o
//     código de convite (só o hash);
//  3. confere a quantidade de cada tabela e se cada senha chegou igual; se algo não bater, desfaz tudo.
// Não mostra e-mails, nomes, senhas nem endereços de conexão.

import { readFileSync } from "node:fs";
import pg from "pg";

const args = process.argv.slice(2);
const target = args.includes("--target") ? args[args.indexOf("--target") + 1] : "test";
const replace = args.includes("--replace");
const confirm = args.includes("--confirm");

function fail(message) {
  console.error(`Erro: ${message}`);
  process.exit(1);
}

if (!["test", "prod"].includes(target)) fail('use --target test ou --target prod.');
if (target === "prod" && !confirm) fail("copiar para o banco DE VERDADE exige --confirm (use só na virada).");
const sourceUrl = process.env.SUPABASE_DB_URL;
const targetUrl = target === "prod" ? process.env.NEON_OWNER_URL : process.env.NEON_TEST_OWNER_URL;
if (!sourceUrl) fail("falta SUPABASE_DB_URL no .env.local.");
if (!targetUrl) fail(`falta ${target === "prod" ? "NEON_OWNER_URL" : "NEON_TEST_OWNER_URL"} no .env.local.`);

// valores chegam como texto, exatamente como estão no banco (datas, horários, dinheiro, listas de datas)
for (const oid of [1082, 1083, 1114, 1182, 1184, 1700]) pg.types.setTypeParser(oid, (v) => v);

function connection(url, ssl) {
  const u = new URL(url);
  u.searchParams.delete("sslmode");
  return new pg.Client({ connectionString: u.toString(), ssl });
}

const ca = process.env.SUPABASE_CA_FILE ? readFileSync(process.env.SUPABASE_CA_FILE, "utf8") : undefined;
const source = connection(sourceUrl, ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false });
const dest = connection(targetUrl, { rejectUnauthorized: true });

// ordem que respeita as chaves estrangeiras
const TABLES = ["salons", "salon_members", "professionals", "clients", "services", "recurrences", "appointments", "business_hours", "blocked_times"];

await source.connect();
await dest.connect();
console.log(`Origem: Supabase${ca ? " (certificado verificado)" : " (conexão criptografada, certificado não verificado)"}.`);
console.log(`Destino: Neon — banco ${target === "prod" ? "DE VERDADE" : "de TESTES"}.`);

try {
  // ---------------------------------------------------------------- 1. leitura
  await source.query("begin isolation level repeatable read read only");
  const users = (
    await source.query(
      `select id, email, encrypted_password, email_confirmed_at, raw_user_meta_data, created_at, updated_at
       from auth.users order by created_at`,
    )
  ).rows;
  const data = {};
  for (const t of ["profiles", ...TABLES]) data[t] = (await source.query(`select * from public.${t} order by created_at`)).rows;
  const invite = (await source.query("select code_hash from private.invite_codes where id = 1")).rows[0];
  await source.query("commit");
  console.log(`Lido do Supabase: ${users.length} contas, ${TABLES.map((t) => `${data[t].length} ${t}`).join(", ")}.`);

  // ---------------------------------------------------------------- 2. gravação (uma transação)
  await dest.query("begin");
  const { rows: existing } = await dest.query(
    `select (select count(*) from public."user") + (select count(*) from public.salons) + (select count(*) from public.clients) as n`,
  );
  if (Number(existing[0].n) > 0) {
    if (!replace) throw new Error("o destino já tem dados. Use --replace para apagar antes (confira o destino!).");
    for (const t of [...TABLES].reverse()) await dest.query(`delete from public.${t}`);
    await dest.query("delete from public.profiles");
    for (const t of ["verification", "session", "account", "user"]) await dest.query(`delete from public."${t}"`);
    await dest.query("delete from private.invite_codes");
    await dest.query("delete from private.auth_attempts");
    console.log("  destino esvaziado (--replace).");
  }

  // nome de cada conta: o da profissional, senão o do perfil, senão o do cadastro, senão o começo do e-mail
  const proName = new Map(data.professionals.map((p) => [p.user_id, p.display_name]));
  const profileName = new Map(data.profiles.map((p) => [p.id, p.full_name]));
  let accounts = 0;
  for (const u of users) {
    const email = String(u.email ?? "").trim().toLowerCase();
    if (!email) throw new Error("há conta sem e-mail no Supabase; resolva antes de migrar.");
    const name =
      proName.get(u.id) || profileName.get(u.id)?.trim() || u.raw_user_meta_data?.full_name?.trim() || email.split("@")[0];
    await dest.query(
      `insert into public."user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6)`,
      [u.id, name, email, u.email_confirmed_at !== null, u.created_at, u.updated_at ?? u.created_at],
    );
    if (u.encrypted_password) {
      // a senha vai exatamente como está (bcrypt): o login do Better Auth reconhece esse formato
      await dest.query(
        `insert into public."account" ("accountId", "providerId", "userId", "password", "createdAt", "updatedAt")
         values ($1::text, 'credential', $1::uuid, $2, $3, $4)`,
        [u.id, u.encrypted_password, u.created_at, u.updated_at ?? u.created_at],
      );
      accounts++;
    }
  }
  console.log(`  ${users.length} contas e ${accounts} senhas gravadas.`);

  // perfis: a conta nova já ganhou um perfil automático; aqui ele recebe os dados originais
  for (const p of data.profiles) {
    await dest.query(
      `insert into public.profiles (id, full_name, created_at, updated_at) values ($1, $2, $3, $4)
       on conflict (id) do update set full_name = excluded.full_name, created_at = excluded.created_at, updated_at = excluded.updated_at`,
      [p.id, p.full_name, p.created_at, p.updated_at],
    );
  }

  // demais tabelas: todas as colunas que existem nos dois lados
  for (const t of TABLES) {
    const { rows: cols } = await dest.query(
      "select column_name from information_schema.columns where table_schema = 'public' and table_name = $1",
      [t],
    );
    const targetCols = new Set(cols.map((c) => c.column_name));
    for (const row of data[t]) {
      const keys = Object.keys(row).filter((k) => targetCols.has(k));
      const placeholders = keys.map((_, i) => `$${i + 1}`).join(", ");
      await dest.query(`insert into public.${t} (${keys.join(", ")}) values (${placeholders})`, keys.map((k) => row[k]));
    }
    console.log(`  ${t}: ${data[t].length}`);
  }

  if (invite) {
    await dest.query("insert into private.invite_codes (id, code_hash) values (1, $1)", [invite.code_hash]);
    console.log("  código de convite copiado (só o hash; o código continua o mesmo).");
  }

  // ---------------------------------------------------------------- 3. conferência
  const problems = [];
  const count = async (sql) => Number((await dest.query(sql)).rows[0].n);
  if ((await count('select count(*) as n from public."user"')) !== users.length) problems.push("contas");
  if ((await count('select count(*) as n from public."account"')) !== accounts) problems.push("senhas");
  if ((await count("select count(*) as n from public.profiles")) < data.profiles.length) problems.push("perfis");
  for (const t of TABLES) if ((await count(`select count(*) as n from public.${t}`)) !== data[t].length) problems.push(t);
  const { rows: hashes } = await dest.query(`select "userId", "password" from public."account"`);
  const sourceHash = new Map(users.map((u) => [u.id, u.encrypted_password]));
  for (const h of hashes) if (sourceHash.get(h.userId) !== h.password) problems.push(`senha de uma conta (${String(h.userId).slice(0, 8)}…)`);
  if (invite && (await count("select count(*) as n from private.invite_codes")) !== 1) problems.push("código de convite");

  if (problems.length) throw new Error(`a conferência não bateu em: ${problems.join(", ")}. Nada foi gravado.`);
  await dest.query("commit");
  console.log("Conferência OK: quantidades e senhas iguais às do Supabase. Cópia gravada.");
} catch (error) {
  await dest.query("rollback").catch(() => {});
  await source.query("rollback").catch(() => {});
  fail(error instanceof Error ? error.message : String(error));
} finally {
  await source.end();
  await dest.end();
}
