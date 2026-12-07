// Restaura, a partir de um backup, as linhas que FALTAM no banco do Neon.
// Uso:  npm run restore -- --from backups/AAAA-MM-DD_HH-MM-SS            (só mostra o que faria)
//       npm run restore -- --from backups/AAAA-MM-DD_HH-MM-SS --confirm  (grava)
//
// - Só INSERE linhas ausentes (mesma chave): nunca altera nem apaga o que já existe. Rodar de novo é seguro.
// - Tudo numa única transação: se algo falhar, nada é gravado.
// - Se o banco inteiro foi perdido, recrie primeiro o esquema (npm run neon:setup) e depois restaure.
// - Roda só na sua máquina, com o dono do banco (NEON_OWNER_URL do .env.local).

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { TABLES, connectOwner, qualified } from "./backup.mjs";

/** Chave de cada tabela, para saber o que já existe. */
const KEY = { salon_members: ["salon_id", "user_id"] };
const keyOf = (table) => KEY[table] ?? ["id"];
const rowKey = (table, row) => keyOf(table).map((k) => row[k]).join("|");

/**
 * @param {string} fromDir pasta do backup
 * @param {{ confirm?: boolean, url?: string }} [options] confirm grava; url troca o banco (testes)
 */
export async function runRestore(fromDir, { confirm = false, url } = {}) {
  if (!existsSync(path.join(fromDir, "manifest.json"))) throw new Error(`Pasta de backup inválida: ${fromDir}`);
  const db = await connectOwner(url);
  const report = {};
  try {
    await db.query("begin");
    for (const table of TABLES) {
      const file = path.join(fromDir, `${table}.json`);
      const rows = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
      const cols = keyOf(table).map((k) => `"${k}"`).join(", ");
      const { rows: present } = await db.query(`select ${cols} from ${qualified(table)}`);
      const existing = new Set(present.map((r) => rowKey(table, r)));
      const missing = rows.filter((r) => !existing.has(rowKey(table, r)));
      report[table] = { noBackup: rows.length, faltando: missing.length, restauradas: 0 };

      if (confirm) {
        for (const row of missing) {
          const keys = Object.keys(row);
          const placeholders = keys.map((_, i) => `$${i + 1}`).join(", ");
          // "on conflict do nothing": nunca sobrescreve (ex.: o perfil que o banco cria sozinho para cada conta)
          const result = await db.query(
            `insert into ${qualified(table)} (${keys.map((k) => `"${k}"`).join(", ")}) values (${placeholders}) on conflict do nothing`,
            keys.map((k) => row[k]),
          );
          report[table].restauradas += result.rowCount ?? 0;
        }
      }
    }
    await db.query(confirm ? "commit" : "rollback");
    return report;
  } catch (e) {
    await db.query("rollback").catch(() => {});
    throw e;
  } finally {
    await db.end();
  }
}

if (process.argv[1]?.endsWith("restore.mjs")) {
  const fromIndex = process.argv.indexOf("--from");
  const from = fromIndex > -1 ? process.argv[fromIndex + 1] : null;
  const confirm = process.argv.includes("--confirm");
  if (!from) {
    console.error("Informe a pasta do backup: npm run restore -- --from backups/<pasta> [--confirm]");
    process.exit(1);
  }
  try {
    const report = await runRestore(from, { confirm });
    console.log(confirm ? "Restauração concluída:" : "Simulação (nada foi gravado). Use --confirm para gravar:");
    for (const [table, r] of Object.entries(report)) {
      console.log(`  ${table.padEnd(15)} no backup: ${String(r.noBackup).padStart(4)} | faltando: ${String(r.faltando).padStart(4)}${confirm ? ` | restauradas: ${r.restauradas}` : ""}`);
    }
  } catch (e) {
    console.error(`Restauração FALHOU: ${e.message}`);
    process.exit(1);
  }
}
