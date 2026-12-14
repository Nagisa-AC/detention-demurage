import { requireAccount } from "../../../../auth/session";
import { ContainerRecordView, MissingContainer } from "../../../../containers-view";
import { loadContainer } from "../../../../model";
import { PageError } from "../../../../views";

export default async function ContainerPage({ params }: { params: Promise<{ container: string }> }) {
  const account = await requireAccount();
  const container = decodeURIComponent((await params).container).slice(0, 40);
  let record: Awaited<ReturnType<typeof loadContainer>>;
  try {
    record = await loadContainer(account, container);
  } catch {
    return <PageError />;
  }
  return record === null ? <MissingContainer /> : <ContainerRecordView record={record} />;
}
