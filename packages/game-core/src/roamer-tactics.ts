import type { createRoamerSimulation, RoamerPosition } from "./roamer.js";
import { powerCuts, type ModelLimits } from "./position-model.js";

type Simulation = ReturnType<typeof createRoamerSimulation>;

export interface AssaultLine {
  readonly path: readonly string[];
  /** Signed from the acting side, including the terminal sentinel. */
  readonly value: number;
  readonly force: number;
  readonly attacks: number;
  readonly occupied: boolean;
  readonly neutralized: boolean;
  /** Actual downstream units penalized, excluding the target and elimination. */
  readonly disconnected: number;
}

/** One target, at most one move into its ring, before or between attacks.
 * Every prefix ending in a strike is eligible. No handoffs or purchases. */
export function createAssaultAnalyzer(sim: Simulation, start: RoamerPosition) {
  if (start.phase !== "action" || start.winner) throw new RangeError("Expected action phase");
  const cursor = sim.cursor(start);
  const x = cursor.position;
  const cuts = powerCuts(sim, x);
  return function analyze(target: number, limits: ModelLimits) {
    const { commands, transitions } = limits;
    const side = x.side;
    if (!Number.isSafeInteger(transitions) || transitions < 0 || !(x.t.a[target]! * side < 0) ||
        !Number.isSafeInteger(commands) || commands < 0) throw new RangeError("Invalid assault");
    const ring = new Set(sim.adj[target]!);
    const sources = new Set(ring);
    for (const i of ring) for (const j of sim.adj[i]!) sources.add(j);
    const nearby = [...sources].sort((a, b) => a - b);
    const path: string[] = [];
    const initial = side * cursor.economy;
    let best: AssaultLine | undefined, fastest: AssaultLine | undefined;
    let strongest: AssaultLine | undefined;
    let peakForce = 0, edges = 0, complete = true;
    function visit(moved: boolean, attacks: number, force: number) {
      const y = cursor.position;
      if (y.phase !== "action" || path.length >= commands) return;
      for (const [key, edge] of sim.legal(y, nearby)) {
        if (edge.j === undefined) continue;
        const move = edge.type === "move-unit";
        if (move ? moved || !ring.has(edge.j) || path.length + 2 > commands
          : edge.type !== "attack-unit" || edge.j !== target) continue;
        if (edges >= transitions) { complete = false; return; }
        const total = force + (move ? 0 : Math.abs(y.t.a[edge.i]!) - y.t.p[edge.i]!);
        path.push(key);
        cursor.push(edge);
        edges++;
        if (move) visit(true, attacks, total);
        else {
          const z = cursor.position;
          const occupied = z.t.a[target]! * side > 0;
          const neutralized = z.t.a[target]! * side >= 0;
          const value = side * cursor.economy;
          const improve = !best || value > best.value || (value === best.value && path.length < best.path.length);
          const capture = occupied && (!fastest || path.length < fastest.path.length ||
            (path.length === fastest.path.length && value > fastest.value));
          const peak = total > peakForce;
          peakForce = Math.max(peakForce, total);
          if (improve || capture || peak) {
            // No other defender can change before the target falls.
            const disconnected = neutralized ? cuts[target]! : 0;
            const line = { path: [...path], value, force: total, attacks: attacks + 1,
              occupied, neutralized, disconnected };
            if (peak) strongest = line;
            if (improve) best = line;
            if (capture) fastest = line;
          }
          if (!neutralized) visit(moved, attacks + 1, total);
        }
        cursor.pop();
        if (!complete) return;
        path.pop();
      }
    }
    try { visit(false, 0, 0); }
    finally { while (cursor.depth) cursor.pop(); }
    // Passing is always available. A profitable hit and the earliest
    // occupation can differ. Do not count cut losses twice in the score.
    const preferred = best && best.value > initial ? best : undefined;
    return { initial, best, preferred, fastest, strongest, peakForce, edges, complete, downstream: cuts[target]! };
  };
}
