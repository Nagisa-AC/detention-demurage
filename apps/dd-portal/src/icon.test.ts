import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { ICON_PATH, isPublicPath } from "./auth/gate";
import { ID_COOKIE, REFRESH_COOKIE } from "./auth/cookies";

const refresh = vi.hoisted(() => vi.fn(async () => null));
vi.mock("./auth/cognito", () => ({ refreshTokens: refresh }));
const { middleware } = await import("./middleware");

describe("the tab icon", () => {
  it("is public at exactly /icon.svg", () => {
    expect(ICON_PATH).toBe("/icon.svg");
    expect(isPublicPath("/icon.svg")).toBe(true);
    for (const closed of ["/icon.svg/", "/icon.svg/x", "/icon.svgx", "/icon", "/icon.png", "/Icon.svg", "/x/icon.svg", "/apple-icon.png"]) {
      expect(isPublicPath(closed), closed).toBe(false);
    }
  });

  it("is served to a signed-out browser instead of a redirect to sign-in", async () => {
    // Next links the icon as /icon.svg?<hash>; the query does not change the path.
    for (const url of ["http://portal.test/icon.svg", "http://portal.test/icon.svg?b1f2c3d4e5f6a7b8"]) {
      const response = await middleware(new NextRequest(url));
      expect(response.status, url).toBe(200);
      expect(response.headers.get("x-middleware-next"), url).toBe("1");
      expect(response.headers.get("location"), url).toBeNull();
      expect(response.headers.get("set-cookie"), url).toBeNull();
    }
  });

  it("does not read, refresh or clear a session cookie", async () => {
    refresh.mockClear();
    const request = new NextRequest("http://portal.test/icon.svg");
    request.cookies.set(ID_COOKIE, "not-a-valid-token");
    request.cookies.set(REFRESH_COOKIE, "a-refresh-token");
    const response = await middleware(request);
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("still sends a signed-out browser to sign-in one character away", async () => {
    for (const page of ["/icon.svgx", "/icon.svg/x", "/icon"]) {
      const response = await middleware(new NextRequest(`http://portal.test${page}`));
      expect(response.status, page).toBe(307);
      expect(response.headers.get("location"), page).toBe("http://portal.test/sign-in");
    }
  });
});
