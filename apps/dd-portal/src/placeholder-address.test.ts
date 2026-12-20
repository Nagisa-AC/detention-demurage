import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { placeholderAddressesIn } from "dd-core/placeholder-address";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import SignInPage from "./app/sign-in/page";
import { sampleLinks } from "./sample-audit";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Every source file a customer or prospect can see: the portal, its data package and the marketing site. Tests are left out. */
const CUSTOMER_FACING = ["apps/dd-portal/src", "packages/portal/src", "apps/dd-site/src"];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) return sources(file);
    if (!/\.(tsx?|css|html|md)$/.test(name) || /\.test\.tsx?$/.test(name)) return [];
    return [file];
  });
}

describe("placeholder addresses in the portal", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("leaves no placeholder address or old brand name in any customer-facing source", () => {
    const found: string[] = [];
    for (const root of CUSTOMER_FACING) {
      for (const file of sources(path.join(repo, root))) {
        const text = readFileSync(file, "utf8");
        const where = path.relative(repo, file);
        for (const address of placeholderAddressesIn(text)) found.push(`${where}: ${address}`);
        if (/tidemark\.example/i.test(text)) found.push(`${where}: tidemark.example`);
        if (text.includes("Tidemark Recovery")) found.push(`${where}: Tidemark Recovery`);
      }
    }
    expect(found).toEqual([]);
  });

  it("links Contact us on the sign-in page to the configured audits address, and shows © Tidemark", async () => {
    vi.stubEnv("SAMPLE_AUDIT_FROM", "audits@tidemarkaudit.com");
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('href="mailto:audits@tidemarkaudit.com"');
    expect(html).toContain("Contact us");
    expect(html).toContain("© Tidemark");
    expect(html).not.toContain("Tidemark Recovery");
    expect(placeholderAddressesIn(html)).toEqual([]);
  });

  it("shows no contact link when the address is missing or a placeholder", async () => {
    for (const value of ["", "disputes@tidemark.example", "ops@example.com"]) {
      vi.stubEnv("SAMPLE_AUDIT_FROM", value);
      expect(sampleLinks(process.env).email).toBeNull();
      const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({}) }));
      expect(html).not.toContain("mailto:");
      expect(html).toContain("No account? Accounts come with a Tidemark engagement.");
      expect(placeholderAddressesIn(html)).toEqual([]);
    }
  });
});
