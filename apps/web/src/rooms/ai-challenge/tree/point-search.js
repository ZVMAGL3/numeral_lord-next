import { createRoamerBoard } from "@numeral-lord/game-core";
import { coreTerrainMod } from "@numeral-lord/core-content";
import { turnMachine } from "./turn-machine.js";

// Keep the fallback independent of the legacy policy and evaluation modules.
function pointMachine(state, options) {
  const board = createRoamerBoard(state, { patterns: coreTerrainMod.spatialPatterns, rules: coreTerrainMod.rules });
  const stats = { chargeHits: 0 };
  const machine = turnMachine(board, stats, options);
  const code = m => {
    if (!m.unitId) return -1;
    const i = board.idx.get(state.units[m.unitId].cellId);
    return i * board.n + (m.type === "reinforce-unit" ? i : board.idx.get(m.destinationId ?? m.targetId));
  };
  return { ...board, machine, stats, code, budget: options.maxNodes, valid: machine.valid,
    get nodes() { return machine.nodes; } };
}

// Mirror Map::strike. A failed bounded probe yields no information.
function assault(sim, t, side, limit) {
  const bases = sim.hubs.filter(i => t.a[i] * side < 0);
  if (bases.length !== 1) return;
  const target = bases[0], ring = sim.adj[target];
  const live = (b, i) => b.a[i] * side > b.p[i] && !b.spent[i];
  if (!ring.some(i => live(t, i))) return;
  const near = [...new Set([...ring, ...ring.flatMap(i => sim.adj[i])])].sort((a,b) => a-b);
  let win;
  const path = [];
  function visit(b, moved) {
    if (path.length >= 7) return;
    for (const i of near) if (live(b, i)) for (const j of sim.adj[i]) {
      if (!sim.valid(limit)) return;
      const walk = !b.a[j];
      if (walk ? moved || !ring.includes(j) || path.length + 2 > 7 : j !== target) continue;
      const next = sim.machine.apply(b, i, j);
      path.push(i * sim.n + j);
      if (sim.hubs.some(k => next.a[k] * side > 0)) {
        if (next.a[target] * side < 0) visit(next, moved || walk);
        else if (!win || win.moves.length > path.length) win = { t: next, moves: path.slice() };
      }
      path.pop();
    }
  }
  visit(t, false);
  return win;
}

// Same command strata and stars-and-bars traversal as Rust Map::plans.
function plans(sim, t, side, funds, limit, cap, root) {
  const action = root?.action ?? true;
  const pass = Number(!action || !root || root.moves.has(-1));
  const first = action ? sim.actions(t, side).filter(m => !root || root.moves.has(m.code)) : [];
  const turn = sim.machine.start(t, side, funds, action);
  const terminal = (b, moves) => [{ t: sim.machine.finish(turn, b), first: moves[0], moves, buys: [], winner: side }];
  if (action) {
    const win = assault(sim, t, side, sim.nodes + Math.floor((limit - sim.nodes) / 5));
    if (win && first.some(m => m.code === win.moves[0])) return terminal(win.t, win.moves);
  }
  if (!pass && !first.length) return [];
  let seed = t.a.reduce((h, v) => Math.imul(h, 31) + v * side | 0, 1);
  function draw(n) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 2 ** 32);
  }
  const offset = draw(first.length), span = Math.max(1, Math.min(first.length, cap - pass));
  const lines = [], seen = new Set();
  for (let k = 0; k < cap * 3 && lines.length < cap && sim.valid(limit - funds); k++) {
    let b = t;
    const moves = [], rank = k % (span + pass);
    if (first.length && rank >= pass) {
      const slot = Math.floor((rank - pass) * first.length / span);
      let m = first[(slot + offset) % first.length];
      const mode = (k - pass) % 3;
      const length = mode === 0 ? sim.n : mode === 1 ? 1 : 2 + draw(first.length);
      while (m) {
        b = sim.machine.apply(b, m.i, m.j);
        moves.push(m.code);
        if (!sim.hubs.some(i => b.a[i] * side > 0)) break;
        if (!sim.hubs.some(i => b.a[i] * side < 0)) return terminal(b, moves);
        if (moves.length >= length || !sim.valid(limit - funds)) break;
        const row = sim.actions(b, side);
        if (!row.length) break;
        m = row[draw(row.length)];
      }
      if (!sim.hubs.some(i => b.a[i] * side > 0)) continue;
    }
    const slots = [], buys = [];
    for (let i = 0; i < sim.n; i++) if (b.p[i] && b.a[i] * side > 0) slots.push(i);
    if (funds && !slots.length) continue;
    let index = 0;
    while (buys.length < funds) {
      const left = funds - buys.length;
      if (draw(left + slots.length - 1 - index) < left) buys.push(slots[index]);
      else index++;
    }
    const code = action ? moves[0] ?? -1 : buys.length ? buys[0] * (sim.n + 1) : -1;
    if (root && !root.moves.has(code)) continue;
    sim.machine.beginGraph();
    const after = sim.machine.reinforce(b, side, funds, buys, limit);
    if (!after) break;
    const key = after.a.join(",");
    if (!seen.has(key)) {
      seen.add(key);
      const stopped = { ...turn };
      sim.machine.stop(stopped);
      lines.push({ t: sim.machine.handoff(stopped, after, funds), moves, buys, first: code, winner: 0 });
    }
    if (!first.length && (!funds || slots.length === 1)) break;
  }
  return lines;
}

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
  const sim = pointMachine(state, options);
  const actor = state.turn.currentPlayerId;
  const moves = new Map(options.legal.map(m => [sim.code(m), m]));
  const bank = Object.values(state.players).find(p => p.id !== actor).reinforcementPoints;
  const root = { t: sim.root, phase: state.turn.phase, side: 1, funds: state.players[actor].reinforcementPoints };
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
    const budget = initial ? 3200 : node.reply ? 1600 : Math.max(240, funds * 20);
    if (!initial && sim.nodes + budget > sim.budget) return [];
    const limit = Math.min(sim.budget, sim.nodes + budget);
    const capacity = initial ? 7 : node.reply ? 3 : 2;
    const lines = plans(sim, t, side, funds, limit, capacity,
      initial ? { action: node.phase === "action", moves } : undefined);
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
      const child = sim.machine.successor(plan, side, initial ? bank : 0);
      const key = child.phase + "/" + keyOf(child.t, child.side, child.funds);
      let next = table.get(key);
      if (!next) {
        next = child;
        next.reply = initial;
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
    options.inspect({ ...stats, machine: sim.machine.metrics(), commutations: sim.stats.commutations, nodes: sim.nodes, positions: table.size, depth: result?.depth ?? 0,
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
