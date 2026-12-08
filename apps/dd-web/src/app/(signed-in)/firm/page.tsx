import { readFirmProfile } from "../../../firm";
import { requireSession } from "../../../session";
import { shellFrame } from "../../../shell-frame";
import { StaffFrame } from "../../../staff-frame";
import { FirmView } from "./firm-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function FirmPage() {
  const session = await requireSession({ path: "/firm" });
  const frame = await shellFrame();
  const firm = await readFirmProfile();
  return (
    <StaffFrame session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <FirmView firm={firm} />
    </StaffFrame>
  );
}
