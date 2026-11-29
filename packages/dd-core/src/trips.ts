import { isUnreadable } from "./normalize/dates.js";
import { parseContainer } from "./normalize/container.js";

/**
 * A charge line joins a container trip.
 * A bill of lading matches on the B/L and the container number, whatever the dates,
 * because demurrage and detention on one trip do not overlap.
 * With no bill of lading, a line matches a trip only when the charge dates overlap.
 * One candidate is suggested. Two or more are left for the matching queue.
 * None starts a new shipment and trip, still suggested. Nothing here confirms a link.
 * No-B/L shipments are not folded together. A line may be suggested onto an existing trip.
 */

export function blText(text: string): string | null {
  const collapsed = text.trim().replace(/\s+/g, " ");
  return collapsed === "" ? null : collapsed;
}

/** Uppercase, with the spaces collapsed, so "maeu 123" and "MAEU 123" are one bill of lading. */
export function blKey(text: string): string | null {
  const shown = blText(text);
  return shown === null ? null : shown.toUpperCase();
}

/** The ISO number when it parses. Otherwise the printed characters, so two unreadable lines can still meet. */
export function containerKey(text: string): string {
  const parsed = parseContainer(text);
  if (!isUnreadable(parsed)) return parsed;
  return text.trim().toUpperCase().replace(/[\s-]/g, "");
}

export type ShipmentRow = {
  id: string;
  blKey: string | null;
  sourceInvoiceId: string;
};

export type TripRow = {
  id: string;
  shipmentId: string;
  containerKey: string;
};

export type AllocatedSpan = {
  lineId: string;
  tripId: string;
  from: string;
  to: string;
};

export type PendingLine = {
  id: string;
  invoiceId: string;
  containerKey: string;
  from: string;
  to: string;
  blKey: string | null;
  blText: string | null;
  blPage: number | null;
  portText: string | null;
  portPage: number | null;
};

export type PlannedShipment = {
  id: string;
  blText: string | null;
  blPage: number | null;
  sourceInvoiceId: string;
  portText: string | null;
  portPage: number | null;
};

export type PlannedTrip = {
  id: string;
  shipmentId: string;
  containerKey: string;
};

export type PlannedAllocation = {
  lineId: string;
  tripId: string;
};

export type AllocationPlan = {
  shipments: PlannedShipment[];
  trips: PlannedTrip[];
  allocations: PlannedAllocation[];
  queue: string[];
};

type Group = {
  blKey: string | null;
  invoiceId: string;
  containerKey: string;
  lines: PendingLine[];
};

export function planAllocations(
  shipmentsIn: readonly ShipmentRow[],
  tripsIn: readonly TripRow[],
  spansIn: readonly AllocatedSpan[],
  pending: readonly PendingLine[],
): AllocationPlan {
  const shipments: ShipmentRow[] = shipmentsIn.map((row) => ({ ...row }));
  const trips: TripRow[] = tripsIn.map((row) => ({ ...row }));
  const spans: AllocatedSpan[] = spansIn.map((row) => ({ ...row }));
  const plan: AllocationPlan = { shipments: [], trips: [], allocations: [], queue: [] };
  let nextId = 0;
  const fresh = (prefix: string) => {
    nextId += 1;
    return `${prefix}:${nextId}`;
  };

  const groups = groupLines(pending);
  const blGroups = groups.filter((group) => group.blKey !== null).sort(compareGroups);
  const openGroups = groups.filter((group) => group.blKey === null).sort(compareGroups);

  for (const group of blGroups) placeBlGroup(group);
  resolveOpenGroups(openGroups);
  plan.queue.sort();
  return plan;

  function placeBlGroup(group: Group): void {
    const bl = group.blKey;
    if (bl === null) return;
    const candidates = trips.filter(
      (trip) => trip.containerKey === group.containerKey && shipmentOf(trip.shipmentId)?.blKey === bl,
    );
    if (candidates.length > 1) {
      plan.queue.push(...group.lines.map((line) => line.id));
      return;
    }
    if (candidates.length === 1) {
      const trip = candidates[0];
      if (trip !== undefined) allocate(group, trip.id);
      return;
    }
    const homes = shipments.filter((shipment) => shipment.blKey === bl);
    if (homes.length > 1) {
      plan.queue.push(...group.lines.map((line) => line.id));
      return;
    }
    const home = homes[0] ?? createShipment(group, bl);
    const trip = createTrip(home.id, group.containerKey);
    allocate(group, trip.id);
  }

  function resolveOpenGroups(initial: readonly Group[]): void {
    const open = [...initial];
    let guard = 0;
    while (open.length > 0) {
      guard += 1;
      if (guard > initial.length * initial.length + 4) {
        throw new Error("Container matching did not settle.");
      }
      const queuedNow = open.filter((group) => liveCandidates(group, open).length >= 2);
      if (queuedNow.length > 0) {
        for (const group of queuedNow) sidelined(open, group);
        continue;
      }
      const freshGroups = open.filter((group) => liveCandidates(group, open).length === 0);
      if (freshGroups.length > 0) {
        for (const group of freshGroups) {
          const home = noBlHome(group.invoiceId);
          const trip = createTrip(home.id, group.containerKey);
          allocate(group, trip.id);
          remove(open, group);
        }
        continue;
      }
      const attached = open.filter((group) => {
        const pendingHits = overlappingGroups(group, open);
        const tripsHit = overlappingTrips(group);
        return tripsHit.length === 1 && pendingHits.length === 0;
      });
      if (attached.length > 0) {
        for (const group of attached) {
          const trip = overlappingTrips(group)[0];
          if (trip === undefined) continue;
          allocate(group, trip.id);
          remove(open, group);
        }
        continue;
      }
      const pair = mutualPair(open);
      if (pair === null) {
        for (const group of [...open]) sidelined(open, group);
        break;
      }
      const [earlier, later] = pair;
      const home = noBlHome(earlier.invoiceId);
      const trip = createTrip(home.id, earlier.containerKey);
      allocate(earlier, trip.id);
      allocate(later, trip.id);
      remove(open, earlier);
      remove(open, later);
    }
  }

  function liveCandidates(group: Group, open: readonly Group[]): (TripRow | Group)[] {
    return [...overlappingTrips(group), ...overlappingGroups(group, open)];
  }

  function overlappingTrips(group: Group): TripRow[] {
    return trips.filter(
      (trip) => trip.containerKey === group.containerKey && spans.some((span) => span.tripId === trip.id && lineOverlaps(group, span)),
    );
  }

  function overlappingGroups(group: Group, open: readonly Group[]): Group[] {
    return open.filter((other) => other !== group && other.containerKey === group.containerKey && groupsOverlap(group, other));
  }

  function mutualPair(open: readonly Group[]): [Group, Group] | null {
    const pairs: [Group, Group][] = [];
    const seen = new Set<Group>();
    for (const group of open) {
      if (seen.has(group)) continue;
      const pendingHits = overlappingGroups(group, open);
      const tripsHit = overlappingTrips(group);
      if (tripsHit.length > 0 || pendingHits.length !== 1) continue;
      const other = pendingHits[0];
      if (other === undefined || seen.has(other)) continue;
      const back = overlappingGroups(other, open);
      if (overlappingTrips(other).length > 0 || back.length !== 1 || back[0] !== group) continue;
      const ordered: [Group, Group] = compareGroups(group, other) <= 0 ? [group, other] : [other, group];
      pairs.push(ordered);
      seen.add(group);
      seen.add(other);
    }
    pairs.sort((left, right) => compareGroups(left[0], right[0]));
    return pairs[0] ?? null;
  }

  function sidelined(open: Group[], group: Group): void {
    remove(open, group);
    plan.queue.push(...group.lines.map((line) => line.id));
  }

  function noBlHome(invoiceId: string): ShipmentRow {
    const found = shipments.find((shipment) => shipment.blKey === null && shipment.sourceInvoiceId === invoiceId);
    if (found !== undefined) return found;
    const group = openGroups.find((item) => item.invoiceId === invoiceId) ?? {
      blKey: null,
      invoiceId,
      containerKey: "",
      lines: [],
    };
    return createShipment(group, null);
  }

  function createShipment(group: Group, bl: string | null): ShipmentRow {
    const source = group.lines[0];
    const port = group.lines.find((line) => line.portText !== null);
    const row: ShipmentRow = { id: fresh("shipment"), blKey: bl, sourceInvoiceId: group.invoiceId };
    shipments.push(row);
    plan.shipments.push({
      id: row.id,
      blText: bl === null ? null : (source?.blText ?? null),
      blPage: bl === null ? null : (source?.blPage ?? null),
      sourceInvoiceId: group.invoiceId,
      portText: port?.portText ?? null,
      portPage: port?.portPage ?? null,
    });
    return row;
  }

  function createTrip(shipmentId: string, container: string): TripRow {
    const row: TripRow = { id: fresh("trip"), shipmentId, containerKey: container };
    trips.push(row);
    plan.trips.push({ id: row.id, shipmentId, containerKey: container });
    return row;
  }

  function allocate(group: Group, tripId: string): void {
    for (const line of group.lines) {
      plan.allocations.push({ lineId: line.id, tripId });
      spans.push({ lineId: line.id, tripId, from: line.from, to: line.to });
    }
  }

  function shipmentOf(id: string): ShipmentRow | undefined {
    return shipments.find((shipment) => shipment.id === id);
  }
}

function remove(open: Group[], group: Group): void {
  const index = open.indexOf(group);
  if (index >= 0) open.splice(index, 1);
}

function groupLines(pending: readonly PendingLine[]): Group[] {
  const groups = new Map<string, Group>();
  const lines = [...pending].sort((left, right) => left.id.localeCompare(right.id));
  for (const line of lines) {
    const key =
      line.blKey !== null
        ? `bl\u0000${line.blKey}\u0000${line.containerKey}`
        : `inv\u0000${line.invoiceId}\u0000${line.containerKey}`;
    const found = groups.get(key);
    if (found !== undefined) {
      found.lines.push(line);
      continue;
    }
    groups.set(key, {
      blKey: line.blKey,
      invoiceId: line.invoiceId,
      containerKey: line.containerKey,
      lines: [line],
    });
  }
  return [...groups.values()];
}

function compareGroups(left: Group, right: Group): number {
  const from = earliest(left).localeCompare(earliest(right));
  if (from !== 0) return from;
  const invoice = left.invoiceId.localeCompare(right.invoiceId);
  if (invoice !== 0) return invoice;
  return left.containerKey.localeCompare(right.containerKey);
}

function earliest(group: Group): string {
  return group.lines.reduce((soonest, line) => (line.from < soonest ? line.from : soonest), group.lines[0]?.from ?? "");
}

function lineOverlaps(group: Group, span: AllocatedSpan): boolean {
  return group.lines.some((line) => line.from <= span.to && span.from <= line.to);
}

function groupsOverlap(left: Group, right: Group): boolean {
  return left.lines.some((line) => right.lines.some((other) => line.from <= other.to && other.from <= line.to));
}
