"use client";

import { useEffect } from "react";
import { forgetLists } from "./list-memory";

/** On the sign-in pages: nobody is signed in, so list filters saved in this tab are removed. Draws nothing. */
export function ForgetLists() {
  useEffect(() => forgetLists(), []);
  return null;
}
