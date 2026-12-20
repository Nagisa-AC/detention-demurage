/**
 * Reserved names that never receive mail (RFC 2606 and RFC 6761): .example, .test, .invalid, .localhost, and
 * example.com, example.net, example.org. A seed or test value uses them. A letter, report or reply-to must never.
 */
const RESERVED_TLDS = ["example", "test", "invalid", "localhost"] as const;
const RESERVED_DOMAINS = ["example.com", "example.net", "example.org"] as const;

/** True when the address's domain is a reserved placeholder name. Case and a trailing dot are ignored. */
export function isPlaceholderAddress(address: string): boolean {
  const at = address.lastIndexOf("@");
  const domain = (at >= 0 ? address.slice(at + 1) : address).trim().toLowerCase().replace(/\.$/, "");
  if (domain === "") return false;
  const labels = domain.split(".");
  const tld = labels[labels.length - 1] ?? "";
  if ((RESERVED_TLDS as readonly string[]).includes(tld)) return true;
  return RESERVED_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`));
}

/** Every email-like token in the text whose domain is a reserved placeholder name. */
export function placeholderAddressesIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/[^\s@<>()"',;:]+@[A-Za-z0-9.-]+/g)) {
    if (isPlaceholderAddress(match[0])) found.push(match[0]);
  }
  return found;
}
