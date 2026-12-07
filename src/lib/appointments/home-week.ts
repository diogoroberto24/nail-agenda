import { addDays, startOfWeek, zonedDateTimeToUtc } from "@/lib/timezone";

/**
 * Na tela Início, os atendimentos gerados por uma RECORRÊNCIA só entram se forem da semana atual
 * (segunda a domingo); os 6 meses reservados à frente não enchem a lista nem o contador de pendências.
 * Atendimentos avulsos não mudam.
 */

/** Primeiro instante DEPOIS da semana atual (segunda 00:00 da semana seguinte), no fuso do salão. */
export function weekEndUtc(today: string): Date {
  return zonedDateTimeToUtc(addDays(startOfWeek(today, 1), 7), "00:00");
}

/**
 * Trecho SQL (para depois de um "and"): atendimento avulso, ou de recorrência que começa antes do fim da semana.
 * `n` é o número do parâmetro com o instante de fim da semana; `alias` é o prefixo da tabela (ex.: "a.").
 */
export function recurrenceWeekSql(n: number, alias = ""): string {
  return `(${alias}recurrence_id is null or ${alias}start_at < $${n})`;
}
