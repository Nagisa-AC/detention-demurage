import { withSampleDb } from "portal/sample-db";
import { sesSampleMailer } from "portal/sample-mail";
import { sampleStore } from "portal/sample-store";
import type { SampleDeps } from "./sample-audit";

/** What the three public routes run with in a deployment. No cookies, no session, no customer. */
export function sampleDeps(): SampleDeps {
  return {
    env: process.env,
    db: withSampleDb,
    store: sampleStore,
    mailer: () => sesSampleMailer(process.env),
  };
}
