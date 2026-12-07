import "server-only";
import { withCurrentUser } from "@/lib/db/current";
import * as q from "@/lib/queries/clients";

/** Leituras de clientes em nome da profissional logada (o SQL fica em src/lib/queries/clients.ts). */
export { isUuid } from "@/lib/queries/clients";
export type { BirthdayClient, ClientHistoryItem, ClientRow } from "@/lib/queries/clients";

export const listClients = (filter: { q?: string; archived?: boolean }) => withCurrentUser((db) => q.listClients(db, filter));
export const getClient = (id: string) => withCurrentUser((db) => q.getClient(db, id));
export const findClientsByPhone = (phone: string, excludeId?: string) => withCurrentUser((db) => q.findClientsByPhone(db, phone, excludeId));
export const getClientHistory = (clientId: string) => withCurrentUser((db) => q.getClientHistory(db, clientId));
export const listBirthdaysToday = (today: string) => withCurrentUser((db) => q.listBirthdaysToday(db, today));
