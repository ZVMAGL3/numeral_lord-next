import type { GameCommand } from "./commands.js";
import type { CellId } from "./state.js";

/** An accepted command with its unit's position before the action. */
export type MatchHistoryCommand = GameCommand & { readonly sourceCellId?: CellId };

export interface MatchHistoryAppendMessage {
  readonly startedAtEpochMs: number;
  readonly parentCommandId: string | null;
  readonly command: GameCommand;
  readonly sourceCellId?: CellId;
}

export interface MatchHistoryRequestMessage {
  readonly startedAtEpochMs: number;
  readonly fromSequence: number;
  readonly revision?: number;
}

export interface MatchHistoryChunk {
  readonly startedAtEpochMs: number;
  readonly revision: number;
  readonly commands: readonly MatchHistoryCommand[];
  /** Discard the prior recording from this command's expected sequence onward. */
  readonly replaceFrom?: number;
  readonly nextFrom?: number;
}
