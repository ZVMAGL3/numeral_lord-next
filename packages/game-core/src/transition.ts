import type { TerrainCatalog, TerrainSpec } from "./content.js";
import type { CellId, GameState, UnitId, UnitState, PlayerId, PlayerState, MatchResult, MapCell } from "./state.js";

export interface GameEvent {
  readonly type:
    | "unit-moved"
    | "unit-attacked"
    | "unit-counterattacked"
    | "unit-depowered"
    | "unit-destroyed"
    | "player-eliminated"
    | "unit-exhausted"
    | "unit-reinforced"
    | "points-granted"
    | "action-phase-ended"
    | "reinforcement-phase-started"
    | "reinforcement-phase-ended"
    | "turn-started"
    | "match-finished";
  readonly message: string;
}

export interface CommandFailure {
  readonly code:
    | "match-finished"
    | "stale-command"
    | "not-current-player"
    | "wrong-phase"
    | "invalid-unit-definition"
    | "unit-cannot-move"
    | "unit-cannot-attack"
    | "occupied-destination"
    | "target-required"
    | "target-out-of-range"
    | "unknown-unit"
    | "not-unit-owner"
    | "unit-exhausted"
    | "invalid-destination"
    | "non-adjacent-destination"
    | "blocked-terrain"
    | "friendly-target"
    | "insufficient-strength"
    | "insufficient-points"
    | "unit-not-powered"
    | "invalid-command"
    | "mod-rule-error"
    | "unknown-command";
  readonly message: string;
}

/**
 * The rule action can nominate the unit that should remain selected. This is
 * deliberately separate from a destination: later actions such as artillery
 * may attack a target while keeping the acting unit at its original cell.
 */
export interface ActionOutcome {
  readonly continuation?: {
    readonly unitId: UnitId;
    readonly cellId: CellId;
  };
}

export type CommandResult =
  | { readonly accepted: true; readonly state: GameState; readonly events: readonly GameEvent[]; readonly outcome?: ActionOutcome }
  | { readonly accepted: false; readonly state: GameState; readonly error: CommandFailure };

/** Headless match bootstrap: calculate the first seat's points before any action. */
export interface MatchStartResult {
  readonly state: GameState;
  readonly events: readonly GameEvent[];
}

export interface Draft {
  readonly state: GameState;
  units: Record<UnitId, UnitState>;
  cells: GameState["cells"] extends Readonly<Record<CellId, infer Cell>>
    ? Record<CellId, Cell>
    : never;
  players: Record<PlayerId, PlayerState>;
  turn: GameState["turn"];
  result?: MatchResult | undefined;
}

// Settlement reads the committed snapshot until a penalty or elimination
// writes a table. Turn and result are always replaced as whole values.
export function settlementDraft(state: GameState): Draft {
  return { state, units: state.units, cells: state.cells, players: state.players,
    turn: state.turn, result: state.result };
}

export function detachUnits(draft: Draft): void {
  if (draft.units === draft.state.units) draft.units = { ...draft.units };
}

export function removeUnit(draft: Draft, unitId: UnitId): void {
  const unit = draft.units[unitId];
  if (!unit) return;
  detachUnits(draft);
  if (draft.cells === draft.state.cells) draft.cells = { ...draft.cells };
  const cell = draft.cells[unit.cellId];
  if (cell?.unitId === unitId) draft.cells[unit.cellId] = withCellUnit(cell, undefined);
  delete draft.units[unitId];
  draft.turn = {
    ...draft.turn,
    exhaustedUnitIds: draft.turn.exhaustedUnitIds.filter((id) => id !== unitId)
  };
}

export function createDraft(state: GameState): Draft {
  return {
    state,
    units: { ...state.units },
    cells: { ...state.cells },
    players: { ...state.players },
    turn: {
      ...state.turn,
      exhaustedUnitIds: [...state.turn.exhaustedUnitIds],
      counterattacksUsed: { ...state.turn.counterattacksUsed }
    },
    result: state.result
      ? { ...state.result, winningTeamIds: [...state.result.winningTeamIds] }
      : undefined
  };
}

/** Exposes a draft to pure derived-rule helpers without committing a sequence. */
export function asDraftState(draft: Draft): GameState {
  return {
    ...draft.state,
    units: draft.units,
    cells: draft.cells,
    players: draft.players,
    turn: draft.turn,
    ...(draft.result ? { result: draft.result } : {})
  };
}

export function succeed(draft: Draft, events: readonly GameEvent[], outcome?: ActionOutcome): CommandResult {
  return {
    accepted: true,
    events,
    state: {
      ...draft.state,
      sequence: draft.state.sequence + 1,
      units: draft.units,
      cells: draft.cells,
      players: draft.players,
      turn: draft.turn,
      ...(draft.result ? { result: draft.result } : {})
    },
    ...(outcome ? { outcome } : {})
  };
}

export function fail(
  state: GameState,
  code: CommandFailure["code"],
  message: string
): CommandResult {
  return { accepted: false, state, error: { code, message } };
}

export function requireTerrain(catalog: TerrainCatalog, terrainId: string): TerrainSpec {
  const terrain = catalog[terrainId];
  if (!terrain) throw new Error(`Terrain is not registered: ${terrainId}`);
  return terrain;
}

export function withCellUnit(cell: MapCell, unitId: UnitId | undefined): MapCell {
  if (unitId) return { ...cell, unitId };
  const { unitId: ignored, ...emptyCell } = cell;
  void ignored;
  return emptyCell;
}
