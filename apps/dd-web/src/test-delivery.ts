import type { DeliveryInput } from "./delivery-input";

/** A delivery record for tests that send a finding: every send now carries one. */
export const TEST_DELIVERY: DeliveryInput = {
  channel: "email",
  recipient: "disputes@sample-line.example",
  sentOn: "2026-01-02",
  reference: "Dispute of SYN-1008",
};
