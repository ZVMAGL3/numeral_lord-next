import type { CellId, UnitId } from "@numeral-lord/game-core";

type Dimension = { readonly cellId: CellId } | { readonly unitId: UnitId };
type Allocation = Dimension & { readonly points: number };

export type ReplayReinforcementVector = readonly Allocation[];

function dimensionKey(dimension: Dimension): string {
  return "cellId" in dimension ? `cell:${dimension.cellId}` : `unit:${dimension.unitId}`;
}

function getDimension(cellId: CellId | undefined, unitId: UnitId): Dimension {
  return cellId === undefined ? { unitId } : { cellId };
}

export function getReinforcementVector(
  placements: Iterable<{ readonly cellId?: CellId | undefined; readonly unitId: UnitId }>
): ReplayReinforcementVector {
  const counts = new Map<string, Allocation>();
  for (const { cellId, unitId } of placements) {
    const dimension = getDimension(cellId, unitId);
    const key = dimensionKey(dimension);
    counts.set(key, { ...dimension, points: (counts.get(key)?.points ?? 0) + 1 });
  }
  return [...counts.keys()].sort().map((key) => counts.get(key)!);
}

export function addReinforcementPoint(
  vector: ReplayReinforcementVector, cellId: CellId | undefined, unitId: UnitId
): ReplayReinforcementVector {
  const dimension = getDimension(cellId, unitId);
  const key = dimensionKey(dimension);
  const index = vector.findIndex((entry) => dimensionKey(entry) >= key);
  if (index === -1) return [...vector, { ...dimension, points: 1 }];
  const entry = vector[index]!;
  if (dimensionKey(entry) === key) return vector.with(index, { ...dimension, points: entry.points + 1 });
  return [...vector.slice(0, index), { ...dimension, points: 1 }, ...vector.slice(index)];
}

export function formatReplayCell(id: CellId): string {
  const [column, row] = id.split(",").map(Number);
  return Number.isInteger(column) && Number.isInteger(row) ? `${row! + 1}行${column! + 1}列` : id;
}

export function formatReinforcementVector(vector: ReplayReinforcementVector): string {
  if (vector.length === 1) {
    const entry = vector[0]!;
    return `${"cellId" in entry ? `${formatReplayCell(entry.cellId)} ` : ""}加 ${entry.points} 点`;
  }
  return vector.map((entry) => `${"cellId" in entry ? formatReplayCell(entry.cellId) : entry.unitId} +${entry.points}`).join(" · ");
}
