import type { GameCommand } from "./commands.js";
import { getTerrainCapability, getUnitCapability, hasTerrainCapability, hasUnitCapability,
  type TerrainCatalog, type TerrainSpec, type UnitCatalog, type UnitSpec } from "./content.js";
import { getHexDistance } from "./hex.js";
import type { CellId, GameState, UnitId, UnitState } from "./state.js";
import { neighbourDistances } from "./topology.js";
import { resolveTransfer, type Transfer } from "./combat.js";
import { getPoweredUnitIds } from "./power.js";
import { asDraftState, createDraft, writeUnits, writeCells, succeed, fail, requireTerrain, withCellUnit,
  type Draft, type GameEvent, type CommandResult } from "./transition.js";
import { CAPABILITY, UNIT_CAPABILITY, getTerrainMovementRule, getDepartureGarrison, hasCellTrigger,
  areSameTeam, getConfiguredMax, hasEnoughStrengthToAct, getActionStrengthDecay, getAttackRange,
  type DepartureGarrison, getLegalActionDestinationIds, canCounterattack } from "./action-rules.js";

export function moveUnit(
  state: GameState,
  command: Extract<GameCommand, { type: "move-unit" }>,
  terrains: TerrainCatalog,
  units: UnitCatalog
): CommandResult {
  const unit = state.units[command.unitId];
  if (!unit) return fail(state, "unknown-unit", "找不到要移动的单位。");
  if (unit.ownerId !== command.actorId) return fail(state, "not-unit-owner", "只能操作自己的单位。");
  if (state.turn.exhaustedUnitIds.includes(unit.id)) {
    return fail(state, "unit-exhausted", "该单位本回合已失去行动力。");
  }

  const sourceCell = state.cells[unit.cellId];
  const destinationCell = state.cells[command.destinationId];
  if (!sourceCell || !destinationCell) {
    return fail(state, "invalid-destination", "目标格不存在。");
  }
  const unitDefinition = units[unit.definitionId];
  if (!unitDefinition) return fail(state, "invalid-unit-definition", "单位没有可用的兵种定义。");
  const sourceTerrain = requireTerrain(terrains, sourceCell.terrainId);
  const powered = getPoweredUnitIds(state, terrains).has(unit.id);
  const departureGarrison = hasCellTrigger(state, sourceCell.id, "leave", CAPABILITY.departureGarrison, sourceTerrain)
    ? getDepartureGarrison(sourceTerrain, powered) : undefined;
  if (departureGarrison && unit.strength <= departureGarrison.strength) {
    return fail(state, "insufficient-strength", "该地形需要留下 1 点留守游兵，至少需要 2 点才能离开。");
  }
  if (departureGarrison && !units[departureGarrison.unitDefinitionId ?? unit.definitionId]) {
    return fail(state, "invalid-unit-definition", "该地形配置的留守兵种不存在。");
  }
  const moveRange = getConfiguredMax(unitDefinition, UNIT_CAPABILITY.move, "maxDistance");
  if (!moveRange) return fail(state, "unit-cannot-move", "该兵种没有移动能力。");
  if (!getTerrainMovementRule(sourceTerrain).enabled) {
    return fail(state, "unit-cannot-move", "当前地块不允许单位移动离开。");
  }
  if (destinationCell.unitId) return fail(state, "occupied-destination", "移动目标必须是空格；攻击请使用攻击能力。");
  const destinationTerrain = requireTerrain(terrains, destinationCell.terrainId);
  if (!hasTerrainCapability(destinationTerrain, CAPABILITY.occupiable)) {
    return fail(state, "blocked-terrain", "山地和虚无不能进入。");
  }
  if (!hasEnoughStrengthToAct(unit, unitDefinition, powered)) {
    return fail(state, "insufficient-strength", "通电兵点数不足，不能行动。");
  }
  if (!getLegalActionDestinationIds(state, unit.id, terrains, units).includes(destinationCell.id)) {
    return fail(state, "non-adjacent-destination", "目标不在该地块允许的移动范围内。");
  }
  // A powered stack must leave its one-point supply anchor in the source cell.
  // Roamer's optional action-strength-decay controls the strength of the
  // branch that actually performed the move, including unpowered movement.
  const transfer = resolveTransfer(unit.strength, powered, getActionStrengthDecay(unitDefinition), 0, true, false);
  if (transfer.arrival < 1) {
    return fail(state, "insufficient-strength", "单位兵力不足，无法保留供电锚点并完成行动。");
  }

  const draft = createDraft(state);
  const events: GameEvent[] = [];
  const continuationUnitId = moveIntoEmptyCell(draft, unit, destinationCell.id, transfer, events);

  if (departureGarrison) {
    leaveDepartureGarrison(draft, sourceCell.id, unit, departureGarrison, units, events);
  }

  applyEntryExhaustion(
    draft,
    continuationUnitId,
    sourceTerrain,
    destinationTerrain,
    destinationCell.id,
    events
  );
  applyDepartureExhaustion(
    draft,
    continuationUnitId,
    sourceCell.id,
    requireTerrain(terrains, sourceCell.terrainId),
    destinationTerrain,
    events
  );
  applyMinimumStrengthExhaustion(draft, continuationUnitId, unit, unitDefinition, events);

  return succeed(draft, events, continuationUnitId
    && canContinueAction(draft, continuationUnitId, terrains, units) ? {
    continuation: {
      unitId: continuationUnitId,
      cellId: draft.units[continuationUnitId]?.cellId ?? destinationCell.id
    }
  } : undefined);
}

export function attackUnit(
  state: GameState,
  command: Extract<GameCommand, { type: "attack-unit" }>,
  terrains: TerrainCatalog,
  units: UnitCatalog
): CommandResult {
  const attacker = state.units[command.unitId];
  if (!attacker) return fail(state, "unknown-unit", "找不到要攻击的单位。");
  if (attacker.ownerId !== command.actorId) return fail(state, "not-unit-owner", "只能操作自己的单位。");
  if (state.turn.exhaustedUnitIds.includes(attacker.id)) {
    return fail(state, "unit-exhausted", "该单位本回合已失去行动力。");
  }
  const sourceCell = state.cells[attacker.cellId];
  const targetCell = state.cells[command.targetId];
  if (!sourceCell || !targetCell) return fail(state, "invalid-destination", "攻击目标格不存在。");
  const defender = targetCell.unitId ? state.units[targetCell.unitId] : undefined;
  if (!defender) return fail(state, "target-required", "攻击目标必须有单位。");
  if (areSameTeam(state, attacker.ownerId, defender.ownerId) && !state.settings.friendlyFire) {
    return fail(state, "friendly-target", "本地图关闭友伤，不能攻击同队单位。");
  }
  const attackerDefinition = units[attacker.definitionId];
  if (!attackerDefinition) return fail(state, "invalid-unit-definition", "单位没有可用的兵种定义。");
  const attackCapability = getUnitCapability(attackerDefinition, UNIT_CAPABILITY.attack);
  const attackRange = getAttackRange(attackerDefinition);
  if (!attackCapability || !attackRange) return fail(state, "unit-cannot-attack", "该兵种没有攻击能力或攻击距离。");
  const distance = attackRange.max === 1
    ? neighbourDistances(sourceCell.coordinate, state.board).get(targetCell.id)
    : getHexDistance(sourceCell.coordinate, targetCell.coordinate, state.board);
  if (distance === undefined || distance < attackRange.min || distance > attackRange.max) {
    return fail(state, "target-out-of-range", "目标超出该兵种的攻击距离。");
  }

  const movesIntoTarget = attackCapability.config?.movesIntoTarget !== false;
  const sourceTerrain = requireTerrain(terrains, sourceCell.terrainId);
  if (movesIntoTarget && !getTerrainMovementRule(sourceTerrain).enabled) {
    return fail(state, "unit-cannot-move", "当前地块不允许单位移动离开并推进占领。");
  }
  const powered = getPoweredUnitIds(state, terrains).has(attacker.id);
  const departureGarrison = movesIntoTarget
    && hasCellTrigger(state, sourceCell.id, "leave", CAPABILITY.departureGarrison, sourceTerrain)
    ? getDepartureGarrison(sourceTerrain, powered)
    : undefined;
  if (departureGarrison && attacker.strength <= departureGarrison.strength) {
    return fail(state, "insufficient-strength", "该地形需要留下 1 点留守游兵，至少需要 2 点才能离开。");
  }
  if (departureGarrison && !units[departureGarrison.unitDefinitionId ?? attacker.definitionId]) {
    return fail(state, "invalid-unit-definition", "该地形配置的留守兵种不存在。");
  }
  if (!hasEnoughStrengthToAct(attacker, attackerDefinition, powered)) {
    return fail(state, "insufficient-strength", "通电兵点数不足，不能行动。");
  }
  const hasDefense = canCounterattack(state, defender.id, terrains, units);
  const transfer = resolveTransfer(attacker.strength, powered, getActionStrengthDecay(attackerDefinition),
    defender.strength, movesIntoTarget, hasDefense);
  if (transfer.force < 1) return fail(state, "insufficient-strength", "单位兵力不足，无法保留供电锚点并完成行动。");

  const draft = createDraft(state);
  const events: GameEvent[] = [];
  // Capture the target tile's pre-combat defense state once. Combat results,
  // UI red/white frames, and the per-cell usage counter all use this same
  // predicate; a split unit ID must never restore the tile's defense.
  if (hasDefense) consumeCellDefense(draft, targetCell.id);
  let continuationUnitId = resolveAttack(
    draft, attacker, defender, targetCell.id, transfer, movesIntoTarget, events
  );
  // A failed attack may leave its attacker on the source tile (or the
  // defender may counterattack and kill it there); those are not departures.
  if (departureGarrison && !draft.units[defender.id]) {
    leaveDepartureGarrison(draft, sourceCell.id, attacker, departureGarrison, units, events);
  }
  applyCounterattack(draft, defender.id, continuationUnitId, transfer.retaliates, events);
  if (continuationUnitId && !draft.units[continuationUnitId]) continuationUnitId = undefined;

  // Attacks are resolved by combat strength, not by the movement point decay.
  if (movesIntoTarget) {
    const arrivedCell = draft.cells[targetCell.id];
    const arrivingUnit = arrivedCell?.unitId ? draft.units[arrivedCell.unitId] : undefined;
    if (arrivingUnit && arrivingUnit.id === continuationUnitId && arrivingUnit.cellId === targetCell.id) {
      // Arrival reactions are resolved against the captured cell's current
      // state, after capture has updated occupancy and any powered connection.
      const destinationTerrain = requireTerrain(terrains, targetCell.terrainId);
      applyEntryExhaustion(draft, arrivingUnit.id, sourceTerrain, destinationTerrain, targetCell.id, events);
      // An attack that advances off a terrain must resolve the same departure
      // reaction as an ordinary move. In particular, leaving ocean for land
      // exhausts the arriving roamer even if a captured stronghold powers it.
      applyDepartureExhaustion(
        draft,
        arrivingUnit.id,
        sourceCell.id,
        sourceTerrain,
        destinationTerrain,
        events
      );
      applyCaptureArrivalExhaustion(draft, arrivingUnit.id, attackerDefinition, terrains, events);
    }
  }

  // Native minimum-strength exhaustion is resolved here. Declarative spatial
  // zone effects are applied by finalizeCommand before continuation is checked.
  applyMinimumStrengthExhaustion(draft, continuationUnitId, attacker, attackerDefinition, events);

  // Ranged/non-entering attacks have no terrain arrival reaction, so retain
  // their normal unpowered attack exhaustion. Captures are handled by the
  // destination terrain's enter capability above, using post-capture power.
  const attackerStayedAtSource = movesIntoTarget && continuationUnitId
    && draft.units[continuationUnitId]?.cellId !== targetCell.id;
  if (attackerStayedAtSource && continuationUnitId && draft.units[continuationUnitId]) {
    if (exhaustUnitForCurrentPhase(draft, continuationUnitId)) {
      events.push({ type: "unit-exhausted", message: "攻击未能推进，单位本回合失去行动力。" });
    }
  } else if (!movesIntoTarget && !powered && continuationUnitId
    && draft.units[continuationUnitId]
    && hasUnitCapability(attackerDefinition, UNIT_CAPABILITY.attackExhaustion)) {
    if (exhaustUnitForCurrentPhase(draft, continuationUnitId)) {
      events.push({ type: "unit-exhausted", message: "游兵完成攻击，本回合失去行动力。" });
    }
  }
  return succeed(draft, events, continuationUnitId
    && canContinueAction(draft, continuationUnitId, terrains, units) ? {
    continuation: {
      unitId: continuationUnitId,
      cellId: draft.units[continuationUnitId]?.cellId ?? attacker.cellId
    }
  } : undefined);
}

function moveIntoEmptyCell(
  draft: Draft,
  unit: UnitState,
  destinationId: CellId,
  transfer: Transfer,
  events: GameEvent[]
): UnitId | undefined {
  const sourceCell = draft.cells[unit.cellId];
  const destinationCell = draft.cells[destinationId];
  if (!sourceCell || !destinationCell) return undefined;

  if (transfer.source) {
    const movedId = createSplitId(unit.id, draft.state.sequence);
    writeUnits(draft)[unit.id] = { ...unit, strength: transfer.source };
    writeUnits(draft)[movedId] = { ...unit, id: movedId, cellId: destinationId, strength: transfer.arrival };
    writeCells(draft)[destinationId] = { ...destinationCell, unitId: movedId };
    writeCells(draft)[unit.cellId] = withCellUnit(sourceCell, unit.id);
    events.push({ type: "unit-moved", message: "单位已移动到相邻格。" });
    return movedId;
  } else {
    writeUnits(draft)[unit.id] = { ...unit, cellId: destinationId, strength: transfer.arrival };
    writeCells(draft)[destinationId] = { ...destinationCell, unitId: unit.id };
  }
  writeCells(draft)[unit.cellId] = withCellUnit(sourceCell, undefined);
  events.push({ type: "unit-moved", message: "单位已移动到相邻格。" });
  return unit.id;
}

function resolveAttack(
  draft: Draft,
  attacker: UnitState,
  defender: UnitState,
  destinationId: CellId,
  exchange: Transfer,
  movesIntoTarget: boolean,
  events: GameEvent[]
): UnitId | undefined {
  const sourceCell = draft.cells[attacker.cellId];
  const destinationCell = draft.cells[destinationId];
  if (!sourceCell || !destinationCell) return undefined;

  if (exchange.captured) {
    const survivorStrength = exchange.arrival;
    delete writeUnits(draft)[defender.id];
    if (!movesIntoTarget) {
      writeCells(draft)[destinationId] = withCellUnit(destinationCell, undefined);
      events.push({ type: "unit-attacked", message: "远程进攻成功，敌方单位被消灭。" });
      return attacker.id;
    }
    if (exchange.source) {
      writeUnits(draft)[attacker.id] = { ...attacker, strength: exchange.source };
      writeCells(draft)[attacker.cellId] = { ...sourceCell, unitId: attacker.id };
    }
    if (survivorStrength < 1) {
      if (!exchange.source) {
        delete writeUnits(draft)[attacker.id];
        writeCells(draft)[attacker.cellId] = withCellUnit(sourceCell, undefined);
      }
      writeCells(draft)[destinationId] = withCellUnit(destinationCell, undefined);
      events.push({ type: "unit-attacked", message: "进攻成功，但兵力相抵，攻击单位未能推进。" });
      return undefined;
    }
    if (!exchange.source) {
      delete writeUnits(draft)[attacker.id];
      writeCells(draft)[attacker.cellId] = withCellUnit(sourceCell, undefined);
    }
    const survivorId = createSplitId(attacker.id, draft.state.sequence);
    writeUnits(draft)[survivorId] = {
      ...attacker,
      id: survivorId,
      cellId: destinationId,
      strength: survivorStrength
    };
    writeCells(draft)[destinationId] = { ...destinationCell, unitId: survivorId };
    events.push({ type: "unit-attacked", message: "进攻成功，敌方单位被消灭。" });
    return survivorId;
  }

  writeUnits(draft)[defender.id] = {
    ...defender,
    strength: exchange.remaining
  };
  events.push({ type: "unit-attacked", message: "进攻未能击破防守，防守方损失兵力。" });
  // A failed melee attack does not move the attacker. Keeping its id alive
  // lets the defender's configured reaction resolve normally; if there is no
  // reaction available, the unpowered attacker remains at its source and is
  // exhausted by the post-attack rule below.
  return attacker.id;
}

/** A defender may react independently of its own attack range. */
function applyCounterattack(
  draft: Draft,
  defenderId: UnitId,
  attackerId: UnitId | undefined,
  retaliates: boolean,
  events: GameEvent[]
): void {
  if (!attackerId) return;
  const defender = draft.units[defenderId];
  const attacker = draft.units[attackerId];
  if (!defender || !attacker) return;
  if (!retaliates) return;
  // The defense exchange is already represented by resolveAttack's strength
  // arithmetic. If the defender survived that exchange, the attacking stack
  // is eliminated; if it was broken, there is no separate retaliation.
  const attackerCell = draft.cells[attacker.cellId];
  if (attackerCell) writeCells(draft)[attacker.cellId] = withCellUnit(attackerCell, undefined);
  delete writeUnits(draft)[attacker.id];
  events.push({ type: "unit-counterattacked", message: "防守方反击，攻击单位被消灭。" });
}

function consumeCellDefense(draft: Draft, cellId: CellId): void {
  const used = draft.turn.counterattacksUsed[cellId] ?? 0;
  draft.turn = {
    ...draft.turn,
    counterattacksUsed: { ...draft.turn.counterattacksUsed, [cellId]: used + 1 }
  };
}

/**
 * Resolve the destination terrain's "unpowered attacker captured a unit"
 * enter reaction. This is terrain-owned so optional terrain Mods can opt in
 * without adding special cases to the unit or attack implementation. Power is
 * recalculated after capture; if capture just powered the arriving unit, its
 * unit-level exhaust-after-attack capability no longer applies.
 */
function applyCaptureArrivalExhaustion(
  draft: Draft,
  unitId: UnitId,
  definition: UnitSpec,
  terrains: TerrainCatalog,
  events: GameEvent[]
): void {
  const unit = draft.units[unitId];
  if (!unit || !hasUnitCapability(definition, UNIT_CAPABILITY.attackExhaustion)) return;
  const cell = draft.cells[unit.cellId];
  if (!cell) return;
  const terrain = terrains[cell.terrainId];
  if (!terrain || !hasCellTrigger(
    draft.state, cell.id, "enter", CAPABILITY.attackCaptureExhaustion, terrain
  )) return;
  if (getPoweredUnitIds(asDraftState(draft), terrains).has(unitId)) return;
  if (exhaustUnitForCurrentPhase(draft, unitId)) {
    events.push({ type: "unit-exhausted", message: "游兵完成攻击，本回合失去行动力。" });
  }
}

/** A terrain may exhaust a unit when it leaves, independently of movement. */
function applyDepartureExhaustion(
  draft: Draft,
  unitId: UnitId | undefined,
  sourceCellId: CellId,
  sourceTerrain: TerrainSpec,
  destinationTerrain: TerrainSpec,
  events: GameEvent[]
): void {
  if (!unitId || !draft.units[unitId]) return;
  if (!hasCellTrigger(draft.state, sourceCellId, "leave", CAPABILITY.departureExhaustion, sourceTerrain)) return;
  const capability = getTerrainCapability(sourceTerrain, CAPABILITY.departureExhaustion);
  if (!capability) return;
  if (capability.config?.triggerMode === "terrain-transition" && sourceTerrain.id === destinationTerrain.id) return;
  // Read old releases without changing their behaviour; new Mods use triggerMode.
  const destinationTerrainIdNot = capability.config?.destinationTerrainIdNot;
  if (typeof destinationTerrainIdNot === "string" && destinationTerrain.id === destinationTerrainIdNot) return;
  if (exhaustUnitForCurrentPhase(draft, unitId)) {
    events.push({ type: "unit-exhausted", message: "单位离开该地形，本回合失去行动力。" });
  }
}

/** A terrain may exhaust a unit when it enters, optionally only from another terrain type. */
function applyEntryExhaustion(
  draft: Draft,
  unitId: UnitId | undefined,
  sourceTerrain: TerrainSpec,
  destinationTerrain: TerrainSpec,
  destinationCellId: CellId,
  events: GameEvent[]
): void {
  if (!unitId || !draft.units[unitId]) return;
  if (!hasCellTrigger(draft.state, destinationCellId, "enter", CAPABILITY.entryExhaustion, destinationTerrain)) return;
  const capability = getTerrainCapability(destinationTerrain, CAPABILITY.entryExhaustion);
  if (!capability) return;
  if (capability.config?.triggerMode === "terrain-transition" && sourceTerrain.id === destinationTerrain.id) return;
  if (exhaustUnitForCurrentPhase(draft, unitId)) {
    events.push({ type: "unit-exhausted", message: "单位进入该地形，本回合失去行动力。" });
  }
}

/**
 * Handles the base roamer's "one point can make a final move" rule. The
 * check uses strength before the action: a two-point roamer moves as one
 * point and may still make that final one-point action; a one-point roamer
 * stays at one and is exhausted after the action. This is deliberately a
 * turn-scoped flag rather than a UI-only selection state.
 */
function applyMinimumStrengthExhaustion(
  draft: Draft,
  resultUnitId: UnitId | undefined,
  unitBeforeAction: UnitState,
  definition: UnitSpec,
  events: GameEvent[]
): void {
  const actionDecay = getActionStrengthDecay(definition);
  if (!resultUnitId || !draft.units[resultUnitId] || !actionDecay) return;
  if (unitBeforeAction.strength > actionDecay.minimumStrength) return;
  if (exhaustUnitForCurrentPhase(draft, resultUnitId)) {
    events.push({ type: "unit-exhausted", message: "单位以 1 点完成行动，本回合失去行动力。" });
  }
}

/** A shared mutation for every source of turn-scoped exhaustion. */
function exhaustUnitForCurrentPhase(draft: Draft, unitId: UnitId): boolean {
  if (draft.turn.exhaustedUnitIds.includes(unitId)) return false;
  draft.turn = {
    ...draft.turn,
    exhaustedUnitIds: [...draft.turn.exhaustedUnitIds, unitId]
  };
  return true;
}

/**
 * Called only after a move or moving attack has vacated the source cell. The
 * generated resident is immediately exhausted, so it visibly occupies the
 * terrain but cannot be selected for another action in this action phase.
 */
function leaveDepartureGarrison(
  draft: Draft,
  sourceCellId: CellId,
  departingUnit: UnitState,
  garrison: DepartureGarrison,
  units: UnitCatalog,
  events: GameEvent[]
): void {
  const sourceCell = draft.cells[sourceCellId];
  if (!sourceCell) return;

  let garrisonId = sourceCell.unitId;
  if (!garrisonId) {
    const definitionId = garrison.unitDefinitionId ?? departingUnit.definitionId;
    if (!units[definitionId]) return;
    garrisonId = createGarrisonId(departingUnit.id, draft.state.sequence);
    writeUnits(draft)[garrisonId] = {
      ...departingUnit,
      id: garrisonId,
      definitionId,
      cellId: sourceCellId,
      strength: garrison.strength
    };
    writeCells(draft)[sourceCellId] = { ...sourceCell, unitId: garrisonId };
  }

  if (exhaustUnitForCurrentPhase(draft, garrisonId)) {
    events.push({ type: "unit-exhausted", message: "地形留下 1 点留守游兵，本回合不能行动。" });
  }
}

/** A continuation is emitted only when its concrete result unit can act again. */
function canContinueAction(
  draft: Draft,
  unitId: UnitId,
  terrains: TerrainCatalog,
  units: UnitCatalog
): boolean {
  return getLegalActionDestinationIds(asDraftState(draft), unitId, terrains, units).length > 0;
}

function createSplitId(unitId: UnitId, sequence: number): UnitId {
  return `${unitId}@${sequence}` as UnitId;
}

function createGarrisonId(unitId: UnitId, sequence: number): UnitId {
  return `${unitId}@garrison@${sequence}` as UnitId;
}
