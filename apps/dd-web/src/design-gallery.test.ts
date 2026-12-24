import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

describe("design gallery", () => {
  it("is a signed-in page and does not use the current shell", () => {
    const page = readFileSync(path.join(src, "app/(signed-in)/design/page.tsx"), "utf8");
    expect(page).toContain("requireSession");
    expect(page).toContain('from "ui"');
    expect(page).toContain('from "ui/fonts"');
    expect(page).not.toContain("Shell");
  });

  it("is, with the reskinned staff pages and the staff frame, the only staff code that imports the kit", () => {
    const importers = sourceFiles(src).filter((file) => /from ["']ui["'/]/.test(readFileSync(file, "utf8")));
    expect(importers.map((file) => path.relative(src, file)).sort()).toEqual([
      "app/(signed-in)/containers/containers-view.tsx",
      "app/(signed-in)/containers/resolve/resolve-view.tsx",
      "app/(signed-in)/customers/[customerId]/findings/[findingId]/page.tsx",
      "app/(signed-in)/customers/add-customer-form.tsx",
      "app/(signed-in)/customers/contract-terms-view.tsx",
      "app/(signed-in)/customers/customer-view.tsx",
      "app/(signed-in)/customers/customers-view.tsx",
      "app/(signed-in)/customers/dispute-contacts-forms.tsx",
      "app/(signed-in)/customers/dispute-contacts-view.tsx",
      "app/(signed-in)/customers/dispute-correspondence-forms.tsx",
      "app/(signed-in)/customers/dispute-correspondence-view.tsx",
      "app/(signed-in)/customers/dispute-draft-preview-view.tsx",
      "app/(signed-in)/customers/dispute-drafts-view.tsx",
      "app/(signed-in)/customers/dispute-package-forms.tsx",
      "app/(signed-in)/customers/dispute-packages-view.tsx",
      "app/(signed-in)/customers/dispute-update-forms.tsx",
      "app/(signed-in)/customers/findings-table.tsx",
      "app/(signed-in)/customers/real-documents-form.tsx",
      "app/(signed-in)/customers/report-flow.tsx",
      "app/(signed-in)/customers/representation-forms.tsx",
      "app/(signed-in)/customers/representation-view.tsx",
      "app/(signed-in)/customers/rerun-form.tsx",
      "app/(signed-in)/customers/settings-form.tsx",
      "app/(signed-in)/customers/settings-view.tsx",
      "app/(signed-in)/design/page.tsx",
      "app/(signed-in)/disputes/disputes-view.tsx",
      "app/(signed-in)/disputes/sent-disputes-list.tsx",
      "app/(signed-in)/expired-sample.tsx",
      "app/(signed-in)/firm/firm-form.tsx",
      "app/(signed-in)/firm/firm-view.tsx",
      "app/(signed-in)/reads/[documentId]/page.tsx",
      "app/(signed-in)/reads/close-form.tsx",
      "app/(signed-in)/reads/closure-panel.tsx",
      "app/(signed-in)/reads/read-failure.tsx",
      "app/(signed-in)/review/aside-panel.tsx",
      "app/(signed-in)/review/decision-bar.tsx",
      "app/(signed-in)/review/manual/manual-closed.tsx",
      "app/(signed-in)/review/manual/manual-entry-view.tsx",
      "app/(signed-in)/review/queue-view.tsx",
      "app/(signed-in)/review/review-forms.tsx",
      "app/(signed-in)/review/review-screen.tsx",
      "app/(signed-in)/samples/sample-conversion.tsx",
    "app/(signed-in)/samples/sample-decision-form.tsx",
      "app/(signed-in)/samples/sample-report-share.tsx",
      "app/(signed-in)/samples/samples-view.tsx",
      "app/layout.tsx",
      "app/sign-in/form.tsx",
      "staff-frame.tsx",
      "staff-theme.ts",
    ]);
  });
});

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    if (entry === "design-gallery.test.ts") continue;
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) found.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry)) found.push(full);
  }
  return found;
}
