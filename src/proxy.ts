import { NextResponse, type NextRequest } from "next/server";
import { getSessionCookie } from "better-auth/cookies";

/** Rotas acessíveis sem login. */
const PUBLIC_PATHS = ["/login", "/cadastro"];

/**
 * Verificação OTIMISTA de acesso (só olha se existe o cookie de sessão): sem cookie → /login; com cookie em
 * /login ou /cadastro → /. A autorização de verdade acontece no servidor, em cada página e ação
 * (getCurrentProfessional, em src/lib/auth/session.ts), que confere a sessão no banco.
 */
export function proxy(request: NextRequest) {
  const hasSession = Boolean(getSessionCookie(request));
  const isPublic = PUBLIC_PATHS.includes(request.nextUrl.pathname);

  if (!hasSession && !isPublic) return NextResponse.redirect(new URL("/login", request.url));
  if (hasSession && isPublic) return NextResponse.redirect(new URL("/", request.url));
  return NextResponse.next();
}

export const config = {
  // ignora arquivos estáticos e internos do Next
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|json|txt|xml|webmanifest)$).*)"],
};
