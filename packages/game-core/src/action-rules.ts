import { getTerrainCapability, getUnitCapability, hasTerrainCapability, hasUnitCapability,
  type TerrainCatalog, type TerrainSpec, type UnitCatalog, type UnitSpec } from "./content.js";
import { getHexDistances } from "./hex.js";
import { selectSpatialExpressionCellsFrom, type SpatialExpression } from "./spatial-pattern.js";
import type { CellId, GameState, PlayerId, UnitId, UnitState } from "./state.js";
import { neighbourDistances } from "./topology.js";
import { getPoweredUnitIds } from "./power.js";
import { requireTerrain } from "./transition.js";

export const CAPABILITY = {
  occupiable: "core/occupiable",
  entryExhaustion: "core/exhaust-on-entry",
  departureExhaustion: "core/exhaust-on-departure",
  attackCaptureExhaustion: "core/exhaust-unpowered-after-capture",
  departureGarrison: "core/departure-garrison",
  terrainMovement: "core/terrain-movement",
  counterattackTerrainLimit: "core/counterattack-terrain-limit"
} as const;

export function getTerrainMovementRule(terrain: TerrainSpec): {
  readonly enabled: boolean;
  readonly expression?: SpatialExpression;
} {
  const config = getTerrainCapability(terrain, CAPABILITY.terrainMovement)?.config;
  const expression = isRecord(config?.expression) ? config.expression as SpatialExpression : undefined;
  return {
    enabled: config?.enabled !== false,
    ...(expression ? { expression } : {})
  };
}

export const UNIT_CAPABILITY = {
  move: "core/move",
  attack: "core/attack",
  attackRange: "core/attack-range",
  counterattack: "core/counterattack",
  counterattackLimit: "core/counterattack-limit",
  terrainBoundCounterattack: "core/terrain-bound-counterattack",
  actionStrengthDecay: "core/action-strength-decay",
  poweredActionThreshold: "core/powered-action-threshold",
  attackExhaustion: "core/exhaust-after-attack"
} as const;

const legalDestinationCache = new WeakMap<
  GameState,
  WeakMap<TerrainCatalog, WeakMap<UnitCatalog, Map<UnitId, readonly CellId[]>>>
>();
const actionableUnitCache = new WeakMap<
  GameState,
  WeakMap<TerrainCatalog, WeakMap<UnitCatalog, ReadonlySet<UnitId>>>
>();
const potentialActionableCache = new WeakMap<
  GameState,
  WeakMap<TerrainCatalog, WeakMap<UnitCatalog, ReadonlySet<UnitId>>>
>();
const reinforceableCache = new WeakMap<GameState, WeakMap<TerrainCatalog, ReadonlySet<UnitId>>>();
const exhaustedUnitSetCache = new WeakMap<GameState, ReadonlySet<UnitId>>();
const noUnitIds: ReadonlySet<UnitId> = new Set();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns only the cells a unit may act on right now. It uses the same
 * predicates as `moveUnit`, so a local client never paints a target that the
 * authoritative validator will reject.
 */
export function getLegalActionDestinationIds(
  state: GameState,
  unitId: UnitId,
  terrains: TerrainCatalog,
  units: UnitCatalog
): readonly CellId[] {
  // This public query describes actions that can be issued now. The private
  // owner-scoped variant is also used for future-turn previews during growth.
  if (state.turn.phase !== "action") return [];

  const cachedByTerrain = legalDestinationCache.get(state);
  const cachedForTerrain = cachedByTerrain?.get(terrains);
  const cachedByUnit = cachedForTerrain?.get(units);
  const cachedDestinations = cachedByUnit?.get(unitId);
  if (cachedDestinations) return cachedDestinations;

  const destinations = getLegalActionDestinationsForOwner(
    state,
    unitId,
    terrains,
    units,
    state.turn.currentPlayerId,
    getExhaustedUnitIds(state)
  );
  const cacheForState = cachedByTerrain ?? new WeakMap<TerrainCatalog, WeakMap<UnitCatalog, Map<UnitId, readonly CellId[]>>>();
  const cacheForTerrain = cachedForTerrain ?? new WeakMap<UnitCatalog, Map<UnitId, readonly CellId[]>>();
  const cacheForCatalogs = cachedByUnit ?? new Map<UnitId, readonly CellId[]>();
  cacheForCatalogs.set(unitId, destinations);
  cacheForTerrain.set(units, cacheForCatalogs);
  if (!cachedByTerrain) legalDestinationCache.set(state, cacheForState);
  if (!cachedForTerrain) cacheForState.set(terrains, cacheForTerrain);
  return destinations;
}

/**
 * Shared legal-action calculation. `actorId` and exhaustion are parameters so
 * the UI can preview another player's turn without cloning/mutating GameState.
 */
function getLegalActionDestinationsForOwner(
  state: GameState,
  unitId: UnitId,
  terrains: TerrainCatalog,
  units: UnitCatalog,
  actorId: PlayerId,
  exhaustedUnitIds: ReadonlySet<UnitId>,
  poweredUnitIds?: ReadonlySet<UnitId>
): readonly CellId[] {
  const unit = state.units[unitId];
  if (!unit || unit.ownerId !== actorId) return [];
  if (exhaustedUnitIds.has(unit.id)) return [];

  const sourceCell = state.cells[unit.cellId];
  if (!sourceCell) return [];
  const sourceTerrain = requireTerrain(terrains, sourceCell.terrainId);
  const powered = (poweredUnitIds ?? getPoweredUnitIds(state, terrains)).has(unit.id);
  const departureGarrison = hasCellTrigger(state, sourceCell.id, "leave", CAPABILITY.departureGarrison, sourceTerrain)
    ? getDepartureGarrison(sourceTerrain, powered) : undefined;
  const canLeaveSource = !departureGarrison || unit.strength > departureGarrison.strength;
  const terrainMovement = getTerrainMovementRule(sourceTerrain);
  const unitDefinition = units[unit.definitionId];
  if (!unitDefinition) return [];

  if (!hasEnoughStrengthToAct(unit, unitDefinition, powered)) return [];
  const legal = new Set<CellId>();
  const moveRange = getConfiguredMax(unitDefinition, UNIT_CAPABILITY.move, "maxDistance");
  const mayMove = Boolean(moveRange && canLeaveSource && terrainMovement.enabled);
  const movementRange = mayMove && !terrainMovement.expression ? moveRange! : 0;
  const attackRange = getAttackRange(unitDefinition);
  const attackCapability = getUnitCapability(unitDefinition, UNIT_CAPABILITY.attack);
  const attackMovesIntoTarget = attackCapability?.config?.movesIntoTarget !== false;
  const mayAttack = Boolean(attackCapability && attackRange
    && (!attackMovesIntoTarget || (canLeaveSource && terrainMovement.enabled)));
  const maxDistance = Math.max(movementRange, mayAttack ? attackRange!.max : 0);
  const distances = maxDistance > 0
    ? maxDistance === 1 ? neighbourDistances(sourceCell.coordinate, state.board)
      : getHexDistances(sourceCell.coordinate, state.board, maxDistance)
    : new Map<CellId, number>();

  if (movementRange > 0) {
    for (const [cellId, distance] of distances) {
      if (distance === 0 || distance > movementRange) continue;
      const cell = state.cells[cellId];
      if (!cell || cell.unitId) continue;
      const terrain = requireTerrain(terrains, cell.terrainId);
      if (hasTerrainCapability(terrain, CAPABILITY.occupiable)) legal.add(cell.id);
    }
  }

  if (mayMove && terrainMovement.expression) {
    try {
      for (const cellId of selectSpatialExpressionCellsFrom(
        state, terrains, [sourceCell.id], terrainMovement.expression, actorId
      )) {
        if (cellId === sourceCell.id) continue;
        const cell = state.cells[cellId];
        if (!cell || cell.unitId) continue;
        const terrain = requireTerrain(terrains, cell.terrainId);
        if (hasTerrainCapability(terrain, CAPABILITY.occupiable)) legal.add(cellId);
      }
    } catch {
      // Malformed or over-budget movement expressions grant no destinations.
    }
  }

  if (mayAttack && attackRange) {
    // `distances` is already bounded to the unit's movement/attack range.
    // Inspect only those nearby cells: scanning every unit here made the
    // actionability preview quadratic as armies grew (one full unit scan for
    // every candidate acting unit).
    for (const [targetCellId, distance] of distances) {
      if (distance < attackRange.min || distance > attackRange.max) continue;
      const targetCell = state.cells[targetCellId];
      const targetUnitId = targetCell?.unitId;
      const target = targetUnitId ? state.units[targetUnitId] : undefined;
      if (!target) continue;
      if (areSameTeam(state, unit.ownerId, target.ownerId) && !state.settings.friendlyFire) continue;
      legal.add(targetCellId);
    }
  }
  return [...legal];
}

/** Reuse the current snapshot's exhaustion lookup across all unit queries. */
function getExhaustedUnitIds(state: GameState): ReadonlySet<UnitId> {
  const cached = exhaustedUnitSetCache.get(state);
  if (cached) return cached;
  const exhausted = new Set(state.turn.exhaustedUnitIds);
  exhaustedUnitSetCache.set(state, exhausted);
  return exhausted;
}

/** Units that can presently produce at least one legal action. */
export function getActionableUnitIds(
  state: GameState,
  terrains: TerrainCatalog,
  units: UnitCatalog
): ReadonlySet<UnitId> {
  if (state.turn.phase !== "action") return noUnitIds;

  const cachedByTerrain = actionableUnitCache.get(state);
  const cachedForTerrain = cachedByTerrain?.get(terrains);
  const cached = cachedForTerrain?.get(units);
  if (cached) return cached;

  const actionable = new Set(Object.values(state.units)
    .filter((unit) => unit.ownerId === state.turn.currentPlayerId)
    .filter((unit) => getLegalActionDestinationIds(state, unit.id, terrains, units).length > 0)
    .map((unit) => unit.id));
  const cacheForState = cachedByTerrain ?? new WeakMap<TerrainCatalog, WeakMap<UnitCatalog, ReadonlySet<UnitId>>>();
  const cacheForTerrain = cachedForTerrain ?? new WeakMap<UnitCatalog, ReadonlySet<UnitId>>();
  cacheForTerrain.set(units, actionable);
  cacheForState.set(terrains, cacheForTerrain);
  if (!cachedByTerrain) actionableUnitCache.set(state, cacheForState);
  return actionable;
}

/**
 * Units with a legal action when each living player's turn is considered in
 * isolation. During action, current-player exhaustion is honored while
 * opponents are previewed with a fresh action phase. During reinforcement,
 * every player is previewed with fresh exhaustion because those units will
 * act in a later action phase, after exhaustion has reset.
 */
export function getPotentiallyActionableUnitIds(
  state: GameState,
  terrains: TerrainCatalog,
  units: UnitCatalog
): ReadonlySet<UnitId> {
  if (state.turn.phase !== "action" && state.turn.phase !== "reinforcement") return new Set<UnitId>();

  const cachedByTerrain = potentialActionableCache.get(state);
  const cachedForTerrain = cachedByTerrain?.get(terrains);
  const cached = cachedForTerrain?.get(units);
  if (cached) return cached;

  const isActionPhase = state.turn.phase === "action";
  const potential = new Set(isActionPhase ? getActionableUnitIds(state, terrains, units) : []);
  const powered = getPoweredUnitIds(state, terrains);
  for (const unit of Object.values(state.units)) {
    if (!state.players[unit.ownerId]) continue;
    // The active player's current exhausted actions matter only while they
    // are still acting. In reinforcement everyone is being previewed for a
    // future action phase, so stale exhaustion must not suppress highlights.
    if (isActionPhase && unit.ownerId === state.turn.currentPlayerId) continue;
    if (getLegalActionDestinationsForOwner(state, unit.id, terrains, units, unit.ownerId, noUnitIds, powered).length > 0) {
      potential.add(unit.id);
    }
  }

  const cacheForState = cachedByTerrain ?? new WeakMap<TerrainCatalog, WeakMap<UnitCatalog, ReadonlySet<UnitId>>>();
  const cacheForCatalogs = cachedForTerrain ?? new WeakMap<UnitCatalog, ReadonlySet<UnitId>>();
  cacheForCatalogs.set(units, potential);
  if (!cachedByTerrain) potentialActionableCache.set(state, cacheForState);
  if (!cachedForTerrain) cacheForState.set(terrains, cacheForCatalogs);
  return potential;
}

/** Units the current player can reinforce during this phase. */
export function getReinforceableUnitIds(
  state: GameState,
  terrains: TerrainCatalog
): ReadonlySet<UnitId> {
  const cachedByTerrain = reinforceableCache.get(state);
  const cached = cachedByTerrain?.get(terrains);
  if (cached) return cached;
  if (state.turn.phase !== "reinforcement" || (state.players[state.turn.currentPlayerId]?.reinforcementPoints ?? 0) < 1) {
    return new Set<UnitId>();
  }

  const powered = getPoweredUnitIds(state, terrains);
  const reinforceable = new Set(Object.values(state.units)
    .filter((unit) => unit.ownerId === state.turn.currentPlayerId && powered.has(unit.id))
    .map((unit) => unit.id));
  const cacheForState = cachedByTerrain ?? new WeakMap<TerrainCatalog, ReadonlySet<UnitId>>();
  cacheForState.set(terrains, reinforceable);
  if (!cachedByTerrain) reinforceableCache.set(state, cacheForState);
  return reinforceable;
}

/** Shared rule/query for both combat resolution and the red/white target hint. */
export function canCounterattack(
  state: GameState,
  unitId: UnitId,
  terrains: TerrainCatalog,
  units: UnitCatalog
): boolean {
  const unit = state.units[unitId];
  if (!unit || state.turn.phase !== "action" || state.turn.exhaustedUnitIds.includes(unitId)) return false;
  const definition = units[unit.definitionId];
  if (!definition || !hasUnitCapability(definition, UNIT_CAPABILITY.counterattack)) return false;
  const cell = state.cells[unit.cellId];
  if (!cell) return false;
  const terrain = terrains[cell.terrainId];
  if (!terrain) return false;
  if (hasUnitCapability(definition, UNIT_CAPABILITY.terrainBoundCounterattack)
    && !getTerrainCapability(terrain, CAPABILITY.counterattackTerrainLimit)) return false;
  const used = state.turn.counterattacksUsed[cell.id] ?? 0;
  return used < getCounterattackLimit(terrain, definition);
}

/** A terrain's reaction limit overrides the unit's ordinary fallback limit. */
function getCounterattackLimit(terrain: TerrainSpec, unit: UnitSpec): number {
  const configured = getTerrainCapability(terrain, CAPABILITY.counterattackTerrainLimit)?.config?.maxPerActionPhase;
  if (configured === "unlimited") return Number.POSITIVE_INFINITY;
  if (typeof configured === "number" && Number.isInteger(configured) && configured >= 0) return configured;
  return getConfiguredMax(unit, UNIT_CAPABILITY.counterattackLimit, "maxPerActionPhase") ?? 1;
}

export interface DepartureGarrison {
  /** The strength reserved in the terrain's source cell. */
  readonly strength: number;
  /** 留兵触发前置条件；缺省时按旧定义解释为无条件留兵。 */
  readonly requires: "occupied" | "powered-occupant";
  /** Optional explicit unit type for the resident; defaults to the departing type. */
  readonly unitDefinitionId?: string;
}

/**
 * A terrain can reserve a unit when an occupier leaves it. This is a terrain
 * rule instead of a power rule: oil fields intentionally do not conduct or
 * supply electricity, yet can still keep a one-point roaming resident.
 */
export function getDepartureGarrison(terrain: TerrainSpec, departingUnitIsPowered: boolean): DepartureGarrison | undefined {
  const capability = getTerrainCapability(terrain, CAPABILITY.departureGarrison);
  const config = capability?.config;
  const strength = config?.strength;
  if (typeof strength !== "number" || !Number.isInteger(strength) || strength < 1) return undefined;
  const configuredRequirement = config?.requires;
  if (configuredRequirement !== undefined
    && configuredRequirement !== "occupied" && configuredRequirement !== "powered-occupant") return undefined;
  const requires = configuredRequirement ?? "occupied";
  if (requires === "powered-occupant" && !departingUnitIsPowered) return undefined;
  const unitDefinitionId = config?.unitDefinitionId;
  return {
    strength,
    requires,
    ...(typeof unitDefinitionId === "string" ? { unitDefinitionId } : {})
  };
}

/**
 * Mod/map triggers are precompiled per cell by the map loader. Older manually
 * constructed states have no trigger index, so they retain capability-based
 * behavior until their snapshot is refreshed from map code.
 */
export function hasCellTrigger(
  state: GameState,
  cellId: CellId,
  phase: "enter" | "leave",
  relationId: string,
  fallbackTerrain?: TerrainSpec
): boolean {
  if (state.cellTriggers) {
    return state.cellTriggers[cellId]?.[phase].some((trigger) => trigger.relationId === relationId) ?? false;
  }
  return fallbackTerrain ? hasTerrainCapability(fallbackTerrain, relationId) : false;
}

export function areSameTeam(state: GameState, left: PlayerId, right: PlayerId): boolean {
  const leftTeam = state.players[left]?.teamId;
  const rightTeam = state.players[right]?.teamId;
  // Neutral map pieces deliberately have reserved owner ids absent from the
  // player roster. Two missing lookups must not make them appear allied.
  return leftTeam !== undefined && rightTeam !== undefined && leftTeam === rightTeam;
}

export function getConfiguredMax(
  unit: UnitSpec,
  capabilityId: string,
  key: string
): number | undefined {
  const value = getUnitCapability(unit, capabilityId)?.config?.[key];
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** A map can opt a unit into the old powered-unit action threshold independently of move/attack. */
export function hasEnoughStrengthToAct(unit: UnitState, definition: UnitSpec, powered: boolean): boolean {
  if (!powered) return true;
  const minimum = getConfiguredMax(definition, UNIT_CAPABILITY.poweredActionThreshold, "minimumStrength");
  return minimum === undefined || unit.strength >= minimum;
}

interface ActionStrengthDecay {
  readonly amount: number;
  readonly minimumStrength: number;
}

/**
 * Opt-in unit rule for the old roaming-unit lifecycle. It is intentionally
 * separate from attacks: a Mod can create a unit with its own movement decay.
 */
export function getActionStrengthDecay(definition: UnitSpec): ActionStrengthDecay | undefined {
  const capability = getUnitCapability(definition, UNIT_CAPABILITY.actionStrengthDecay);
  if (!capability) return undefined;
  const amount = getConfiguredMax(definition, UNIT_CAPABILITY.actionStrengthDecay, "amount");
  const minimumStrength = getConfiguredMax(
    definition,
    UNIT_CAPABILITY.actionStrengthDecay,
    "minimumStrength"
  );
  if (amount === undefined || minimumStrength === undefined) return undefined;
  return { amount, minimumStrength };
}

export function getAttackRange(unit: UnitSpec): { readonly min: number; readonly max: number } | undefined {
  const capability = getUnitCapability(unit, UNIT_CAPABILITY.attackRange);
  const min = capability?.config?.min;
  const max = capability?.config?.max;
  if (
    typeof min !== "number" || !Number.isInteger(min) || min < 1
    || typeof max !== "number" || !Number.isInteger(max) || max < min
  ) return undefined;
  return { min, max };
}
