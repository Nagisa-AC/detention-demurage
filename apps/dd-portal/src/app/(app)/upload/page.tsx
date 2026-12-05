import { withPortalUploads } from "portal";
import { requireAccount } from "../../../auth/session";
import { UploadView, toUploadRow } from "../../../upload-view";
import { PageError } from "../../../views";

export const dynamic = "force-dynamic";

export default async function UploadPage() {
  const account = await requireAccount();
  try {
    const { accepts, rows } = await withPortalUploads(account, async (uploads) => ({
      accepts: await uploads.accepts(),
      rows: await uploads.list(),
    }));
    return <UploadView accepts={accepts} rows={rows.map(toUploadRow)} />;
  } catch {
    return <PageError />;
  }
}
