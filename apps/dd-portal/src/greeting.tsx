"use client";

import { useEffect, useState } from "react";
import { greetingAt } from "./records";

/** The server's greeting for its own idea of the hour, corrected to the reader's clock once the page is open. */
export function Greeting({ initial }: { initial: string }) {
  const [text, setText] = useState(initial);
  useEffect(() => setText(greetingAt(new Date().getHours())), []);
  return <>{text}</>;
}
