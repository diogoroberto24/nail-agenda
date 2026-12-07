// Prepara o banco do Neon: aplica as migrações de db/migrations e cria o usuário restrito do site.
// Uso:  npm run neon:setup              (lê o .env.local)
//       npm run neon:setup -- --rotate  (troca a senha do usuário do site)
//
// Precisa de NEON_OWNER_URL no .env.local: o endereço de conexão do DONO do banco (neondb_owner),
// a conexão DIRETA (sem "-pooler" no endereço). Esse endereço fica só na sua máquina: nunca na Vercel.
//
// O script:
//  1. aplica db/migrations/*.sql em ordem (todas idempotentes: pode rodar de novo);
//  2. cria (se não existir) o usuário "nail_app", membro do papel "authenticated", sem poderes de dono;
//  3. grava no .env.local o DATABASE_URL do site (conexão com pooler, usuário nail_app) e um
//     BETTER_AUTH_SECRET, se ainda não houver. Nenhuma senha é mostrada na tela.
//  4. cria o banco de TESTES (nail_agenda_testes) no mesmo projeto, aplica as migrações nele e grava
//     TEST_DATABASE_URL e NEON_TEST_OWNER_URL: os testes automáticos usam só esse banco.

import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const ROOT = path.resolve(import.meta.dirname, "..");
const ENV_FILE = path.join(ROOT, ".env.local");
const MIGRATIONS = path.join(ROOT, "db", "migrations");
const APP_ROLE = "nail_app";
const TEST_DB = "nail_agenda_testes";
const rotate = process.argv.includes("--rotate");

function fail(message) {
  console.error(`Erro: ${message}`);
  process.exit(1);
}

const ownerUrl = process.env.NEON_OWNER_URL;
if (!ownerUrl) fail("falta NEON_OWNER_URL no .env.local (endereço de conexão do dono do banco no Neon).");

let parsed;
try {
  parsed = new URL(ownerUrl);
} catch {
  fail("NEON_OWNER_URL não é um endereço válido. Copie de novo do console do Neon (Connect).");
}
if (!parsed.hostname.endsWith(".neon.tech")) fail("NEON_OWNER_URL não aponta para o Neon (o endereço deve terminar em .neon.tech).");
if (parsed.hostname.includes("-pooler")) fail("use a conexão DIRETA no NEON_OWNER_URL (sem \"-pooler\" no endereço); migrações não funcionam bem pelo pooler.");

// o SSL é exigido aqui (com verificação do certificado); o sslmode do endereço é ignorado para não haver ambiguidade
const ownerConn = new URL(ownerUrl);
ownerConn.searchParams.delete("sslmode");
const client = new pg.Client({ connectionString: ownerConn.toString(), ssl: { rejectUnauthorized: true } });
await client.connect();

try {
  const { rows: who } = await client.query("select current_user as u, current_setting('server_version') as v");
  console.log(`Conectado ao Neon como ${who[0].u} (Postgres ${who[0].v}).`);

  // 1. migrações
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    await client.query(readFileSync(path.join(MIGRATIONS, file), "utf8"));
    console.log(`  migração aplicada: ${file}`);
  }

  // 2. usuário restrito do site
  const { rows: existing } = await client.query("select 1 from pg_roles where rolname = $1", [APP_ROLE]);
  let password = null;
  if (existing.length === 0 || rotate) {
    password = randomBytes(24).toString("base64url");
    // o nome é fixo e a senha é gerada aqui (só letras, números, - e _): sem risco de injeção
    if (existing.length === 0) {
      await client.query(`create role ${APP_ROLE} login password '${password}' nosuperuser nocreatedb nocreaterole nobypassrls`);
      console.log(`  usuário do site criado: ${APP_ROLE}`);
    } else {
      await client.query(`alter role ${APP_ROLE} password '${password}'`);
      console.log(`  senha do usuário do site trocada: ${APP_ROLE}`);
    }
  } else {
    console.log(`  usuário do site já existe: ${APP_ROLE} (senha mantida; use --rotate para trocar)`);
  }
  await client.query(`grant authenticated to ${APP_ROLE}`);
  const { rows: flags } = await client.query("select rolsuper, rolbypassrls from pg_roles where rolname = $1", [APP_ROLE]);
  // os atributos são definidos na criação; o dono do banco no Neon não pode alterá-los depois, então só confere
  if (flags[0].rolsuper || flags[0].rolbypassrls) fail(`${APP_ROLE} não pode ser superusuário nem ignorar as regras de segurança.`);

  // 3. .env.local (sem mostrar nada na tela)
  let env = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  const setVar = (name, value) => {
    const line = `${name}=${value}`;
    const re = new RegExp(`^${name}=.*$`, "m");
    env = re.test(env) ? env.replace(re, line) : `${env.replace(/\s*$/, "")}\n${line}\n`;
  };
  if (password) {
    const app = new URL(ownerUrl);
    app.username = APP_ROLE;
    app.password = password;
    // conexão do site: pelo pooler do Neon (muitas funções da Vercel ao mesmo tempo)
    const [endpoint, ...rest] = app.hostname.split(".");
    app.hostname = [`${endpoint}-pooler`, ...rest].join(".");
    app.searchParams.set("sslmode", "verify-full");
    setVar("DATABASE_URL", app.toString());
    console.log("  DATABASE_URL do site gravado no .env.local");
  }
  if (!/^BETTER_AUTH_SECRET=.+$/m.test(env)) {
    setVar("BETTER_AUTH_SECRET", randomBytes(32).toString("base64url"));
    console.log("  BETTER_AUTH_SECRET gerado no .env.local");
  }

  if (!/^BETTER_AUTH_URL=.+$/m.test(env)) {
    // endereço do site em desenvolvimento (na Vercel, é o endereço público do site)
    setVar("BETTER_AUTH_URL", "http://localhost:3000");
    console.log("  BETTER_AUTH_URL (desenvolvimento) gravado no .env.local");
  }

  // 4. banco de TESTES (mesmo projeto, outro database): os testes automáticos nunca tocam no banco de verdade
  const { rows: hasTestDb } = await client.query("select 1 from pg_database where datname = $1", [TEST_DB]);
  if (hasTestDb.length === 0) {
    await client.query(`create database ${TEST_DB}`);
    console.log(`  banco de testes criado: ${TEST_DB}`);
  }
  const testOwner = new URL(ownerConn.toString());
  testOwner.pathname = `/${TEST_DB}`;
  const testClient = new pg.Client({ connectionString: testOwner.toString(), ssl: { rejectUnauthorized: true } });
  await testClient.connect();
  try {
    for (const file of files) await testClient.query(readFileSync(path.join(MIGRATIONS, file), "utf8"));
    console.log(`  migrações aplicadas também no banco de testes (${TEST_DB})`);
  } finally {
    await testClient.end();
  }
  const appUrl = env.match(/^DATABASE_URL=(.+)$/m)?.[1];
  if (appUrl) {
    const testApp = new URL(appUrl);
    testApp.pathname = `/${TEST_DB}`;
    setVar("TEST_DATABASE_URL", testApp.toString());
    const testOwnerUrl = new URL(ownerUrl);
    testOwnerUrl.pathname = `/${TEST_DB}`;
    setVar("NEON_TEST_OWNER_URL", testOwnerUrl.toString());
    console.log("  TEST_DATABASE_URL e NEON_TEST_OWNER_URL gravados no .env.local");
  }

  writeFileSync(ENV_FILE, env);
  console.log("Pronto.");
} finally {
  await client.end();
}
