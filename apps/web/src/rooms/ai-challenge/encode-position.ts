import {
  calculateReinforcementIncome, getLegalIntents, getPoweredUnitIds, hasTerrainCapability,
  selectSpatialPatternCells, toCellId, type CellId, type GameIntent, type GameState,
  type PlayerState, type UnitState
} from "@numeral-lord/game-core";
import { coreTerrainCatalog, coreUnitCatalog } from "@numeral-lord/core-content";

export const ENCODING_SCHEMA_VERSION = 4;
export const BOARD_COLUMNS = 9;
export const BOARD_ROWS = 9;
export const OBSERVATION_CHANNELS = [
  "terrain_plain", "terrain_mountain", "terrain_void", "terrain_stronghold", "terrain_ocean",
  "own_occupied", "enemy_occupied", "own_strength_log", "enemy_strength_log",
  "own_powered", "enemy_powered", "own_exhausted", "enemy_exhausted",
  "cell_counterattacks_used_div_6", "own_survival_anchor", "enemy_survival_anchor",
  "enemy_stronghold_exhaustion_zone", "own_stronghold_exhaustion_zone",
  "own_income_cell", "enemy_income_cell"
] as const;
export const CHANNELS = OBSERVATION_CHANNELS;
export const GLOBAL_CHANNELS = [
  "phase_action", "phase_reinforcement", "phase_finished", "current_seat_zero_based",
  "rounds_remaining_fraction", "own_reinforcement_log", "enemy_reinforcement_log",
  "own_income_div_16", "enemy_income_div_16", "own_total_strength_log",
  "enemy_total_strength_log", "sequence_log"
] as const;
export const CANDIDATE_CHANNELS = [
  "move", "attack", "reinforce", "end_action", "end_reinforcement",
  "source_column_div_8", "source_row_div_8", "target_column_div_8", "target_row_div_8",
  "source_strength_log", "target_strength_log", "target_team_relation",
  "source_powered", "target_powered", "target_survival_anchor", "target_enemy_stronghold_zone"
] as const;
export const OBSERVATION_SIZE = BOARD_COLUMNS * BOARD_ROWS * OBSERVATION_CHANNELS.length;
export const GLOBAL_SIZE = GLOBAL_CHANNELS.length;
export const CANDIDATE_SIZE = CANDIDATE_CHANNELS.length;

export interface EncodedPosition {
  /** Row-major cells, then the 20 channels for each cell (cell-major, not NCHW). */
  readonly observation: number[];
  readonly global: number[];
  /** One vector for EVERY legal intent, in the exact order of intents. No top-k cutoff. */
  readonly candidates: number[][];
  readonly intents: GameIntent[];
  /** The value head predicts the result from this acting team's perspective. */
  readonly teamId: string;
}

const TERRAIN_ORDER = ["core/plain", "core/mountain", "core/void", "core/stronghold", "core/ocean"];
const ACTION_ORDER: GameIntent["type"][] = [
  "move-unit", "attack-unit", "reinforce-unit", "end-action-phase", "end-reinforcement-phase"
];

function strengthLog(value: number): number {
  return Math.log2(1 + Math.max(0, value)) / 8;
}

function teamRelation(state: GameState, unit: UnitState | undefined, teamId: string): number {
  if (!unit) return 0;
  return state.players[unit.ownerId]?.teamId === teamId ? 1 : -1;
}

function totalStrength(state: GameState, teamId: string): number {
  return Object.values(state.units).reduce((total, unit) =>
    total + (state.players[unit.ownerId]?.teamId === teamId ? unit.strength : 0), 0);
}

function strongholdZone(state: GameState, actor: PlayerState): ReadonlySet<CellId> {
  const pattern = state.settings.modRuleSet?.patterns.find((candidate) =>
    candidate.id === "core-terrain/hostile-stronghold-zone");
  if (!pattern) throw new Error("昏晓规则缺少核心据点封锁区 pattern。");
  return selectSpatialPatternCells(state, coreTerrainCatalog, pattern, actor.id);
}

export function encodePosition(
  state: GameState,
  intents: readonly GameIntent[] = getLegalIntents(state, coreTerrainCatalog, coreUnitCatalog)
): EncodedPosition {
  const current = state.players[state.turn.currentPlayerId];
  if (!current) throw new Error("状态缺少当前玩家。");
  const teamId = current.teamId;
  const enemy = Object.values(state.players).find((player) => player.teamId !== teamId);
  if (!enemy) throw new Error("昏晓状态缺少对手。");
  const powered = getPoweredUnitIds(state, coreTerrainCatalog);
  const exhausted = new Set(state.turn.exhaustedUnitIds);
  const ownDanger = strongholdZone(state, current);
  const enemyDanger = strongholdZone(state, enemy);
  const observation: number[] = [];
  for (let row = 0; row < BOARD_ROWS; row += 1) {
    for (let column = 0; column < BOARD_COLUMNS; column += 1) {
      const cellId = toCellId({ row, column });
      const cell = state.cells[cellId];
      if (!cell) throw new Error(`昏晓状态缺少格子 ${cellId}。`);
      const unit = cell.unitId ? state.units[cell.unitId] : undefined;
      const relation = teamRelation(state, unit, teamId);
      const own = relation === 1;
      const opposing = relation === -1;
      const isPowered = !!unit && powered.has(unit.id);
      const isExhausted = !!unit && exhausted.has(unit.id);
      const anchor = hasTerrainCapability(coreTerrainCatalog[cell.terrainId]!, "core/survival-anchor");
      // The experiment allows only core terrains. Their income is 1 on powered plains/anchors.
      const incomeCell = isPowered && (cell.terrainId === "core/plain" || anchor);
      observation.push(
        ...TERRAIN_ORDER.map((terrainId) => Number(cell.terrainId === terrainId)),
        Number(own), Number(opposing), own ? strengthLog(unit!.strength) : 0, opposing ? strengthLog(unit!.strength) : 0,
        Number(own && isPowered), Number(opposing && isPowered), Number(own && isExhausted), Number(opposing && isExhausted),
        (state.turn.counterattacksUsed[cellId] ?? 0) / 6, Number(own && anchor), Number(opposing && anchor),
        Number(ownDanger.has(cellId)), Number(enemyDanger.has(cellId)), Number(own && incomeCell), Number(opposing && incomeCell)
      );
    }
  }
  const candidates = intents.map((intent) => {
    const source = "unitId" in intent ? state.units[intent.unitId] : undefined;
    const sourceCell = source ? state.cells[source.cellId] : undefined;
    const targetId = intent.type === "move-unit" ? intent.destinationId
      : intent.type === "attack-unit" ? intent.targetId : source?.cellId;
    const targetCell = targetId ? state.cells[targetId] : undefined;
    const target = targetCell?.unitId ? state.units[targetCell.unitId] : undefined;
    return [
      ...ACTION_ORDER.map((type) => Number(intent.type === type)),
      sourceCell ? sourceCell.coordinate.column / 8 : -1, sourceCell ? sourceCell.coordinate.row / 8 : -1,
      targetCell ? targetCell.coordinate.column / 8 : -1, targetCell ? targetCell.coordinate.row / 8 : -1,
      source ? strengthLog(source.strength) : 0, target ? strengthLog(target.strength) : 0,
      teamRelation(state, target, teamId), Number(!!source && powered.has(source.id)), Number(!!target && powered.has(target.id)),
      Number(!!targetCell && hasTerrainCapability(coreTerrainCatalog[targetCell.terrainId]!, "core/survival-anchor")),
      Number(!!targetId && ownDanger.has(targetId))
    ];
  });
  const global = [
    Number(state.turn.phase === "action"), Number(state.turn.phase === "reinforcement"), Number(state.turn.phase === "finished"),
    current.seat - 1, 0,
    strengthLog(current.reinforcementPoints), strengthLog(enemy.reinforcementPoints),
    calculateReinforcementIncome(state, current.id, coreTerrainCatalog) / 16,
    calculateReinforcementIncome(state, enemy.id, coreTerrainCatalog) / 16,
    strengthLog(totalStrength(state, teamId)), strengthLog(totalStrength(state, enemy.teamId)),
    Math.log2(1 + state.sequence) / 16
  ];
  return { observation, global, candidates, intents: [...intents], teamId };
}
