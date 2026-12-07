// Backup completo do banco do Neon em arquivos JSON (um por tabela) + manifesto com as contagens.
// Uso:  npm run backup                     → grava em backups/AAAA-MM-DD_HH-MM-SS
//       npm run backup -- --out pasta      → grava na pasta indicada
//
// - Lê com o DONO do banco (NEON_OWNER_URL do .env.local), então copia tudo, sem depender das regras de segurança.
// - Inclui as contas e os registros de senha (hash, nunca a senha em si), para que uma restauração devolva os
//   logins. Sessões ativas e tokens temporários NÃO entram.
// - Confere, tabela por tabela, que o arquivo tem o mesmo número de linhas do banco.
// - A pasta backups/ não vai para o git. Guarde o backup em local seguro: tem dados pessoais das clientes.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

/** Ordem que respeita as chaves estrangeiras (usada também na restauração). */
export const TABLES = [
  "user",
  "account",
  "profiles",
  "salons",
  "salon_members",
  "professionals",
  "clients",
  "services",
  "recurrences",
  "appointments",
  "business_hours",
  "blocked_times",
];

// valores como texto, exatamente como estão no banco (datas, horários, dinheiro, listas de datas)
for (const oid of [1082, 1083, 1114, 1182, 1184, 1700]) pg.types.setTypeParser(oid, (v) => v);

/** Tabela entre aspas (as de login do Better Auth têm nomes como "user"). */
export const qualified = (table) => `public."${table}"`;

/** Conexão do dono do banco. `url` permite usar outro banco (os testes usam o banco de testes). */
/** @param {string | undefined} [url] */
export async function connectOwner(url = process.env.NEON_OWNER_URL) {
  if (!url) throw new Error("Falta NEON_OWNER_URL no .env.local.");
  const u = new URL(url);
  u.searchParams.delete("sslmode");
  const client = new pg.Client({ connectionString: u.toString(), ssl: { rejectUnauthorized: true } });
  await client.connect();
  return client;
}

/**
 * @param {string} outDir pasta de destino
 * @param {{ url?: string }} [options] url troca o banco (testes)
 */
export async function runBackup(outDir, { url } = {}) {
  const db = await connectOwner(url);
  try {
    mkdirSync(outDir, { recursive: true });
    // uma "foto" consistente de todas as tabelas
    await db.query("begin isolation level repeatable read read only");
    const counts = {};
    for (const table of TABLES) {
      const { rows } = await db.query(`select * from ${qualified(table)}`);
      writeFileSync(path.join(outDir, `${table}.json`), JSON.stringify(rows, null, 2));
      const { rows: n } = await db.query(`select count(*)::int as n from ${qualified(table)}`);
      if (n[0].n !== rows.length) throw new Error(`Conferência falhou em ${table}: banco tem ${n[0].n} linhas, o backup tem ${rows.length}.`);
      counts[table] = rows.length;
    }
    await db.query("commit");
    const manifest = { created_at: new Date().toISOString(), source: "neon", counts };
    writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
    return manifest;
  } finally {
    await db.end();
  }
}

// execução direta: node scripts/backup.mjs [--out pasta]
if (process.argv[1]?.endsWith("backup.mjs")) {
  const outIndex = process.argv.indexOf("--out");
  const stamp = new Date().toISOString().replace("T", "_").replace(/:/g, "-").slice(0, 19);
  const outDir = outIndex > -1 ? process.argv[outIndex + 1] : path.join("backups", stamp);
  try {
    const manifest = await runBackup(outDir);
    console.log(`Backup concluído em ${outDir}`);
    for (const [table, n] of Object.entries(manifest.counts)) console.log(`  ${table.padEnd(15)} ${n}`);
    console.log("Guarde esta pasta em local seguro: ela contém dados pessoais das clientes e os registros de senha.");
  } catch (e) {
    console.error(`Backup FALHOU: ${e.message}`);
    process.exit(1);
  }
}
