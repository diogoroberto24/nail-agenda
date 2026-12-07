import pg from "pg";

/**
 * Como os valores do banco chegam ao app. Mantém o formato que o resto do código já usava com o Supabase:
 *  - timestamptz → texto ISO em UTC ("2031-03-10T13:00:00.000Z"), nunca objeto Date;
 *  - date        → texto "YYYY-MM-DD" (sem virar meia-noite no fuso do servidor);
 *  - date[]      → lista de textos "YYYY-MM-DD";
 *  - bigint (count) → número.
 * numeric (dinheiro) continua texto, como os tipos do app já previam (string | number).
 * Os conversores do pacote pg são globais: basta importar este módulo uma vez (o pool e os testes importam).
 */
const { types } = pg;

const TIMESTAMPTZ = 1184;
const TIMESTAMP = 1114;
const DATE = 1082;
const DATE_ARRAY = 1182 as Parameters<typeof types.setTypeParser>[0];
const INT8 = 20;

/** "2031-12-01 13:00:00+00" (texto do Postgres) → "2031-12-01T13:00:00.000Z". Independe de outros conversores. */
export function timestamptzToIso(value: string): string {
  return new Date(value.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00")).toISOString();
}
types.setTypeParser(TIMESTAMPTZ, timestamptzToIso);
types.setTypeParser(TIMESTAMP, (value: string) => value);
types.setTypeParser(DATE, (value: string) => value);
types.setTypeParser(DATE_ARRAY, (value: string) =>
  value === "{}" ? [] : value.replace(/^\{|\}$/g, "").split(",").map((d) => d.replace(/"/g, "")),
);
types.setTypeParser(INT8, (value: string) => Number(value));

export const DB_TYPES_READY = true;
