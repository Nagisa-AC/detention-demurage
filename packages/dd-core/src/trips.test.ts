import { describe, expect, it } from "vitest";
import {
  blKey,
  containerKey,
  planAllocations,
  type AllocatedSpan,
  type PendingLine,
  type ShipmentRow,
  type TripRow,
} from "./trips.js";

const CONTAINER = "SLLU0000027";

function line(patch: Partial<PendingLine> & Pick<PendingLine, "id" | "invoiceId" | "from" | "to">): PendingLine {
  return {
    containerKey: containerKey(CONTAINER),
    blKey: null,
    blText: null,
    blPage: null,
    portText: null,
    portPage: null,
    ...patch,
  };
}

function withBl(id: string, invoiceId: string, bl: string, from: string, to: string): PendingLine {
  return line({
    id,
    invoiceId,
    from,
    to,
    blKey: blKey(bl),
    blText: bl,
    blPage: 1,
    portText: "Newark",
    portPage: 1,
  });
}

describe("planAllocations", () => {
  it("makes two trips when the same container is on two bills of lading", () => {
    const plan = planAllocations(
      [],
      [],
      [],
      [
        withBl("a", "inv-a", "MAEU1", "2026-01-01", "2026-01-10"),
        withBl("b", "inv-b", "MAEU2", "2026-01-01", "2026-01-10"),
      ],
    );
    expect(plan.queue).toEqual([]);
    expect(plan.trips).toHaveLength(2);
    expect(new Set(plan.allocations.map((row) => row.tripId)).size).toBe(2);
    expect(plan.shipments.map((row) => row.blText).sort()).toEqual(["MAEU1", "MAEU2"]);
    expect(plan.shipments.every((row) => row.portText === "Newark")).toBe(true);
  });

  it("puts demurrage and detention on one trip when the dates do not overlap", () => {
    const plan = planAllocations(
      [],
      [],
      [],
      [
        withBl("dem", "inv-a", "MAEU1", "2026-01-01", "2026-01-05"),
        withBl("det", "inv-a", "MAEU1", "2026-06-01", "2026-06-05"),
      ],
    );
    expect(plan.queue).toEqual([]);
    expect(plan.trips).toHaveLength(1);
    expect(plan.allocations).toHaveLength(2);
    expect(plan.allocations[0]?.tripId).toBe(plan.allocations[1]?.tripId);
  });

  it("suggests the one trip whose dates overlap when there is no bill of lading", () => {
    const shipments: ShipmentRow[] = [{ id: "ship-1", blKey: null, sourceInvoiceId: "inv-a" }];
    const trips: TripRow[] = [{ id: "trip-1", shipmentId: "ship-1", containerKey: containerKey(CONTAINER) }];
    const spans: AllocatedSpan[] = [{ lineId: "kept", tripId: "trip-1", from: "2026-01-01", to: "2026-01-10" }];
    const plan = planAllocations(shipments, trips, spans, [
      line({ id: "next", invoiceId: "inv-b", from: "2026-01-05", to: "2026-01-08" }),
    ]);
    expect(plan.shipments).toEqual([]);
    expect(plan.trips).toEqual([]);
    expect(plan.queue).toEqual([]);
    expect(plan.allocations).toEqual([{ lineId: "next", tripId: "trip-1" }]);
  });

  it("leaves a line for the queue when two trips overlap it", () => {
    const shipments: ShipmentRow[] = [
      { id: "ship-1", blKey: null, sourceInvoiceId: "inv-a" },
      { id: "ship-2", blKey: null, sourceInvoiceId: "inv-b" },
    ];
    const trips: TripRow[] = [
      { id: "trip-1", shipmentId: "ship-1", containerKey: containerKey(CONTAINER) },
      { id: "trip-2", shipmentId: "ship-2", containerKey: containerKey(CONTAINER) },
    ];
    const spans: AllocatedSpan[] = [
      { lineId: "jan", tripId: "trip-1", from: "2026-01-01", to: "2026-01-10" },
      { lineId: "mar", tripId: "trip-2", from: "2026-03-01", to: "2026-03-10" },
    ];
    const plan = planAllocations(shipments, trips, spans, [
      line({ id: "span", invoiceId: "inv-c", from: "2026-01-08", to: "2026-03-05" }),
    ]);
    expect(plan.allocations).toEqual([]);
    expect(plan.shipments).toEqual([]);
    expect(plan.queue).toEqual(["span"]);
  });

  it("does not merge two no-B/L trips through a third line that overlaps both", () => {
    const plan = planAllocations(
      [],
      [],
      [],
      [
        line({ id: "jan", invoiceId: "inv-a", from: "2026-01-01", to: "2026-01-10" }),
        line({ id: "mar", invoiceId: "inv-b", from: "2026-03-01", to: "2026-03-10" }),
        line({ id: "span", invoiceId: "inv-c", from: "2026-01-08", to: "2026-03-05" }),
      ],
    );
    expect(plan.queue).toEqual(["span"]);
    expect(plan.trips).toHaveLength(2);
    expect(plan.allocations.map((row) => row.lineId).sort()).toEqual(["jan", "mar"]);
    expect(new Set(plan.allocations.map((row) => row.tripId)).size).toBe(2);
  });

  it("suggests one trip when two no-B/L invoices overlap and nothing else does", () => {
    const plan = planAllocations(
      [],
      [],
      [],
      [
        line({ id: "early", invoiceId: "inv-a", from: "2026-01-01", to: "2026-01-10" }),
        line({ id: "later", invoiceId: "inv-b", from: "2026-01-05", to: "2026-01-08" }),
      ],
    );
    expect(plan.queue).toEqual([]);
    expect(plan.trips).toHaveLength(1);
    expect(plan.shipments).toHaveLength(1);
    expect(plan.shipments[0]?.blText).toBeNull();
    expect(plan.shipments[0]?.sourceInvoiceId).toBe("inv-a");
    expect(new Set(plan.allocations.map((row) => row.tripId)).size).toBe(1);
  });

  it("starts a new shipment when nothing overlaps", () => {
    const shipments: ShipmentRow[] = [{ id: "ship-1", blKey: null, sourceInvoiceId: "inv-a" }];
    const trips: TripRow[] = [{ id: "trip-1", shipmentId: "ship-1", containerKey: containerKey(CONTAINER) }];
    const spans: AllocatedSpan[] = [{ lineId: "kept", tripId: "trip-1", from: "2026-01-01", to: "2026-01-05" }];
    const plan = planAllocations(shipments, trips, spans, [
      line({ id: "june", invoiceId: "inv-b", from: "2026-06-01", to: "2026-06-05" }),
    ]);
    expect(plan.queue).toEqual([]);
    expect(plan.shipments).toHaveLength(1);
    expect(plan.shipments[0]?.sourceInvoiceId).toBe("inv-b");
    expect(plan.trips).toHaveLength(1);
    expect(plan.allocations[0]?.tripId).toBe(plan.trips[0]?.id);
  });

  it("adds nothing once every line is already allocated", () => {
    const first = planAllocations([], [], [], [withBl("a", "inv-a", "MAEU1", "2026-01-01", "2026-01-04")]);
    const tripId = first.trips[0]?.id;
    const shipmentId = first.shipments[0]?.id;
    if (tripId === undefined || shipmentId === undefined) throw new Error("missing plan");
    const second = planAllocations(
      [{ id: shipmentId, blKey: blKey("MAEU1"), sourceInvoiceId: "inv-a" }],
      [{ id: tripId, shipmentId, containerKey: containerKey(CONTAINER) }],
      [{ lineId: "a", tripId, from: "2026-01-01", to: "2026-01-04" }],
      [],
    );
    expect(second).toEqual({ shipments: [], trips: [], allocations: [], queue: [] });
  });

  it("matches a later charge on the same bill of lading without using the dates", () => {
    const plan = planAllocations(
      [{ id: "ship-1", blKey: blKey("MAEU1"), sourceInvoiceId: "inv-a" }],
      [{ id: "trip-1", shipmentId: "ship-1", containerKey: containerKey(CONTAINER) }],
      [{ lineId: "dem", tripId: "trip-1", from: "2026-01-01", to: "2026-01-05" }],
      [withBl("det", "inv-b", "maeu1", "2026-06-01", "2026-06-05")],
    );
    expect(plan.trips).toEqual([]);
    expect(plan.queue).toEqual([]);
    expect(plan.allocations).toEqual([{ lineId: "det", tripId: "trip-1" }]);
  });
});
