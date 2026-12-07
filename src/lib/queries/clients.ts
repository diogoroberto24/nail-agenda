import { birthdayPairsFor } from "@/lib/clients/birthday";
import { buildClientSearch, clientSearchSql } from "@/lib/clients/search";
import type { AppointmentStatus } from "@/lib/appointments/status";
import type { Queryable } from "@/lib/db/with-user";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value);

export type ClientRow = {
  id: string;
  full_name: string;
  phone: string;
  notes: string | null;
  archived_at: string | null;
  birth_day: number | null;
  birth_month: number | null;
  birth_year: number | null;
};

const CLIENT_COLUMNS = "id, full_name, phone, notes, archived_at, birth_day, birth_month, birth_year";

const byName = <T extends { full_name: string }>(rows: T[]) =>
  // ordena em JS para respeitar acentos e maiúsculas do português
  rows.sort((a, b) => a.full_name.localeCompare(b.full_name, "pt-BR", { sensitivity: "base" }));

/**
 * Lista clientes do salão (a RLS já restringe ao salão da usuária).
 * Busca por nome ou telefone. `archived: true` mostra só as arquivadas.
 */
export async function listClients(db: Queryable, { q, archived }: { q?: string; archived?: boolean }): Promise<ClientRow[]> {
  const search = buildClientSearch(q ?? "");
    const params: unknown[] = [];
  let where = archived ? "archived_at is not null" : "archived_at is null";
  if (search) {
    params.push(search.namePattern, search.phonePattern);
    where += ` and ${clientSearchSql({ name: "full_name", phone: "phone" }, 1)}`;
  }
  const { rows } = await db.query(`select ${CLIENT_COLUMNS} from public.clients where ${where} limit 500`, params);
  return byName(rows as ClientRow[]);
}

export async function getClient(db: Queryable, id: string): Promise<ClientRow | null> {
  if (!isUuid(id)) return null;
    const { rows } = await db.query(`select ${CLIENT_COLUMNS} from public.clients where id = $1`, [id]);
  return (rows[0] as ClientRow | undefined) ?? null;
}

/** Cadastros existentes com o mesmo telefone (inclui arquivados). */
export async function findClientsByPhone(db: Queryable, phone: string, excludeId?: string): Promise<{ id: string; full_name: string; archived_at: string | null }[]> {
  const exclude = excludeId && isUuid(excludeId) ? excludeId : null;
  const { rows } = await db.query(
    "select id, full_name, archived_at from public.clients where phone = $1 and ($2::uuid is null or id <> $2) limit 5",
    [phone, exclude],
  );
  return rows;
}

export type ClientHistoryItem = {
  id: string;
  start_at: string;
  status: AppointmentStatus;
  price_at_booking: string | number;
  duration_minutes_at_booking: number;
  recurrence_id: string | null;
  professionals: { display_name: string } | null;
  services: { name: string } | null;
};

/** Histórico em ordem cronológica (mais recente primeiro). Inclui cancelados: o histórico guarda tudo. */
export async function getClientHistory(db: Queryable, clientId: string): Promise<ClientHistoryItem[]> {
  if (!isUuid(clientId)) return [];
    const { rows } = await db.query(
    `select a.id, a.start_at, a.status, a.price_at_booking, a.duration_minutes_at_booking, a.recurrence_id,
            case when p.id is null then null else json_build_object('display_name', p.display_name) end as professionals,
            case when s.id is null then null else json_build_object('name', s.name) end as services
     from public.appointments a
     left join public.professionals p on p.id = a.professional_id
     left join public.services s on s.id = a.service_id
     where a.client_id = $1
     order by a.start_at desc
     limit 200`,
    [clientId],
  );
  return rows as ClientHistoryItem[];
}

export type BirthdayClient = { id: string; full_name: string; phone: string; birth_year: number | null };

/**
 * Clientes ativas que fazem aniversário hoje (todas as do salão: o cadastro é compartilhado).
 * Em 28/02 de ano não bissexto inclui quem faz aniversário em 29/02.
 */
export async function listBirthdaysToday(db: Queryable, today: string): Promise<BirthdayClient[]> {
  const pairs = birthdayPairsFor(today);
    const { rows } = await db.query(
    `select c.id, c.full_name, c.phone, c.birth_year
     from public.clients c
     join unnest($1::int[], $2::int[]) as d(day, month) on c.birth_day = d.day and c.birth_month = d.month
     where c.archived_at is null
     limit 100`,
    [pairs.map((p) => p.day), pairs.map((p) => p.month)],
  );
  return byName(rows as BirthdayClient[]);
}
