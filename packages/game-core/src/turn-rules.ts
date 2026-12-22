import type { GameCommand } from "./commands.js";
import type { MatchPhase } from "./state.js";

type Kind = Exclude<GameCommand["type"], "surrender">;
const phases: Record<Kind, MatchPhase> = {
  "move-unit": "action", "attack-unit": "action", "end-action-phase": "action",
  "reinforce-unit": "reinforcement", "end-reinforcement-phase": "reinforcement"
};

/** Both representations use this state machine. Physical actions still
 * require the post-settlement mobility check. */
function commandTransition(phase: MatchPhase, kind: Kind, points: number) {
  if (phase !== phases[kind]) return "invalid";
  if (kind === "end-action-phase") return "stop";
  if (kind === "end-reinforcement-phase") return "handoff";
  if (kind === "reinforce-unit") return points === 1 ? "purchase-and-handoff" : "purchase";
  return "action";
}

/** Storage-independent turn arithmetic. Seat selection and income sources
 * depend on the match catalog and are supplied by the caller. */
export function nextRound(round: number, currentSeat: number, nextSeat: number) {
  return round + Number(nextSeat <= currentSeat);
}

export function purchasePoint(strength: number, points: number) {
  return { strength: strength + 1, points: points - 1 };
}

/** Adapters own their storage, validation details and optional effects.
 * The kernel owns command sequencing and the final settlement barrier. */
export interface CommandAdapter<S, C extends { type: Kind }, R> {
  invalid(state: S, command: C): R;
  action(state: S, command: C): R;
  stop(state: S, command: C): R;
  purchase(state: S, command: C, handoff: boolean): R;
  handoff(state: S, command: C): R;
  settle(state: S, command: C, result: R): R;
}

export function executeTransition<S, C extends { type: Kind }, R>(
  adapter: CommandAdapter<S, C, R>, state: S, command: C, phase: MatchPhase, points: number
): R {
  const transition = commandTransition(phase, command.type, points);
  let result: R;
  switch (transition) {
    case "invalid": return adapter.invalid(state, command);
    case "action": result = adapter.action(state, command); break;
    case "stop": result = adapter.stop(state, command); break;
    case "handoff": result = adapter.handoff(state, command); break;
    case "purchase":
    case "purchase-and-handoff":
      result = adapter.purchase(state, command, transition === "purchase-and-handoff");
      break;
  }
  return adapter.settle(state, command, result);
}
