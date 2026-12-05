/** One month as calendar cells, Monday first. `null` cells pad the first week. Dates are UTC. */
export type DayCell = { day: number; weekend: boolean } | null;

export function monthCells(year: number, monthIndex: number): DayCell[] {
  const first = new Date(Date.UTC(year, monthIndex, 1));
  const length = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const lead = (first.getUTCDay() + 6) % 7;
  const days = Array.from({ length }, (_, index) => {
    const weekday = new Date(Date.UTC(year, monthIndex, index + 1)).getUTCDay();
    return { day: index + 1, weekend: weekday === 0 || weekday === 6 };
  });
  return [...Array.from({ length: lead }, () => null), ...days];
}

/** "Thu Dec 3" */
export function shortDate(year: number, monthIndex: number, day: number): string {
  return new Date(Date.UTC(year, monthIndex, day)).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).replace(",", "");
}

export function monthTitle(year: number, monthIndex: number): string {
  return new Date(Date.UTC(year, monthIndex, 1)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}
