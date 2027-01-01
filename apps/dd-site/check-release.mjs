// Runs after `next build` (package.json "build"). A production build fails if a built page shows a feature
// that is off in features.ts as available. Rules: src/release.ts. Node strips the TypeScript types.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { features } = await import("./features.ts");
const { routes } = await import("./src/seo.ts");
const { availabilityProblems, blindSpots } = await import("./src/release.ts");

const pages = routes.map((route) => {
  const file = path.join(here, ".next/server/pages", `${route.path === "/" ? "index" : route.path.slice(1)}.html`);
  // Fail closed: every page must have been built as static HTML.
  if (!existsSync(file)) throw new Error(`Release check: ${route.path} was not built as static HTML (${file}).`);
  return { route: route.path, html: readFileSync(file, "utf8") };
});

// Also prove the check against these pages: each feature that is on must be caught if it were switched off.
const problems = [...availabilityProblems(pages, features, process.env.BOOK_CALL_URL ?? ""), ...blindSpots(pages, features, process.env.BOOK_CALL_URL ?? "")];
if (problems.length === 0) {
  console.log(`Release check: ${pages.length} pages, no unbuilt feature shown as available.`);
} else if (process.env.VERCEL_ENV === "production") {
  console.error(`Production build refused:\n- ${problems.join("\n- ")}`);
  process.exit(1);
} else {
  console.warn(`Release check (blocks production only):\n- ${problems.join("\n- ")}`);
}
