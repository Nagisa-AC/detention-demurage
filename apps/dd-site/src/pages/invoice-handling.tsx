import { Hero, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

/**
 * Each statement must stay true of the code and infrastructure. The PR that added this page lists the file
 * that proves each one. The deletion text matches /privacy word for word.
 */
const items = [
  {
    term: "Use",
    body: "We use your invoices only to prepare your sample audit or, if you’re a customer, to audit your charges and dispute the ones you don’t owe.",
  },
  {
    term: "Sharing",
    body: "We never sell your invoices. We share them only with the carrier, when we dispute a charge on a customer’s behalf, and with the providers that run Tidemark for us: Amazon Web Services stores the files, Neon hosts our database, Vercel runs our websites, and Anthropic’s AI model reads the invoice pages.",
  },
  {
    term: "Storage",
    body: "Invoice files are stored on Amazon Web Services (AWS), encrypted at rest.",
  },
  {
    term: "Access",
    body: "Only people on the Tidemark team can open the files you send. Customers can also see their own audit results in their account.",
  },
  {
    term: "Deletion",
    body: "We delete sample audit files, and the data we read from them, after about 30 days unless you become a customer. To recognize repeat requests, we keep your company name, contact name, email address and file names for 12 months.",
  },
];

export default function InvoiceHandling() {
  return (
    <SitePage path="/invoice-handling">
      <Hero dark={false} eyebrow="Your invoices" title="How we handle your invoices." lede="What we do with the invoices you send, who sees them, and when we delete them." />
      <section className={`${s.sec} ${s.white}`}>
        <dl className={`${s.prose} ${s.handling}`}>
          {items.map((item) => (
            <div key={item.term}>
              <dt>{item.term}</dt>
              <dd>{item.body}</dd>
            </div>
          ))}
        </dl>
        <p className={`${s.ink2} ${s.links} ${s.mt28}`}>
          See also our <a href="/privacy">privacy page</a>.
        </p>
      </section>
    </SitePage>
  );
}
