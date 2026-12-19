import { getHexNeighbours, isWithinHexBounds, toCellId, type HexBounds } from "./hex.js";
import type { CellId, HexCoordinate } from "./state.js";

interface Neighbourhood {
  readonly ids: readonly CellId[];
  readonly distances: ReadonlyMap<CellId, number>;
}

// Static topology only. Never retain occupancy, terrain, or rules in this cache.
const boards = new WeakMap<HexBounds, Map<CellId, Neighbourhood>>();
function neighbourhood(from: HexCoordinate, board: HexBounds): Neighbourhood {
  let cache = boards.get(board);
  if (!cache) boards.set(board, cache = new Map());
  const id = toCellId(from);
  const prior = cache.get(id);
  if (prior) return prior;
  const ids = getHexNeighbours(from, board).map(toCellId);
  const distances = new Map<CellId, number>();
  if (isWithinHexBounds(from, board)) {
    distances.set(id, 0);
    for (const k of ids) distances.set(k, 1);
  }
  const value = { ids, distances };
  cache.set(id, value);
  return value;
}

export function neighbourIds(from: HexCoordinate, board: HexBounds) {
  return neighbourhood(from, board).ids;
}

export function neighbourDistances(from: HexCoordinate, board: HexBounds) {
  return neighbourhood(from, board).distances;
}
