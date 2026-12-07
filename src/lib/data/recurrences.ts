import "server-only";
import { withCurrentUser } from "@/lib/db/current";
import * as q from "@/lib/queries/recurrences";

/** Leituras de recorrências em nome da profissional logada (o SQL fica em src/lib/queries/recurrences.ts). */
export type { RecurrenceItem, SeriesOccurrence } from "@/lib/queries/recurrences";

export const listActiveRecurrencesOfClient = (clientId: string) => withCurrentUser((db) => q.listActiveRecurrencesOfClient(db, clientId));
export const getRecurrence = (id: string) => withCurrentUser((db) => q.getRecurrence(db, id));
export const listClientIdsWithActiveRecurrence = () => withCurrentUser((db) => q.listClientIdsWithActiveRecurrence(db));
export const listUpcomingOccurrences = (recurrenceId: string, now: Date, limit?: number) =>
  withCurrentUser((db) => q.listUpcomingOccurrences(db, recurrenceId, now, limit));
