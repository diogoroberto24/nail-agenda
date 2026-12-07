import "server-only";
import { withCurrentUser } from "@/lib/db/current";
import * as q from "@/lib/queries/appointments";

/** Leituras de atendimentos em nome da profissional logada (o SQL fica em src/lib/queries/appointments.ts). */
export type { AppointmentItem } from "@/lib/queries/appointments";

export const listAppointmentsInRange = (from: Date, to: Date) => withCurrentUser((db) => q.listAppointmentsInRange(db, from, to));
export const getAppointment = (id: string) => withCurrentUser((db) => q.getAppointment(db, id));
export const searchActiveClients = (text: string, limit?: number) => withCurrentUser((db) => q.searchActiveClients(db, text, limit));
export const listUpcomingAppointments = (now: Date, professionalId?: string, limit?: number, recurringUntil?: Date) =>
  withCurrentUser((db) => q.listUpcomingAppointments(db, now, professionalId, limit, recurringUntil));
export const countPendingConfirmations = (from: Date, professionalId?: string, recurringUntil?: Date) =>
  withCurrentUser((db) => q.countPendingConfirmations(db, from, professionalId, recurringUntil));
export const listRecentClients = (professionalId: string, limit?: number) => withCurrentUser((db) => q.listRecentClients(db, professionalId, limit));
export const listBusyIntervals = (professionalId: string, from: Date, to: Date) => withCurrentUser((db) => q.listBusyIntervals(db, professionalId, from, to));
