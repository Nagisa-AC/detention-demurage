import type { SampleLinks } from "./sample-audit";

/**
 * Another way to reach us, shown when the form is switched off or has had too many requests.
 * The address and the booking link come from the deployment's settings. With neither set it shows nothing.
 */
export function SampleContact({ links }: { links: SampleLinks }) {
  if (links.email === null && links.book === null) return null;
  return (
    <p className="sample-contact">
      {links.email === null ? null : (
        <>
          Email <a href={`mailto:${links.email}`}>{links.email}</a>
        </>
      )}
      {links.email !== null && links.book !== null ? " or " : null}
      {links.book === null ? null : (
        <a href={links.book} target="_blank" rel="noopener noreferrer">
          {links.email === null ? "Book a call" : "book a call"}
        </a>
      )}
      .
    </p>
  );
}
