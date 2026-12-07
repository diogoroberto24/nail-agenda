import { NextResponse } from "next/server";
import { getAuth } from "@/lib/auth/server";

/** Conta autenticada, mas sem vínculo com um salão: encerra a sessão e volta ao login. */
export async function GET(request: Request) {
  const response = NextResponse.redirect(new URL("/login?erro=sem-acesso", request.url));
  try {
    // returnHeaders: o Better Auth devolve os cabeçalhos que apagam o cookie de sessão
    const { headers } = await getAuth().api.signOut({ headers: request.headers, returnHeaders: true });
    headers.getSetCookie().forEach((cookie) => response.headers.append("set-cookie", cookie));
  } catch {
    // sem sessão válida: já está fora
  }
  return response;
}
