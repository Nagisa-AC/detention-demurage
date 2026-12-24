import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { rulesPackage } from "./core-link";

const appSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const webRoot = path.resolve(appSrc, "..");

describe("dd-web boundary", () => {
  it("depends on dd-core and does not import dd-extract or the model SDK", () => {
    expect(rulesPackage).toBe("dd-core");
    const pkg = JSON.parse(fs.readFileSync(path.join(webRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.["dd-core"]).toBeDefined();
    expect(pkg.dependencies?.["dd-extract"]).toBeUndefined();
    expect(pkg.dependencies?.yaml).toBeUndefined();

    const sources = walk(appSrc).filter((file) => !file.endsWith(".test.ts"));
    const banned = sources.filter((file) => {
      const text = fs.readFileSync(file, "utf8");
      return (
        text.includes("dd-extract") ||
        text.includes("@anthropic-ai/sdk") ||
        text.includes("packages/extract") ||
        text.includes("dangerouslySetInnerHTML") ||
        text.includes("@react-pdf/renderer") ||
        text.includes("pdf-lib") ||
        (text.includes("pdfjs-dist") && !file.endsWith(`${path.sep}pdf-pane.tsx`) && !file.endsWith(`${path.sep}pdf-worker${path.sep}route.ts`))
      );
    });
    expect(banned).toEqual([]);
  });

  it("calls requireSession in every signed-in page, server action, and route handler", () => {
    const files = walk(path.join(appSrc, "app"));
    const rel = (file: string) => path.relative(path.join(appSrc, "app"), file).split(path.sep).join("/");
    const pages = files.filter((file) => file.endsWith("page.tsx") && file.includes(`${path.sep}(signed-in)${path.sep}`));
    expect(pages.map(rel).sort()).toEqual([
      "(signed-in)/containers/page.tsx",
      "(signed-in)/containers/resolve/page.tsx",
      "(signed-in)/customers/[customerId]/contracts/page.tsx",
      "(signed-in)/customers/[customerId]/dispute-contacts/page.tsx",
      "(signed-in)/customers/[customerId]/dispute-drafts/[invoiceId]/page.tsx",
      "(signed-in)/customers/[customerId]/dispute-drafts/page.tsx",
      "(signed-in)/customers/[customerId]/findings/[findingId]/page.tsx",
      "(signed-in)/customers/[customerId]/page.tsx",
      "(signed-in)/customers/[customerId]/representation/page.tsx",
      "(signed-in)/customers/[customerId]/settings/page.tsx",
      "(signed-in)/customers/[customerId]/trips/[tripId]/page.tsx",
      "(signed-in)/customers/page.tsx",
      "(signed-in)/design/page.tsx",
      "(signed-in)/disputes/page.tsx",
      "(signed-in)/firm/page.tsx",
      "(signed-in)/page.tsx",
      "(signed-in)/reads/[documentId]/page.tsx",
      "(signed-in)/review/[invoiceId]/page.tsx",
      "(signed-in)/review/manual/[documentId]/page.tsx",
      "(signed-in)/review/page.tsx",
      "(signed-in)/samples/[submissionId]/page.tsx",
      "(signed-in)/samples/page.tsx",
    ]);
    for (const file of pages) expect(fs.readFileSync(file, "utf8")).toContain("requireSession(");

    const layouts = files.filter((file) => file.endsWith("layout.tsx") && file.includes("(signed-in)"));
    expect(layouts.map(rel)).toEqual(["(signed-in)/layout.tsx"]);
    expect(fs.readFileSync(layouts[0] ?? "", "utf8")).toContain("requireSession(");

    const routes = files.filter((file) => file.endsWith("route.ts"));
    expect(routes.map(rel).sort()).toEqual([
      "api/dispute-correspondence/[customerId]/[id]/route.ts",
      "api/dispute-correspondence/confirm/route.ts",
      "api/evidence/[customerId]/[evidenceId]/route.ts",
      "api/evidence/confirm/route.ts",
      "api/evidence/route.ts",
      "api/pdf-worker/route.ts",
      "api/reports/[customerId]/[exportId]/route.ts",
      "api/representation-files/[customerId]/[kind]/[id]/route.ts",
      "api/representation-files/confirm/route.ts",
      "api/representation-files/route.ts",
      "api/review/[customerId]/documents/[documentId]/pdf/route.ts",
      "api/review/[customerId]/invoices/[invoiceId]/pdf/route.ts",
      "api/review/[customerId]/invoices/[invoiceId]/time/route.ts",
      "api/session/route.ts",
      "api/uploads/confirm/route.ts",
      "api/uploads/route.ts",
    ]);
    for (const file of routes) expect(fs.readFileSync(file, "utf8")).toContain("requireSession(");

    const actions = files.filter((file) => {
      if (file.includes(`${path.sep}sign-in${path.sep}`)) return false;
      return fs.readFileSync(file, "utf8").includes('"use server"');
    });
    expect(actions.map(rel).sort()).toEqual([
      "(signed-in)/account.ts",
      "(signed-in)/containers/resolve/actions.ts",
      "(signed-in)/customers/check-config-id.ts",
      "(signed-in)/customers/create-customer.ts",
      "(signed-in)/customers/dispute-contacts-actions.ts",
      "(signed-in)/customers/dispute-drafts-actions.ts",
      "(signed-in)/customers/dispute-package-actions.ts",
      "(signed-in)/customers/dispute-update-actions.ts",
      "(signed-in)/customers/export-report.ts",
      "(signed-in)/customers/finding-status-actions.ts",
      "(signed-in)/customers/publish-results.ts",
      "(signed-in)/customers/representation-actions.ts",
      "(signed-in)/customers/rerun-checks.ts",
      "(signed-in)/customers/save-real-documents.ts",
      "(signed-in)/customers/save-settings.ts",
      "(signed-in)/customers/trip-actions.ts",
      "(signed-in)/customers/unpaid-action.ts",
      "(signed-in)/disputes/sent-disputes-action.ts",
      "(signed-in)/firm/save-firm.ts",
      "(signed-in)/reads/close-actions.ts",
      "(signed-in)/reads/read-again-action.ts",
      "(signed-in)/review/actions.ts",
      "(signed-in)/review/manual/actions.ts",
      "(signed-in)/samples/sample-actions.ts",
      "(signed-in)/sign-out.ts",
    ]);
    for (const file of actions) expect(fs.readFileSync(file, "utf8")).toContain("requireSession(");

    const signIn = files.filter((file) => file.includes(`${path.sep}sign-in${path.sep}`));
    expect(signIn.some((file) => fs.readFileSync(file, "utf8").includes("requireSession("))).toBe(false);
    expect(files.some((file) => /sign-?up/i.test(path.basename(path.dirname(file))))).toBe(false);
  });

  it("pins functions to cle1", () => {
    const vercel = JSON.parse(fs.readFileSync(path.join(webRoot, "vercel.json"), "utf8")) as { regions?: string[] };
    expect(vercel.regions).toEqual(["cle1"]);
    const layout = fs.readFileSync(path.join(appSrc, "app/(signed-in)/layout.tsx"), "utf8");
    expect(layout).toContain('runtime = "nodejs"');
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
