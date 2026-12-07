import "server-only";
import { cache } from "react";
import { headers } from "next/headers";
import { connection } from "next/server";
import { getAuth } from "@/lib/auth/server";
import { getPool } from "@/lib/db/pool";
import { withUser } from "@/lib/db/with-user";

export type CurrentProfessional = {
  userId: string;
  email: string | undefined;
  professionalId: string;
  salonId: string;
  displayName: string;
};

/**
 * Profissional logada, ou null se não houver sessão válida OU se a conta
 * existir mas não for membro/profissional ativa de um salão.
 *
 * É a verificação de autorização real (o proxy faz só uma checagem otimista do cookie).
 * Use em toda página, Server Action e rota que leia ou grave dados.
 */
export const getCurrentProfessional = cache(async (): Promise<CurrentProfessional | null> => {
  // a sessão é lida no pedido (cookies e hora atual): nunca na pré-renderização
  await connection();
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session) return null;
  const userId = session.user.id;

  // a RLS limita a consulta ao salão da usuária; filtramos pela própria linha
  const { rows } = await withUser(getPool(), userId, (db) =>
    db.query("select id, salon_id, display_name from public.professionals where user_id = $1 and active limit 1", [userId]),
  );
  const professional = rows[0];
  if (!professional) return null;

  return {
    userId,
    email: session.user.email,
    professionalId: professional.id,
    salonId: professional.salon_id,
    displayName: professional.display_name,
  };
});
