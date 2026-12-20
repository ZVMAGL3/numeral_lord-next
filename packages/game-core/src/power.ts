import { supplyComponent } from "./supply-graph.js";
import { hasTerrainCapability, type TerrainCatalog } from "./content.js";
import type { GameState, UnitId } from "./state.js";
import { selectSpatialPatternUnits, type SpatialPatternDefinition } from "./spatial-pattern.js";
import { neighbourIds } from "./topology.js";
import { writeUnits, removeUnit, requireTerrain, asDraftState, type Draft, type GameEvent } from "./transition.js";

const CAPABILITY = {
  conductor: "core/power-conductor",
  source: "core/power-source",
} as const;

// GameState snapshots are immutable by contract. Cache one derived power set
// per (state snapshot, terrain catalog), so getLegalActionDestinationIds can
// ask the same question for several units without repeating the BFS. WeakMaps
// release old snapshots after a command replaces them.
const poweredCache = new WeakMap<GameState, WeakMap<TerrainCatalog, ReadonlySet<UnitId>>>();

/** The built-in power network is itself a serializable spatial pattern. */
export const POWER_NETWORK_PATTERN: SpatialPatternDefinition = {
  id: "core/powered-network",
  result: { entity: "unit", distinctBy: "id" },
  role: "core/powered-units",
  starts: {
    op: "all",
    items: [
      { op: "terrain-has", capabilityId: CAPABILITY.conductor },
      { op: "terrain-has", capabilityId: CAPABILITY.source },
      { op: "unit-owner-is", owner: "actor" }
    ]
  },
  expression: {
    op: "repeat",
    min: 0,
    max: 4096,
    item: {
      op: "step",
      relation: "hex-neighbor",
      where: {
        op: "all",
        items: [
          { op: "terrain-has", capabilityId: CAPABILITY.conductor },
          { op: "unit-owner-is", owner: "actor" }
        ]
      }
    }
  }
};

/**
 * Derived, never persisted: evaluate a regular-path query on the board graph.
 * One owner-scoped pattern starts at their occupied power sources and repeats
 * neighbor steps through friendly occupied conductive cells. The interpreter
 * de-duplicates visited cells, so cyclic unit networks terminate. This keeps
 * the legacy connected-component behavior while making the path definition
 * serializable and reusable by data-only Mods.
 */
export function getPoweredUnitIds(
  state: GameState,
  terrains: TerrainCatalog
): ReadonlySet<UnitId> {
  const cachedByTerrain = poweredCache.get(state);
  const cached = cachedByTerrain?.get(terrains);
  if (cached) return cached;

  // The returned set is the complete derived answer, never persisted in GameState.
  const powered = new Set<UnitId>();

  // A separate interpretation per player scopes the `actor` predicate to that
  // owner. The pattern is the same serializable grammar that future Mods use.
  const customPatterns = state.settings.modRuleSet?.patterns.filter((pattern) => pattern.role === "core/powered-units") ?? [];
  const patterns = customPatterns.length > 0 ? customPatterns : [POWER_NETWORK_PATTERN];
  for (const player of Object.values(state.players)) {
    for (const pattern of patterns) {
      for (const unitId of selectSpatialPatternUnits(state, terrains, pattern, player.id)) powered.add(unitId);
    }
  }

  const cacheForState = cachedByTerrain ?? new WeakMap<TerrainCatalog, ReadonlySet<UnitId>>();
  cacheForState.set(terrains, powered);
  if (!cachedByTerrain) poweredCache.set(state, cacheForState);
  return powered;
}

/** Only native phase and reinforcement commands may reuse this result.
 * A custom spatial predicate can depend on markers, turn or player state.
 * Changed occupancy also invalidates it, including settlement eliminations. */
export function inheritPower(previous: GameState, next: GameState, terrains: TerrainCatalog) {
  if (previous.cells !== next.cells || previous.settings !== next.settings ||
      next.settings.modRuleSet?.patterns.some(pattern => pattern.role === "core/powered-units")) return;
  const prior = poweredCache.get(previous)?.get(terrains);
  if (!prior) return;
  const cache = poweredCache.get(next) ?? new WeakMap<TerrainCatalog, ReadonlySet<UnitId>>();
  cache.set(terrains, prior);
  poweredCache.set(next, cache);
}

interface PowerComponent {
  readonly unitIds: ReadonlySet<UnitId>;
  readonly hasSource: boolean;
}

/**
 * Returns the conductive unit component containing `startUnitId`.
 * Unlike getPoweredUnitIds this is intentionally local: it is used only after
 * a unit was removed, so it can answer "does this affected component still
 * contain a source?" without scanning unrelated players or map regions.
 */
function getPowerComponent(
  state: GameState,
  startUnitId: UnitId,
  terrains: TerrainCatalog
): PowerComponent {
  const start = state.units[startUnitId];
  const unitIds = new Set<UnitId>();
  if (!start) return { unitIds, hasSource: false };
  const cellOf = (id: UnitId) => state.cells[state.units[id]!.cellId]!;
  const queue: UnitId[] = [];
  const { anchored } = supplyComponent<UnitId>(startUnitId, queue, 0, id => {
    if (unitIds.has(id)) return false;
    const unit = state.units[id];
    if (!unit || unit.ownerId !== start.ownerId) return false;
    const cell = cellOf(id);
    if (!cell || !hasTerrainCapability(requireTerrain(terrains, cell.terrainId), CAPABILITY.conductor)) return false;
    unitIds.add(id);
    return true;
  }, id => {
    const neighbours: UnitId[] = [];
    for (const k of neighbourIds(cellOf(id).coordinate, state.board)) {
      const other = state.cells[k]?.unitId;
      if (other) neighbours.push(other);
    }
    return neighbours;
  }, id => hasTerrainCapability(requireTerrain(terrains, cellOf(id).terrainId), CAPABILITY.source));
  return { unitIds, hasSource: anchored };
}

/** Applies the legacy -1 / destroy-at-1 rule only to components split by a death. */
export function disconnectedUnits(
  previousState: GameState,
  afterState: GameState,
  terrains: TerrainCatalog
): ReadonlySet<UnitId> {
  const componentCache = new Map<UnitId, PowerComponent>();
  const getCachedComponent = (unitId: UnitId): PowerComponent => {
    const cached = componentCache.get(unitId);
    if (cached) return cached;
    const component = getPowerComponent(previousState, unitId, terrains);
    for (const componentUnitId of component.unitIds) componentCache.set(componentUnitId, component);
    componentCache.set(unitId, component);
    return component;
  };

  // A move keeps a powered source anchor in the old cell. Therefore only unit
  // ids that disappeared from the snapshot can split a power component.
  const removedPoweredUnitIds: UnitId[] = [];
  const poweredBeforeComponentIds = new Set<UnitId>();
  for (const unit of Object.values(previousState.units)) {
    if (afterState.units[unit.id]) continue;
    const component = getCachedComponent(unit.id);
    if (!component.hasSource) continue;
    removedPoweredUnitIds.push(unit.id);
    for (const componentUnitId of component.unitIds) poweredBeforeComponentIds.add(componentUnitId);
  }
  if (removedPoweredUnitIds.length === 0) return new Set();

  const inspectedAfter = new Set<UnitId>();
  const unitsToDepower = new Set<UnitId>();
  for (const removedId of removedPoweredUnitIds) {
    const removed = previousState.units[removedId];
    const removedCell = removed ? previousState.cells[removed.cellId] : undefined;
    if (!removedCell) continue;

    for (const neighbourCellId of neighbourIds(removedCell.coordinate, previousState.board)) {
      const neighbourCell = afterState.cells[neighbourCellId];
      const neighbourId = neighbourCell?.unitId;
      if (!neighbourId || !poweredBeforeComponentIds.has(neighbourId) || inspectedAfter.has(neighbourId)) continue;

      const afterComponent = getPowerComponent(afterState, neighbourId, terrains);
      for (const componentUnitId of afterComponent.unitIds) inspectedAfter.add(componentUnitId);
      if (afterComponent.hasSource) continue;

      // New units that entered during this command were never powered before,
      // so only old members of the split component can lose a point here.
      for (const componentUnitId of afterComponent.unitIds) {
        if (poweredBeforeComponentIds.has(componentUnitId)) unitsToDepower.add(componentUnitId);
      }
    }
  }

  return unitsToDepower;
}

// Decide every loss on the same pre-penalty board, then commit in BFS order.
export function applyPowerLossAfterTransition(
  previousState: GameState, draft: Draft, terrains: TerrainCatalog, events: GameEvent[]
): void {
  for (const unitId of disconnectedUnits(previousState, asDraftState(draft), terrains)) {
    const unit = draft.units[unitId];
    if (!unit) continue;
    if (unit.strength <= 1) {
      removeUnit(draft, unitId);
      events.push({ type: "unit-destroyed", message: "单位失去电力时仅剩 1 点，已阵亡。" });
    } else {
      writeUnits(draft)[unitId] = { ...unit, strength: unit.strength - 1 };
      events.push({ type: "unit-depowered", message: "单位失去电力，兵力减少 1 点。" });
    }
  }
}
