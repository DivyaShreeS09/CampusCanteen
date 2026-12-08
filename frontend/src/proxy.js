import { NextResponse } from "next/server";

/**
 * Convenience redirect for signed-out visitors. It only checks that a session
 * cookie exists — the API verifies the session and role on every request.
 */
export function proxy(request) {
  const { pathname } = request.nextUrl;
  const signedIn = request.cookies.has("__Host-sc_session") || request.cookies.has("sc_session");
  if (signedIn) return NextResponse.next();

  const login = new URL("/login", request.url);
  if (pathname.startsWith("/staff") || pathname.startsWith("/admin")) login.searchParams.set("role", "staff");
  login.searchParams.set("next", pathname);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: ["/staff/:path*", "/admin/:path*", "/orders/:path*", "/pay/:path*", "/account"],
};
