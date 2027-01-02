"use server";

import { requireAccount } from "../auth/session";
import { loadSearchIndex } from "../model";
import type { SearchIndex } from "../records";

/**
 * What the search at the top of every page looks through: the signed-in customer's own invoices and
 * containers, read for the verified session by the same functions as the Invoices and Containers pages.
 * It takes no argument, so what someone types never leaves their browser: it is in no address and no log.
 */
export async function readSearchIndex(): Promise<SearchIndex | null> {
  const account = await requireAccount();
  try {
    return await loadSearchIndex(account);
  } catch {
    return null;
  }
}
