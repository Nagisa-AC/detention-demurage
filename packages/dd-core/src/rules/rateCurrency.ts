/**
 * Rate text is free-form even when it isn't usable as a tier. Check the whole field before
 * allowing billed rates. These patterns also run in the read-only PostgreSQL rollout query.
 * A captured code must match the invoice. A fixed symbol or name allows the currencies listed.
 */
const codes = (
  "AED AFN AMD AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CVE CZK "
  + "DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS "
  + "KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD "
  + "OMR PAB PGK PHP PKR PLN PYG QAR RMB RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND "
  + "TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWL"
).replaceAll(" ", "|");

// These codes also occur as ordinary English words. Require a currency label, a parenthesized
// code or a monetary amount. "for all 5 days" and "try 2 days at $250" are not such labels.
const words = "(ALL|TOP|TRY|CUP|PEN|MAD|GEL)";
const dollars = "USD CAD AUD NZD HKD SGD TWD MXN";

// Use only syntax common to JavaScript and PostgreSQL ARE, on uppercase text. No word
// boundaries (codes can touch digits). Keep aliases separate from the generic dollar sign.
export const rateCurrencyRules: readonly (readonly [RegExp, string | null])[] = [
  [new RegExp(`(?<![A-Z])(${codes})(?![A-Z])`, "g"), null],
  [new RegExp(`(?:[(] *|(?:CURRENCY|CCY|RATES? IN|PER DAY IN|PRICED IN|BILLED IN) *[:=]? *)${words}(?= *[):,;./0-9]| *$)`, "g"), null],
  [new RegExp(`[0-9] *${words}(?= *(?:PER |/|A )DAY|$|[),;])`, "g"), null],
  [new RegExp(`(?<![A-Z])${words} *(?=: *[0-9]|[0-9]+(?:[.,][0-9]+)+|[0-9]+ *(?:(?:PER|/|A ) *DAY|$))`, "g"), null],
  [/(?<![A-Z])(?:US|U[.]S[.]|USA|UNITED STATES) *(?:[$]|DOLLARS?(?![A-Z]))/, "USD"],
  [/(?<![A-Z])(?:C[$]|CA *[$]|CANADIAN DOLLARS?(?![A-Z]))/, "CAD"],
  [/(?<![A-Z])(?:HK *[$]|HONG KONG DOLLARS?(?![A-Z]))/, "HKD"],
  [/(?<![A-Z])(?:A[$]|AU *[$]|AUSTRALIAN DOLLARS?(?![A-Z]))/, "AUD"],
  [/(?<![A-Z])(?:NZ *[$]|NEW ZEALAND DOLLARS?(?![A-Z]))/, "NZD"],
  [/(?<![A-Z])(?:SG?[$]|SINGAPORE DOLLARS?(?![A-Z]))/, "SGD"],
  [/(?<![A-Z])(?:NT *[$]|TAIWAN DOLLARS?(?![A-Z]))/, "TWD"],
  [/(?<![A-Z])(?:MX *[$]|MEXICAN PESOS?(?![A-Z]))/, "MXN"],
  [/(?<![A-Z])R[$]/, "BRL"],
  [/(?<![A-Z])PESOS?(?![A-Z])/, "MXN PHP ARS CLP COP CUP DOP UYU"],
  [/(?<![A-Z])DOLLARS?(?![A-Z])|(?<![A-Z])[$]/, dollars],
  [/€|(?<![A-Z])EUROS?(?![A-Z])/, "EUR"],
  [/£|(?<![A-Z])(?:POUNDS?|STERLING)(?![A-Z])/, "GBP"],
  [/[¥￥]/, "JPY CNY RMB"],
  [/(?<![A-Z])YEN(?![A-Z])/, "JPY"],
  [/(?<![A-Z])(?:YUAN|RENMINBI)(?![A-Z])/, "CNY RMB"],
  [/₹|(?<![A-Z])RUPEES?(?![A-Z])/, "INR"],
  [/₩|(?<![A-Z])WON(?![A-Z])/, "KRW"],
  [/₱/, "PHP"],
  [/(?<![A-Z])SWISS FRANCS?(?![A-Z])/, "CHF"],
];

export function rateCurrencyConflict(text: string, currency: string): boolean {
  const value = text.toUpperCase().replace(/\s+/g, " ");
  return rateCurrencyRules.some(([pattern, allowed]) => {
    if (allowed !== null) return !allowed.split(" ").includes(currency) && pattern.test(value);
    for (const match of value.matchAll(pattern)) {
      if (match[1] !== currency) return true;
    }
    return false;
  });
}
