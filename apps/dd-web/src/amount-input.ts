/**
 * Turns an amount staff typed into the two-decimal form the money checks require.
 * `350` becomes `350.00` and `350.5` becomes `350.50`. Nothing else is guessed: a negative number,
 * more than two decimals, a thousands separator, a currency sign or a blank is refused with a plain message.
 * The strict two-decimal check in dd-core still runs on the result.
 */
export type AmountInput = { ok: true; amount: string } | { ok: false; message: string };

const PLAIN = /^(\d+)(?:\.(\d{1,2}))?$/;

export function normalizeAmount(input: string): AmountInput {
  const text = input.trim();
  if (text === "") return { ok: false, message: "Enter an amount, for example 125.00." };
  if (text.startsWith("-")) return { ok: false, message: "An amount cannot be negative." };
  if (/[,\s']/.test(text)) return { ok: false, message: "Enter the amount without commas or spaces, for example 1250.00." };
  if (/^\d+\.\d{3,}$/.test(text)) return { ok: false, message: "An amount has at most two decimal places." };
  const match = PLAIN.exec(text);
  if (match === null) return { ok: false, message: "Enter an amount in numbers only, for example 125.00." };
  const whole = (match[1] ?? "").replace(/^0+(?=\d)/, "");
  const cents = (match[2] ?? "").padEnd(2, "0");
  return { ok: true, amount: `${whole}.${cents}` };
}
