import Head from "next/head";
import { Hero } from "../chrome";

export const config = { unstable_runtimeJS: false };

export default function NotFound() {
  return (
    <>
      <Head><title>Page not found · Tidemark</title><meta name="robots" content="noindex" /></Head>
      <Hero dark={false} eyebrow="Not found" title="We can’t find that page." lede="The page may have moved." />
      <p style={{ padding: "0 72px 80px" }}><a href="/" style={{ textDecoration: "underline" }}>Go to the home page</a></p>
    </>
  );
}
