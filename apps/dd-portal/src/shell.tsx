"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Header, type HeaderLink } from "ui";
import { signOut } from "./app/sign-out-action";
import { ThemeToggle } from "./theme-toggle";
import type { ThemeName } from "./theme";

/** Only pages that exist. Check before pay, Recovered and Protect are not built yet. */
export const NAV = [
  { href: "/", label: "Overview" },
  { href: "/containers", label: "Containers" },
  { href: "/invoices", label: "Invoices" },
  { href: "/disputes", label: "Disputes" },
  { href: "/reports", label: "Reports" },
  { href: "/upload", label: "Upload" },
] as const;

/** P15 puts Account in the user menu at the top right, not in the main nav. */
export const ACCOUNT_HREF = "/account";

/** On a phone, Upload stays in the bar beside the menu, one tap away. */
export const UPLOAD_HREF = "/upload";

export function navLinks(path: string): HeaderLink[] {
  return NAV.map((item) => ({
    href: item.href,
    label: item.label,
    current: item.href === "/" ? path === "/" : path === item.href || path.startsWith(`${item.href}/`),
  }));
}

export function Shell({
  company,
  email,
  theme,
}: {
  company: string;
  email: string | null;
  theme: ThemeName;
}) {
  const path = usePathname();
  const links = navLinks(path);
  const current = path === ACCOUNT_HREF ? "Account" : links.find((link) => link.current)?.label;
  return (
    <Header
      links={links}
      linkComponent={Link}
      menu
      menuLabel={current === undefined ? undefined : <MenuLabel current={current} />}
      pinned={
        <Link href={UPLOAD_HREF} className="header-upload" aria-current={path === UPLOAD_HREF ? "page" : undefined}>
          Upload
        </Link>
      }
      userName={company}
      signOutAction={signOut}
      extra={
        <>
          {email === null ? null : <span className="header-email">{email}</span>}
          <Link href={ACCOUNT_HREF} className="header-account" aria-current={path === ACCOUNT_HREF ? "page" : undefined}>
            Account
          </Link>
          <ThemeToggle theme={theme} />
        </>
      }
    />
  );
}

/** On a phone the menu button names the page you're on; a screen reader also hears that it is the menu. */
function MenuLabel({ current }: { current: string }) {
  return (
    <>
      <span className="sr-only">Menu, current page: </span>
      {current}
    </>
  );
}
