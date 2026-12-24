import type { Client } from "pg";

/**
 * Day records for findings a test stages itself: the days of the finding's own stored lines, adding up to the
 * amount the test chose. R3 takes the amount off the first days; R5 lists the first days at the billed rate.
 * Null when no days can add up to that amount, which the database then refuses, as it should.
 */
export async function testDayAmounts(owner: Client, statusId: string, amount: string): Promise<string | null> {
  const found = await owner.query<{ rule: string; day: string; cents: number }>(
    `SELECT s.rule, to_char(d, 'YYYY-MM-DD') AS day, (l.rate * 100)::int AS cents
     FROM "FindingStatus" s
     JOIN "ChargeLine" l ON l.invoice_id = s.invoice_id AND l.retired = false AND l.line_id = ANY (string_to_array(s.line_key, '|'))
     CROSS JOIN LATERAL generate_series(l.charged_from::timestamp, l.charged_to::timestamp, interval '1 day') d
     WHERE s.id = $1 AND s.rule IN ('R3', 'R5')
     ORDER BY d`,
    [statusId],
  );
  let left = Math.round(Number(amount) * 100);
  const days: { day: string; amount: string }[] = [];
  for (const row of found.rows) {
    const taken = Math.min(left, row.cents);
    if (row.rule === "R5") {
      if (left === 0) break;
      days.push({ day: row.day, amount: money(row.cents) });
    } else {
      days.push({ day: row.day, amount: money(row.cents - taken) });
    }
    left -= taken;
  }
  return days.length === 0 || left !== 0 ? null : JSON.stringify(days);
}

function money(cents: number): string {
  return (cents / 100).toFixed(2);
}
