import { SitePage } from "../chrome";
import { cx, Intro } from "../inner/parts";
import { deletionPolicy } from "../inner/deletion";
import s from "../inner/inner.module.css";

export const config = { unstable_runtimeJS: false };

const practices = [
  { term: "Use", detail: "We use your invoices only to prepare your sample audit or, if you’re a customer, to audit your charges and dispute the ones you don’t owe." },
  { term: "Sharing", detail: "We never sell your invoices. We share them only with the carrier, when we dispute a charge on a customer’s behalf, and with the providers that run Tidemark for us: Amazon Web Services stores the files, Neon hosts our database, Vercel runs our websites, and Anthropic’s AI model reads the invoice pages." },
  { term: "Storage", detail: "Invoice files are stored on Amazon Web Services (AWS), encrypted at rest. If you email us an invoice, it also stays in our Google mailbox." },
  { term: "Access", detail: "Only people on the Tidemark team can open the files you send. Customers can also see their own audit results in their account." },
  { term: "Deletion", detail: deletionPolicy },
];

export default function InvoiceHandling() {
  return (
    <SitePage path="/invoice-handling" className={s.tm}>
      <Intro kicker="Your invoices" title="How we handle your invoices.">What we do with the invoices you send, who sees them, and when we delete them.</Intro>
      <div className={cx(s.wrap, s.policy)}>
        <section>
          <dl>{practices.map((item) => <div key={item.term}><dt>{item.term}</dt><dd>{item.detail}</dd></div>)}</dl>
          <p>See also our <a href="/privacy">privacy page</a>.</p>
        </section>
      </div>
    </SitePage>
  );
}
