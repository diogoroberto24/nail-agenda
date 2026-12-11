/**
 * Regras de datas da recorrência de atendimentos. Tudo em "data local do salão" (YYYY-MM-DD) e horário local
 * (HH:mm); só na hora de gravar é que vira instante UTC. Sem dependência de banco: testável por inteiro.
 */
import { overlapsBusy, type BusyInterval } from "@/lib/appointments/slots";
import { addDays, isValidDateString, weekdayOf, zonedDateTimeToUtc } from "@/lib/timezone";

export type Frequency = "weekly" | "monthly" | "every_days";

/** Semanal: de quantas em quantas semanas (1 = toda semana). */
export const MAX_INTERVAL_WEEKS = 4;

/** Até quantos meses à frente os atendimentos são gerados. */
export const HORIZON_MONTHS = 6;
/** Trava de segurança: nenhuma geração passa disso (a cada 1 dia por 6 meses dá ~184). */
export const MAX_OCCURRENCES = 400;

export type RecurrenceRule = {
  frequency: Frequency;
  /** só para "a cada X dias" (1 a 365) */
  intervalDays: number | null;
  /** só para semanal: 1 = toda semana, 2 = a cada 2 semanas... (nas outras é sempre 1) */
  intervalWeeks: number;
  /** data do primeiro atendimento */
  startDate: string;
  /** vazio = sem fim (segue sendo reposta até o horizonte) */
  endDate: string | null;
  /** datas que não devem gerar atendimento */
  skippedDates: readonly string[];
};

const pad = (n: number) => String(n).padStart(2, "0");

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Soma meses mantendo o dia; se o mês não tem esse dia, usa o último ("31/01" + 1 mês → "28/02"). */
export function addMonthsClamped(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const total = y * 12 + (m - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  return `${year}-${pad(month)}-${pad(Math.min(d, daysInMonth(year, month)))}`;
}

/** Último dia em que se geram atendimentos: hoje + 6 meses. */
export function horizonEnd(today: string): string {
  return addMonthsClamped(today, HORIZON_MONTHS);
}

/** A n-ésima ocorrência (n = 0 é a data de início). A mensal parte SEMPRE do dia de início, sem "derivar". */
export function nthOccurrence(rule: Pick<RecurrenceRule, "frequency" | "intervalDays" | "intervalWeeks" | "startDate">, n: number): string {
  switch (rule.frequency) {
    case "weekly":
      return addDays(rule.startDate, 7 * (rule.intervalWeeks || 1) * n);
    case "every_days":
      return addDays(rule.startDate, (rule.intervalDays ?? 1) * n);
    case "monthly":
      return addMonthsClamped(rule.startDate, n);
  }
}

/**
 * Atendimentos da regra em [from, until], em ordem, sem os pulados e respeitando o fim da regra, cada um com a
 * sua posição na série (`n`: 0 é o primeiro atendimento). A posição conta também as datas puladas, então a
 * alternância de serviços não "escorrega" quando uma semana é pulada.
 * `from` permite repor só o que falta (a partir de hoje); a contagem sempre parte da data de início.
 */
export function occurrencesWithIndex(rule: RecurrenceRule, range: { from: string; until: string }): { date: string; n: number }[] {
  if (rule.frequency === "every_days" && (!rule.intervalDays || rule.intervalDays < 1)) return [];
  if (rule.frequency === "weekly" && !(rule.intervalWeeks >= 1)) return [];
  const last = rule.endDate && rule.endDate < range.until ? rule.endDate : range.until;
  const skipped = new Set(rule.skippedDates);
  const out: { date: string; n: number }[] = [];
  for (let n = 0; n < MAX_OCCURRENCES * 4; n++) {
    const date = nthOccurrence(rule, n);
    if (date > last) break;
    if (date >= range.from && !skipped.has(date)) {
      out.push({ date, n });
      if (out.length >= MAX_OCCURRENCES) break;
    }
  }
  return out;
}

/** Só as datas (ver occurrencesWithIndex). */
export function occurrenceDates(rule: RecurrenceRule, range: { from: string; until: string }): string[] {
  return occurrencesWithIndex(rule, range).map((o) => o.date);
}

/** Com dois serviços alternados: o 1º, 3º, 5º... atendimento usa o principal; o 2º, 4º... usa o alternado. */
export const usesAltService = (n: number) => n % 2 === 1;

export type PlannedOccurrence = {
  date: string;
  time: string;
  startAt: string;
  endAt: string;
  /** já existe atendimento da profissional que cruza este horário */
  conflict: boolean;
  /** usa o serviço alternado (só quando a recorrência alterna dois serviços) */
  alt: boolean;
};

/**
 * Datas já com início/fim em UTC e a marca de conflito, para a tela de conferência antes de criar.
 * `altDurationMinutes`: duração do serviço alternado (só quando a recorrência alterna dois serviços).
 */
export function planOccurrences(
  rule: RecurrenceRule,
  time: string,
  durationMinutes: number,
  busy: BusyInterval[],
  range: { from: string; until: string },
  altDurationMinutes: number | null = null,
): PlannedOccurrence[] {
  return occurrencesWithIndex(rule, range).map(({ date, n }) => {
    const alt = altDurationMinutes !== null && usesAltService(n);
    const minutes = alt ? (altDurationMinutes as number) : durationMinutes;
    const start = zonedDateTimeToUtc(date, time);
    const end = new Date(start.getTime() + minutes * 60_000);
    return { date, time, startAt: start.toISOString(), endAt: end.toISOString(), conflict: overlapsBusy(date, time, minutes, busy), alt };
  });
}

const WEEKDAYS = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];

/** "Toda terça-feira", "A cada 2 semanas, na terça-feira", "Todo dia 15", "A cada 10 dias" (ficha e detalhe). */
export function describeRule(rule: Pick<RecurrenceRule, "frequency" | "intervalDays" | "intervalWeeks" | "startDate">): string {
  switch (rule.frequency) {
    case "weekly": {
      const day = WEEKDAYS[weekdayOf(rule.startDate)];
      const feminine = day !== "sábado" && day !== "domingo";
      const weeks = rule.intervalWeeks || 1;
      if (weeks > 1) return `A cada ${weeks} semanas, ${feminine ? "na" : "no"} ${day}`;
      return `${feminine ? "Toda" : "Todo"} ${day}`;
    }
    case "monthly": {
      const day = Number(rule.startDate.slice(8));
      return day >= 29 ? `Todo mês, no dia ${day} (ou no último dia)` : `Todo dia ${day}`;
    }
    case "every_days": {
      const n = rule.intervalDays ?? 1;
      return n === 1 ? "Todos os dias" : `A cada ${n} dias`;
    }
  }
}

/** Regra válida para criar? (datas existem, X entre 1 e 365 só em "a cada X dias", fim depois do início) */
export function isRuleValid(rule: Pick<RecurrenceRule, "frequency" | "intervalDays" | "intervalWeeks" | "startDate" | "endDate">): boolean {
  if (!isValidDateString(rule.startDate)) return false;
  if (!Number.isInteger(rule.intervalWeeks) || rule.intervalWeeks < 1 || rule.intervalWeeks > MAX_INTERVAL_WEEKS) return false;
  if (rule.frequency !== "weekly" && rule.intervalWeeks !== 1) return false;
  if (rule.endDate !== null && (!isValidDateString(rule.endDate) || rule.endDate < rule.startDate)) return false;
  if (rule.frequency === "every_days") return Number.isInteger(rule.intervalDays) && (rule.intervalDays as number) >= 1 && (rule.intervalDays as number) <= 365;
  return rule.intervalDays === null;
}
