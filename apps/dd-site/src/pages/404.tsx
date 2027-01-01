import { NotFoundPage } from "../chrome";
import { cx, Finish, Kicker, Pill } from "../inner/parts";
import s from "../inner/inner.module.css";

export const config = { unstable_runtimeJS: false };

export default function NotFound() {
  return (
    <NotFoundPage className={cx(s.tm, s.notFound)}>
      <Finish>
        <Kicker>Not found</Kicker>
        <h1>We can’t find that page.</h1>
        <p>The page may have moved.</p>
        <Pill href="/">Go to the home page</Pill>
      </Finish>
    </NotFoundPage>
  );
}
