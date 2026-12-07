import "server-only";
import { withCurrentUser } from "@/lib/db/current";
import * as q from "@/lib/queries/services";

/** Leituras de serviços em nome da profissional logada (o SQL fica em src/lib/queries/services.ts). */
export type { ServiceRow } from "@/lib/queries/services";

export const listServicesOf = (professionalId: string) => withCurrentUser((db) => q.listServicesOf(db, professionalId));
export const getService = (id: string) => withCurrentUser((db) => q.getService(db, id));
