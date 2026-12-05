import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { unsignedRedirect } from "./auth/gate";
import { middleware } from "./middleware";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("portal boundary", () => {
  it("does not import the staff app, the owner database, or the staff role", () => {
    const files = walk(path.join(appRoot, "src")).filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx"));
    const packageJson = fs.readFileSync(path.join(appRoot, "package.json"), "utf8");
    expect(packageJson).not.toContain("dd-web");
    expect(packageJson).not.toContain("@aws-sdk");
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const relative = path.relative(appRoot, file);
      expect(text, relative).not.toMatch(/from ["'][^"']*dd-web/);
      expect(text, relative).not.toContain("dd_app");
      expect(text.replaceAll("PORTAL_DATABASE_URL", ""), relative).not.toContain("DATABASE_URL");
      expect(text, relative).not.toContain("AWS_ACCESS_KEY");
      expect(text, relative).not.toContain("AWS_SECRET");
      expect(text, relative).not.toContain("@aws-sdk");
    }
  });

  it("keeps the database out of client components", () => {
    const clients = walk(path.join(appRoot, "src")).filter((file) => /^["']use client["']/.test(fs.readFileSync(file, "utf8")));
    expect(clients.map((file) => path.relative(appRoot, file))).toContain("src/report-viewer.tsx");
    for (const file of clients) {
      const text = fs.readFileSync(file, "utf8");
      expect(text, path.relative(appRoot, file)).not.toMatch(/from ["'](portal(\/[a-z-]+)?|pg|\.\/reports|\.\/model)["']/);
    }
  });

  it("sends every unsigned page to sign-in", async () => {
    for (const page of ["/", "/invoices", "/invoices/SYN-1003", "/reports", "/passkey"]) {
      expect(unsignedRedirect(page, false), page).toBe("/sign-in");
      const response = await middleware(new NextRequest(`http://portal.test${page}`));
      expect(response.status, page).toBe(307);
      expect(response.headers.get("location"), page).toBe("http://portal.test/sign-in");
    }
    expect(unsignedRedirect("/sign-in", false)).toBeNull();
    expect(unsignedRedirect("/sign-in/code", false)).toBeNull();
    expect(unsignedRedirect("/", true)).toBeNull();
    const signIn = await middleware(new NextRequest("http://portal.test/sign-in"));
    expect(signIn.status).toBe(200);
  });

  it("answers 401 to a signed-out report download in either format, with no redirect", async () => {
    for (const format of ["pdf", "csv", "pdf&view=1"]) {
      const response = await middleware(new NextRequest(`http://portal.test/api/reports/TMR-2026-001?format=${format}`));
      expect(response.status, format).toBe(401);
      expect(response.headers.get("location"), format).toBeNull();
      expect(response.headers.get("cache-control"), format).toBe("private, no-store");
    }
  });

  it("answers 401 to a signed-out upload sign, confirm or remove, and sends the upload page to sign-in", async () => {
    for (const route of ["/api/uploads", "/api/uploads/confirm", "/api/uploads/remove"]) {
      const response = await middleware(new NextRequest(`http://portal.test${route}`, { method: "POST", body: "{}" }));
      expect(response.status, route).toBe(401);
      expect(response.headers.get("location"), route).toBeNull();
    }
    const page = await middleware(new NextRequest("http://portal.test/upload"));
    expect(page.status).toBe(307);
    expect(page.headers.get("location")).toBe("http://portal.test/sign-in");
  });

  it("keeps the upload S3 calls in the portal package: sign a POST, head, and a five-byte read under uploads/", () => {
    const store = fs.readFileSync(path.join(appRoot, "../../packages/portal/src/upload-store.ts"), "utf8");
    expect(store).toContain("createPresignedPost");
    expect(store).toContain('Range: "bytes=0-4"');
    expect(store).not.toMatch(/PutObjectCommand|DeleteObject|ListObjects|CopyObject|getSignedUrl/);
    expect(store).not.toContain("documents/");
    // The kit's drop area holds state; without the directive, every server page that imports "ui" fails to build.
    expect(fs.readFileSync(path.join(appRoot, "../../packages/ui/src/drop-zone.tsx"), "utf8").startsWith('"use client";')).toBe(true);
    const routes = ["src/uploads.ts", "src/app/api/uploads/route.ts", "src/app/api/uploads/confirm/route.ts", "src/app/api/uploads/remove/route.ts"];
    for (const route of routes) {
      const text = fs.readFileSync(path.join(appRoot, route), "utf8");
      expect(text, route).not.toMatch(/transformToByteArray|arrayBuffer\(|\.blob\(\)/);
      // Remove never deletes from S3: the portal key has no delete permission, and the 7-day lifecycle removes the object.
      expect(text, route).not.toMatch(/DeleteObject|DeleteObjects/);
    }
    // The browser form imports the limits without the AWS SDK.
    expect(fs.readFileSync(path.join(appRoot, "../../packages/portal/src/upload-limits.ts"), "utf8")).not.toContain("@aws-sdk");
  });

  it("answers 401 to a signed-out request for the PDF viewer's worker", async () => {
    const response = await middleware(new NextRequest("http://portal.test/api/pdf-worker"));
    expect(response.status).toBe(401);
  });

  it("keeps the S3 read in the portal package, report keys only, and never sends a URL", () => {
    const store = fs.readFileSync(path.join(appRoot, "../../packages/portal/src/report-store.ts"), "utf8");
    expect(store).toContain("GetObjectCommand");
    expect(store).not.toMatch(/PutObject|DeleteObject|ListObjects|CopyObject|getSignedUrl|presign/i);
    expect(store).toContain(`key.startsWith("reports/")`);
    const portalPackage = fs.readFileSync(path.join(appRoot, "../../packages/portal/package.json"), "utf8");
    expect(portalPackage).not.toContain("s3-request-presigner");
    const reports = fs.readFileSync(path.join(appRoot, "src/reports.ts"), "utf8");
    expect(reports).not.toMatch(/amazonaws|presign|getSignedUrl|location/i);
    // Streamed, never buffered: Vercel caps a buffered function response at 4.5 MB.
    expect(store).toContain("transformToWebStream()");
    for (const source of [store, reports]) {
      expect(source).not.toMatch(/transformToByteArray|transformToString|arrayBuffer\(|Buffer\.from|\.blob\(\)|\.text\(\)/);
    }
  });

  it("keeps the error page free of internal details", () => {
    const errorPage = fs.readFileSync(path.join(appRoot, "src/app/error.tsx"), "utf8");
    const globalError = fs.readFileSync(path.join(appRoot, "src/app/global-error.tsx"), "utf8");
    for (const source of [errorPage, globalError]) {
      expect(source).not.toContain("error.message");
      expect(source).not.toContain("error.digest");
      expect(source).not.toContain("stack");
    }
  });
});

function walk(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) found.push(full);
  }
  return found;
}
