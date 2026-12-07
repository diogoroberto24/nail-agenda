import { digitsOnly } from "@/lib/phone";

/** Padrões (LIKE) da busca de clientes por nome ou telefone. Vão sempre como parâmetros da consulta. */
export type ClientSearch = { namePattern: string; phonePattern: string | null };

/**
 * Monta a busca de clientes por nome ou telefone.
 * - `%`, `_` e `\` são curingas/escape do LIKE: são ESCAPADOS, então buscar "Ana_Maria" procura exatamente esse texto.
 * - Telefone só entra na busca quando há pelo menos 3 dígitos.
 * Devolve null se não sobrar nada para buscar.
 */
export function buildClientSearch(q: string): ClientSearch | null {
  const term = q.replace(/\s+/g, " ").trim();
  if (!term) return null;
  const likeSafe = term.replace(/[\\%_]/g, (c) => `\\${c}`);
  const digits = digitsOnly(term);
  return { namePattern: `%${likeSafe}%`, phonePattern: digits.length >= 3 ? `%${digits}%` : null };
}

/**
 * Trecho SQL da busca (nome sem diferenciar maiúsculas; telefone pelos dígitos), para usar depois de um "and".
 * `n` é o número do primeiro parâmetro; o trecho usa $n (nome) e $n+1 (telefone, pode ser nulo).
 */
export function clientSearchSql(column: { name: string; phone: string }, n: number): string {
  return `(${column.name} ilike $${n} escape '\\' or ($${n + 1}::text is not null and ${column.phone} like $${n + 1}))`;
}
