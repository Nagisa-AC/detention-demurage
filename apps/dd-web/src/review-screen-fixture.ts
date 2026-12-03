import type { ScreenModel } from "./review-screen-model";

/** A screen model with nothing open, for render tests. */
export function emptyScreenModel(overrides: Partial<ScreenModel> = {}): ScreenModel {
  return {
    reviewRevision: "0",
    pages: [1],
    acknowledged: [],
    canReview: true,
    headers: [],
    elements: {},
    lines: [],
    pieces: [],
    dismissed: [],
    removed: [],
    conflicts: [],
    blockers: [],
    blockerItems: [],
    liveLineIds: [],
    carrierUnconfirmed: false,
    ...overrides,
  };
}
