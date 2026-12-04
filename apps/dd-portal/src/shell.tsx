"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Header, type HeaderLink } from "ui";
import { signOut } from "./app/sign-out-action";
import { ThemeToggle } from "./theme-toggle";
import type { ThemeName } from "./theme";

/** Only pages that exist. Containers, Check before pay, Disputes, Recovered and Protect are not built yet. */
export const NAV = [
  { href: "/", label: "Overview" },
  { href: "/invoices", label: "Invoices" },
  { href: "/reports", label: "Reports" },
  { href: "/upload", label: "Upload" },
] as const;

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
  return (
    <Header
      links={navLinks(path)}
      linkComponent={Link}
      userName={company}
      signOutAction={signOut}
      extra={
        <>
          {email === null ? null : <span className="header-email">{email}</span>}
          <ThemeToggle theme={theme} />
        </>
      }
    />
  );
}
