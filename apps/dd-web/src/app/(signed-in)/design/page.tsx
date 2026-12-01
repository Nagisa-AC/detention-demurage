import type { Metadata } from "next";
import { Gallery } from "ui";
import { tidemarkFontClass } from "ui/fonts";
import { requireSession } from "../../../session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata: Metadata = { title: "Design kit" };

/** Signed-in review of the kit. The current staff shell stays off this page. */
export default async function DesignKitPage() {
  await requireSession({ path: "/design" });
  return (
    <main className={tidemarkFontClass}>
      <Gallery />
    </main>
  );
}
