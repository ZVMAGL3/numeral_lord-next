import type { createRoamerSimulation, RoamerPosition } from "./roamer.js";

type Simulation = ReturnType<typeof createRoamerSimulation>;
type Side = 1 | -1;

/** Connect occupied anchors to a virtual source. A child subtree loses
 * power iff its lowest back edge cannot bypass the removed parent. */
export function powerCuts(sim: Pick<Simulation, "base" | "adj">, x: Pick<RoamerPosition, "t">) {
  const { a, p } = x.t;
  const source = a.length;
  // Traverse the fixed topology directly. Only the virtual source needs
  // a new adjacency list. A powered anchor has a back edge to the source.
  const anchors: number[] = [];
  for (let i = 0; i < source; i++) if (p[i] && sim.base[i]) anchors.push(i);
  const fresh = () => new Int32Array(source + 1);
  const order = fresh(), low = fresh(), size = fresh(), next = fresh(), lost = fresh();
  const stack = [source];
  let clock = 1;
  order[source] = low[source] = clock;
  while (stack.length) {
    const i = stack[stack.length - 1]!;
    const parent = stack[stack.length - 2];
    const j = (i === source ? anchors : sim.adj[i]!)[next[i]!];
    if (j !== undefined) {
      next[i] = next[i]! + 1;
      if (i !== source && (!p[j] || a[i]! * a[j]! <= 0)) continue;
      if (!order[j]) {
        order[j] = ++clock;
        low[j] = sim.base[j] ? 1 : clock;
        stack.push(j);
      } else if (j !== parent) low[i] = Math.min(low[i]!, order[j]!);
      continue;
    }
    stack.pop();
    if (parent === undefined) break;
    size[i] = size[i]! + 1;
    size[parent] = size[parent]! + size[i]!;
    low[parent] = Math.min(low[parent]!, low[i]!);
    if (low[i]! >= order[parent]!) lost[parent] = lost[parent]! + size[i]!;
  }
  // Excludes the removed cell and any subsequent anchor elimination.
  return lost.slice(0, source);
}

export interface ValueParameters {
  /** Number of future income payments per side, assuming unchanged territory. */
  readonly incomePeriods: number;
  /** Fraction of the largest one-strike supply loss charged as risk. */
  readonly exposure: number;
}

const defaults: ValueParameters = { incomePeriods: 1, exposure: 0.5 };

/** Economic estimate in soldier points. Terminal wins outrank every estimate. */
export function positionValue(sim: Simulation, x: RoamerPosition, params = defaults) {
  const { incomePeriods, exposure } = params;
  if (!Number.isFinite(incomePeriods) || incomePeriods < 0 || exposure < 0 || !(exposure <= 1))
    throw new RangeError("Invalid value parameters");
  const cuts = powerCuts(sim, x);
  const { a, p, spent } = x.t;
  function account(side: Side) {
    let troops = 0, income = 0, anchors = 0, risk = 0, ready = 0;
    for (let i = 0; i < a.length; i++) {
      const strength = side * a[i]!;
      if (strength <= 0) continue;
      troops += strength;
      income += p[i]!;
      anchors += Number(sim.base[i]);
      if (x.side !== side || (x.phase === "action" && !spent[i])) ready += strength - p[i]!;
      // Opposing stacks are refreshed for their next action. No imagined
      // purchases, movement or cooperation in this one-strike estimate.
      if (!p[i] || x.phase === "finished") continue;
      const exposed = sim.adj[i]!.some(j =>
        -side * a[j]! - p[j]! >= strength &&
        (x.side === side || (x.phase === "action" && !spent[j])));
      if (exposed) risk = Math.max(risk, cuts[i]! + incomePeriods * (1 + cuts[i]!));
    }
    const reserve = x.funds[side]!;
    const value = troops + reserve + incomePeriods * income - exposure * risk;
    if (!Number.isFinite(value) || !Number.isSafeInteger(troops + reserve)) throw new RangeError("Value overflow");
    return { troops, reserve, income, anchors, ready, risk, value };
  }
  const own = account(1), rival = account(-1);
  const score = x.winner ? Math.sign(x.winner) * Infinity : own.value - rival.value;
  return { own, rival, cuts, score };
}

// Scoped to one simulation. Power is derived, counters on empty cells matter.
function identity(x: RoamerPosition) {
  return [x.side, x.round, x.phase, x.winner, x.funds[1], x.funds[-1],
    x.t.a.join(","), x.t.spent.join(","), x.t.counter.join(",")].join("|");
}

export interface ModelLimits {
  readonly commands: number;
  readonly transitions: number;
}

function validate({ commands, transitions }: ModelLimits) {
  if (!Number.isInteger(commands) || commands < 0 || commands > 128 ||
      !Number.isSafeInteger(transitions) || transitions < 0) throw new RangeError("Invalid model limits");
}

interface Witness {
  readonly amount: number;
  readonly line: readonly string[];
}

/** Independent per-target maxima over legal orders in this action phase.
 * Each witness is executable. Maxima from different lines cannot be added. */
export function projectForce(sim: Simulation, start: RoamerPosition, limits: ModelLimits) {
  validate(limits);
  const targets = sim.cells.map((): { strike?: Witness; arrival?: Witness } => ({}));
  const queue = [{ x: start, line: [] as string[] }];
  const seen = new Set([identity(start)]);
  let transitions = 0;
  for (let h = 0; h < queue.length; h++) {
    const { x, line } = queue[h]!;
    if (x.phase !== "action" || line.length === limits.commands) continue;
    for (const [key, edge] of sim.legal(x)) {
      if (edge.j === undefined) continue;
      if (transitions >= limits.transitions) return { targets, transitions, complete: false };
      transitions++;
      const y = sim.step(x, edge);
      const path = [...line, key];
      const target = targets[edge.j]!;
      const arrival = y.t.a[edge.j]! * x.side;
      const strike = x.t.a[edge.i]! * x.side - x.t.p[edge.i]!;
      if (edge.type === "attack-unit" && strike > (target.strike?.amount ?? 0))
        target.strike = { amount: strike, line: path };
      if (arrival > (target.arrival?.amount ?? 0)) target.arrival = { amount: arrival, line: path };
      if (path.length >= limits.commands || y.phase !== "action") continue;
      const id = identity(y);
      if (!seen.has(id)) {
        seen.add(id);
        queue.push({ x: y, line: path });
      }
    }
  }
  return { targets, transitions, complete: true };
}

interface Bound {
  readonly lower: number;
  readonly upper: number;
  readonly line: readonly string[];
}

/** Fixed-command minimax. Only cache proved values. The actor, not depth
 * parity, determines who controls every successive decision. Custom callbacks
 * receive persistent snapshots; the internal evaluator borrows a cursor. */
export function optimizeSequence(sim: Simulation, start: RoamerPosition, limits: ModelLimits,
  evaluate?: (x: RoamerPosition) => number,
  boundary?: (x: RoamerPosition) => boolean) {
  validate(limits);
  const cursor = evaluate || boundary ? undefined : sim.cursor(start);
  const cache = new Map<string, Bound>();
  let transitions = 0, hits = 0;
  function visit(x: RoamerPosition, left: number): Bound {
    const id = left + ":" + (cursor ? cursor.identity() : identity(x));
    const prior = cache.get(id);
    if (prior) {
      hits++;
      return prior;
    }
    if (!left || x.phase === "finished" || boundary?.(x)) {
      const v = x.winner ? Math.sign(x.winner) * Infinity : evaluate ? evaluate(x) : positionValue(sim, x).score;
      if (!x.winner && !Number.isFinite(v)) throw new RangeError("Non-finite evaluation");
      const leaf = { lower: v, upper: v, line: [] };
      cache.set(id, leaf);
      return leaf;
    }
    const max = x.side === 1;
    const best = max ? Math.max : Math.min;
    let lower = max ? -Infinity : Infinity, upper = lower;
    let line: readonly string[] = [];
    let witness: number | undefined;
    for (const [key, edge] of sim.legal(x)) {
      if (transitions >= limits.transitions) {
        if (max) upper = Infinity;
        else lower = -Infinity;
        break;
      }
      transitions++;
      let child: Bound;
      if (cursor) {
        cursor.push(edge);
        try { child = visit(cursor.position, left - 1); }
        finally { cursor.pop(); }
      } else child = visit(sim.step(x, edge), left - 1);
      if (child.lower === child.upper && (witness === undefined ||
          (max ? child.lower > witness : child.lower < witness) ||
          (child.lower === witness && child.line.length + 1 < line.length))) {
        witness = child.lower;
        line = [key, ...child.line];
      }
      lower = best(lower, child.lower);
      upper = best(upper, child.upper);
      if (max ? lower === Infinity : upper === -Infinity) break;
    }
    const result = { lower, upper, line };
    if (lower === upper) cache.set(id, result);
    return result;
  }
  const bound = visit(cursor?.position ?? start, limits.commands);
  const exact = bound.lower === bound.upper;
  return { ...bound, exact, line: exact ? bound.line : undefined, transitions, hits };
}
