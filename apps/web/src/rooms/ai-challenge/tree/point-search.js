import { planner, aiIntentKey } from "./planner.js";
import { plans } from "./search.js";

// Measured immediately after both sides have spent their points, before
// crediting the next player. +/-1 is reserved for actual elimination.
export function balance(t) {
  let diff = 0, total = 0;
  for (const v of t.a) {
    diff += v;
    total += Math.abs(v);
  }
  return total ? diff / total : 0;
}

// Alpha-beta on an immutable, compressed graph of whole turns. Only exact
// values at the same horizon can be shared. A cutoff is a bound, not a score.
export function solve(root, expand, valid, maxDepth, stats) {
  const stop = Symbol("incomplete");
  let answer;
  function visit(node, left, alpha, beta) {
    if (node.winner || !left) return { score: node.winner || node.points };
    if (!valid()) throw stop;
    const cached = node.exact?.get(left);
    if (cached) {
      stats.hits++;
      return cached;
    }
    if (!node.kids) node.kids = expand(node);
    if (!node.kids?.length) throw stop;
    const low = alpha, high = beta;
    let best;
    const first = node.preferred;
    const consider = edge => {
      const child = visit(edge.next, left - 1, alpha, beta);
      if (!best || node.side * (child.score - best.score) > 0)
        best = { score: child.score, edge, child };
      if (node.side > 0) alpha = Math.max(alpha, best.score);
      else beta = Math.min(beta, best.score);
    };
    if (first) consider(first);
    for (const edge of node.kids) {
      if (edge === first) continue;
      if (alpha >= beta) { stats.cutoffs++; break; }
      consider(edge);
    }
    node.preferred = best.edge;
    if (best.score > low && best.score < high) {
      node.exact ??= new Map();
      node.exact.set(left, best);
    }
    return best;
  }
  // Search the previous principal variation first at each deeper horizon.
  // Never compare an unfinished deeper branch with a shallower sibling.
  for (let depth = 2; depth <= maxDepth; depth += 2) {
    try {
      const result = visit(root, depth, -Infinity, Infinity);
      answer = { ...result, depth };
      if (Math.abs(result.score) === 1) break;
    } catch (error) {
      if (error !== stop) throw error;
      break;
    }
  }
  return answer;
}

export function choosePointTurn(state, options) {
  const sim = planner(state, { ...options, pointsOnly: true });
  const actor = state.turn.currentPlayerId;
  const moves = new Map(options.legal.map(m => [sim.code(m), m]));
  const hints = new Map(options.legal.map(m => [sim.code(m), options.rootHints?.get(aiIntentKey(m)) ?? 0]));
  const bank = Object.values(state.players).find(p => p.id !== actor).reinforcementPoints;
  const root = { t: sim.root, side: 1, funds: state.players[actor].reinforcementPoints };
  // Re-root only a fresh, exact handoff, never reuse a prior depth's value.
  // Retain plain plan lists, not old nodes or their parents.
  const previous = options.memory?.get(actor);
  options.memory?.delete(actor);
  const signature = JSON.stringify([state.board, state.settings, Object.values(state.cells).map(c => [c.id, c.terrainId])]);
  const fresh = previous?.signature === signature && previous.round + 1 === state.turn.round &&
    !bank && state.turn.phase === "action" && !sim.root.spent.some(Boolean) && !sim.root.counter.some(Boolean);
  const keyOf = (t, side, funds) => side + "/" + funds + "/" + t.a.join(",");
  const reuse = fresh && previous.replies.get(keyOf(root.t, 1, root.funds));
  const table = new Map();
  const stats = { hits: 0, cutoffs: 0, merged: 0, reused: 0 };
  function expand(node) {
    const { t, side, funds } = node;
    const initial = node === root;
    const limit = Math.min(sim.budget, sim.nodes + (initial ? 3200 : node.reply ? 1600 : Math.max(240, funds * 20)));
    const capacity = initial ? 7 : node.reply ? 3 : 2;
    const lines = plans(sim, t, side, funds, limit, initial || node.reply ? 5 : 2,
      initial ? { action: state.turn.phase === "action", moves, hints } : undefined, capacity);
    // An interrupted expansion may omit the opponent's strongest reply.
    // Discard that iteration instead of backing up a partial candidate set.
    if (!initial && !sim.valid(sim.budget)) return [];
    if (initial && reuse && !lines[0]?.winner) {
      const seen = new Set(lines.map(p => p.t.a.join(",")));
      for (const plan of reuse) {
        if (moves.has(plan.first) && !seen.has(plan.t.a.join(","))) {
          lines.push(plan);
          stats.reused++;
        }
      }
    }
    const edges = [];
    for (const plan of lines) {
      let income = initial ? bank : 0;
      for (let i = 0; i < sim.n; i++) if (side * plan.t.a[i] < 0) income += plan.t.p[i];
      const key = keyOf(plan.t, -side, income);
      let next = table.get(key);
      if (!next) {
        next = { reply: initial, side: -side, funds: income, t: plan.t, winner: plan.winner, points: balance(plan.t) };
        table.set(key, next);
      } else stats.merged++;
      edges.push({ plan, next });
    }
    return edges;
  }
  const result = solve(root, expand, () => sim.valid(sim.budget), options.maxDepth ?? 12, stats);
  const plan = (result?.edge ?? root.kids?.[0])?.plan;
  if (options.inspect) {
    const pv = [];
    for (let r = result; r?.edge; r = r.child) pv.push(r.edge.plan);
    options.inspect({ ...stats, commutations: sim.stats.commutations, nodes: sim.nodes, positions: table.size, depth: result?.depth ?? 0,
      score: result?.score, pv });
  }
  if (!plan) return moves.get(-1) ?? options.legal[0];
  const replies = new Map();
  for (const { next } of result?.edge.next.kids ?? []) {
    if (!next.winner && next.kids?.length)
      replies.set(keyOf(next.t, next.side, next.funds), next.kids.map(edge => edge.plan));
  }
  options.onPlan?.({ ...plan, finish: () => {
    if (replies.size) options.memory?.set(actor, { signature, round: state.turn.round, replies });
  } }, []);
  return moves.get(plan.first);
}
