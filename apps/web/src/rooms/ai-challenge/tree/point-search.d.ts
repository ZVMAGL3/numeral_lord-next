import type { GameIntent, GameState } from "@numeral-lord/game-core";
import type { TurnPlan } from "../turn-queue";

interface PointOptions {
  memory?: Map<string, unknown>;
  maxNodes: number;
  maxTimeMs?: number;
  maxDepth?: number;
  legal: readonly GameIntent[];
  rootHints?: ReadonlyMap<string, number>;
  onPlan?: (plan: TurnPlan, alternatives: TurnPlan[]) => void;
  inspect?: (result: {
    machine: Readonly<Record<string, number>>;
    depth: number; nodes: number; positions: number; hits: number; merged: number; reused: number;
    commutations: number; cutoffs: number; score?: number; pv: TurnPlan[];
  }) => void;
}

export function choosePointTurn(state: GameState, options: PointOptions): GameIntent | undefined;
