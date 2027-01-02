import { NextResponse, type NextRequest } from "next/server";
import { verifyPortalIdToken } from "portal/verify";
import { refreshTokens, type CognitoTokens } from "./auth/cognito";
import { ID_COOKIE, ACCESS_COOKIE, LIST_COOKIE, REFRESH_COOKIE, sessionCookieOptions } from "./auth/cookies";
import { isApiPath, isPublicPath, unsignedRedirect } from "./auth/gate";

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const pathname = request.nextUrl.pathname;
  // Before anything touches a cookie: a public request passes through with its cookies as they came.
  if (isPublicPath(pathname)) return NextResponse.next();
  const idToken = request.cookies.get(ID_COOKIE)?.value ?? null;
  const refresh = request.cookies.get(REFRESH_COOKIE)?.value ?? null;
  const verified = idToken === null ? null : await verifyPortalIdToken(idToken);

  if (verified === null && refresh !== null && pathname !== "/sign-out") {
    const next = await refreshTokens(refresh);
    if (next) {
      const redirected = NextResponse.redirect(request.nextUrl);
      write(redirected, next);
      // An ordinary token refresh is the same session: its list cookie lives as long as the refresh token.
      const lists = request.cookies.get(LIST_COOKIE)?.value ?? "";
      if (lists !== "") redirected.cookies.set(LIST_COOKIE, lists, sessionCookieOptions(MONTH));
      return redirected;
    }
  }

  const signedIn = verified !== null;
  if (!signedIn && isApiPath(pathname)) {
    const refused = new NextResponse(null, { status: 401, headers: { "cache-control": "private, no-store" } });
    clear(refused);
    return refused;
  }
  const target = unsignedRedirect(pathname, signedIn);
  if (target !== null) {
    const redirected = NextResponse.redirect(new URL(target, request.url));
    if (!signedIn) clear(redirected);
    return redirected;
  }
  const response = NextResponse.next();
  if (!signedIn) clear(response);
  // A session from before this cookie existed gets one now. It is random and names nobody.
  else if ((request.cookies.get(LIST_COOKIE)?.value ?? "") === "") response.cookies.set(LIST_COOKIE, listValue(), sessionCookieOptions(MONTH));
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};

function write(response: NextResponse, tokens: CognitoTokens): void {
  response.cookies.set(ID_COOKIE, tokens.idToken, sessionCookieOptions(tokens.expiresIn));
  response.cookies.set(ACCESS_COOKIE, tokens.accessToken, sessionCookieOptions(tokens.expiresIn));
  response.cookies.set(REFRESH_COOKIE, tokens.refreshToken, sessionCookieOptions(MONTH));
}

function clear(response: NextResponse): void {
  const gone = sessionCookieOptions(0);
  response.cookies.set(ID_COOKIE, "", gone);
  response.cookies.set(ACCESS_COOKIE, "", gone);
  response.cookies.set(REFRESH_COOKIE, "", gone);
  response.cookies.set(LIST_COOKIE, "", gone);
}

const MONTH = 60 * 60 * 24 * 30;

function listValue(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
