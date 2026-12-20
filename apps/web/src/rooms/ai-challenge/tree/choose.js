import { suggest } from "./similarity.js";
import { encodePlan, infer } from "./turn-net.js";
import weights from "./turn-net.json";
import { getLegalIntents } from "@numeral-lord/game-core";
import { planner, aiIntentKey } from "./planner.js";
import { plans } from "./search.js";
import { outcomeValue } from "./outcome.js";

export { aiIntentKey };

// Only fresh handoffs are shared across paths. The signed board determines
// supply. No counter or exhaustion survives, and model inputs exclude cash.
// Path-dependent visits, root policy hints and exploration stay on edges.
function assessment(sim, plan, mover, net) {
  if (plan.winner) return { x: [], value: plan.winner, policy: 0 };
  const key = mover + "/" + plan.t.a.join(",");
  const prior = sim.assessments.get(key);
  if (prior) {
    sim.stats.inferenceHits++;
    return prior;
  }
  sim.stats.inferred++;
  const x = encodePlan(sim, plan.t, mover);
  const model = infer(net, x);
  // The next actor moves first in the training data. Sign the prediction
  // for the root player, reserving exact +/-1 for proven terminal outcomes.
  const prediction = -mover * outcomeValue(sim, plan.t, -mover);
  const value = Math.max(-1 + Number.EPSILON, Math.min(1 - Number.EPSILON, prediction));
  const result = { x, value, policy: model.policy };
  if (sim.assessments.size >= 1024) sim.assessments.delete(sim.assessments.keys().next().value);
  sim.assessments.set(key, result);
  return result;
}

function income(t, side) {
  let points = 0;
  for (let i = 0; i < t.a.length; i++)
    if (side * t.a[i] > 0) points += t.p[i];
  return points;
}

// PUCT over completed turns. Q is always signed for the starting player.
// A child represents a handoff, so its side is the next decision maker.
function children(sim, candidates, mover, net, hints) {
  const kids = candidates.map(plan => {
    const { x, value, policy } = assessment(sim, plan, mover, net);
    const prior = policy + mover * value + (hints?.get(plan.first) ?? 0);
    return { ...plan, x, value, prior, side: -mover, n: 0, sum: 0, kids: null };
  });
  const peak = Math.max(...kids.map(k => k.prior));
  let total = 0;
  for (const k of kids) total += (k.prior = Math.exp(k.prior - peak));
  for (const k of kids) k.prior /= total;
  return kids;
}

// Index the small candidate set by individual commands. Intermediate
// nodes retain the mover's sign. Only a completed turn changes perspective.
function indexTurns(parent) {
  if (parent.prefix) return parent.prefix;
  const root = { children: new Map(), n: 0, sum: 0, prior: 0, plans: parent.kids };
  for (const plan of parent.kids) {
    const codes = [...plan.moves, -1, ...plan.buys.map(i => -2 - i)];
    let node = root;
    for (const code of codes) {
      if (!node.children.has(code))
        node.children.set(code, { children: new Map(), n: 0, sum: 0, prior: 0, plans: [] });
      node = node.children.get(code);
      node.n += plan.n;
      node.sum += plan.sum;
      node.prior += plan.prior;
      node.plans.push(plan);
    }
    node.leaf = plan;
  }
  parent.prefix = root;
  return root;
}

function select(parent, prefixes) {
  let node = indexTurns(parent);
  while (!node.leaf) {
    let best = -Infinity, selected;
    for (const k of node.children.values()) {
      // A forced loss needs no further allocation once a live alternative
      // exists. Keep its recorded score on this edge for reporting.
      if (k.plans.every(p => p.winner === -parent.side) &&
          node.plans.some(p => p.winner !== -parent.side)) continue;
      const q = k.n ? k.sum / k.n : k.plans[0].value;
      const prior = k.prior / (node.prior || 1);
      const score = k.plans.some(p => !p.n) ? 10 + prior :
        parent.side * q + 1.55 * prior * Math.sqrt((node.n || parent.n) + 1) / (1 + k.n);
      if (score > best) { best = score; selected = k; }
    }
    node = selected;
    prefixes.push(node);
  }
  return node.leaf;
}

export function chooseAiIntent(state, terrains, units, conditions, options = {}) {
  const sim = planner(state, options);
  const legal = (options.legal ?? getLegalIntents(state, terrains, units))
    .filter(m => !options.allowedRootKeys || options.allowedRootKeys.has(aiIntentKey(m)));
  if (legal.length < 2) return legal[0];
  const moves = new Map(legal.map(m => [sim.code(m), m]));
  const hints = new Map(legal.map(m => [sim.code(m), options.rootHints?.get(aiIntentKey(m)) ?? 0]));
  const action = state.turn.phase === "action";
  const actor = state.turn.currentPlayerId;
  const funds = state.players[actor].reinforcementPoints;
  const bank = Object.values(state.players).find(p => p.id !== actor).reinforcementPoints;
  const budget = sim.budget;
  const memory = options.memory;
  const signature = JSON.stringify([actor, state.board, state.settings,
    Object.values(state.cells).map(c => [c.id, c.terrainId])]);
  const prior = memory?.get(actor);
  memory?.delete(actor);
  // A turn macro has a fresh counter/exhaustion state after handoff.
  // Only reuse the same player's perspective after both sides spent their funds.
  const net = options.net === undefined ? weights : options.net;
  const compatible = prior && prior.signature === signature && prior.net === net && prior.round + 1 === state.turn.round;
  sim.assessments = compatible ? prior.assessments : new Map();
  const fresh = compatible && action && !bank && funds === income(sim.root, 1) &&
    !sim.root.spent.some(Boolean) && !sim.root.counter.some(Boolean);
  const reused = fresh && prior.replies.find(k =>
      !k.winner && k.t.a.every((v, i) => v === sim.root.a[i]));
  sim.stats.reusedVisits = reused?.n ?? 0;
  sim.stats.similarHints = fresh && !reused ? suggest(sim, prior.replies, moves, hints) : 0;
  // Grow branch capacity with available work and legal alternatives.
  // Square-root widening leaves budget for both coverage and revisits.
  const width = Math.max(1, Math.ceil(Math.sqrt(Math.min(moves.size + funds, Math.sqrt(budget)))));
  const roots = plans(sim, sim.root, 1, funds, Math.floor(budget * (action ? 0.31 : 0.22)),
    width, { action, moves, hints });
  if (!roots.length) {
    const fallback = [...moves.keys()].sort((a, b) => hints.get(b) - hints.get(a))[0];
    options.metrics?.(sim.stats);
    return moves.get(fallback);
  }
  function commit(plan, alternatives = [plan]) {
    options.metrics?.(sim.stats);
    const assessments = sim.assessments;
    const describe = k => ({ moves: k.moves, buys: k.buys, winner: k.winner === 1 ? 1 : 0,
      visits: k.n ?? 1, value: k.winner || (k.n ? k.sum / k.n : k.value ?? 0),
      finish: () => {
        if (k.kids?.length) memory?.set(actor, { signature, round: state.turn.round, net, assessments, replies: k.kids });
      } });
    options.onPlan?.(describe(plan), alternatives.filter(k => k !== plan && k.winner !== -1 && k.n).map(describe));
    return moves.get(plan.first);
  }
  if (roots[0].winner) return commit(roots[0]);

  const root = { side: 1, kids: children(sim, roots, 1, net, hints), n: 0, sum: 0 };
  if (reused) {
    // Merge exact successor boards, retaining statistics and descendants
    // while allowing the wider root search to propose additional moves.
    root.n = reused.n;
    root.sum = reused.sum;
    for (const child of reused.kids ?? []) {
      if (!moves.has(child.first)) continue;
      const next = root.kids.find(k => k.t.a.every((v, i) => v === child.t.a[i]));
      if (next) {
        next.n = child.n;
        next.sum = child.sum;
        next.kids = child.kids;
        next.winner = child.winner;
      } else root.kids.push(child);
    }
    const total = root.kids.reduce((sum, k) => sum + k.prior, 0);
    for (const k of root.kids) k.prior /= total;
  }
  if (options.random) {
    // Exploration is restricted to training.
    const noise = root.kids.map(() => -Math.log(Math.max(1e-9, options.random())));
    const sum = noise.reduce((a, b) => a + b);
    root.kids.forEach((k, i) => { k.prior = 0.75 * k.prior + 0.25 * noise[i] / sum; });
  }
  const cache = new Map();
  let stalled = 0;
  for (let pass = 0; pass < budget && sim.valid(budget); pass++) {
    if (root.kids.every(k => k.winner === -1)) break;
    const path = [root], prefixes = [];
    const before = sim.nodes;
    let leaf = root;
    while (leaf.kids?.length && !leaf.winner && path.length <= 7) {
      leaf = select(leaf, prefixes);
      path.push(leaf);
    }
    if (!leaf.winner && !leaf.kids && path.length <= 7) {
      const { side, t } = leaf;
      const points = income(t, side) + (path.length === 2 ? bank : 0);
      const key = side + "/" + points + "/" + t.a.join(",");
      let variants = cache.get(key);
      if (!variants) {
        const remaining = budget - sim.nodes;
        const share = Math.floor(remaining / Math.max(1, root.kids.length - pass));
        const cap = Math.min(budget, sim.nodes + Math.min(share, Math.max(
          Math.floor(budget / 32), sim.actions(t, side).length * Math.max(1, points))));
        variants = plans(sim, t, side, points, cap, Math.max(1, Math.ceil((cap - sim.nodes) ** 0.25)));
        // A partial expansion at a budget boundary is not authoritative.
        if (variants.length && sim.valid(cap)) cache.set(key, variants);
      } else sim.stats.expansionHits++;
      leaf.kids = children(sim, variants, side, net);
      if (leaf.kids.length) {
        if (leaf.kids[0].winner) leaf.winner = leaf.kids[0].winner;
        leaf = select(leaf, prefixes);
        path.push(leaf);
      }
    }
    // Stop after repeated visits without new engine transitions.
    stalled = before === sim.nodes ? stalled + 1 : 0;
    if (stalled > root.kids.length) break;
    const result = leaf.winner || leaf.value;
    for (const node of [...path, ...prefixes]) {
      node.n++;
      node.sum += result;
    }
  }
  const score = k => k.winner || (k.n ? k.sum / k.n : k.value);
  const ranked = root.kids.sort((a, b) =>
    Number(a.winner === -1) - Number(b.winner === -1) || b.n - a.n || score(b) - score(a));
  options.inspect?.(ranked.map(k => ({
    intent: moves.get(k.first), score: score(k), visits: k.n,
    winProbability: (1 + score(k)) / 2, moves: k.moves, buys: k.buys
  })), sim.nodes);
  let chosen = ranked[0];
  if (options.random) {
    const mass = ranked.map(k => k.winner === -1 ? 0 : k.n);
    let draw = options.random() * mass.reduce((a, b) => a + b, 0);
    for (let i = 0; i < mass.length; i++)
      if ((draw -= mass[i]) < 0) { chosen = ranked[i]; break; }
  }
  if (!options.random) {
    // Aggregate visits for a shared action before resolving later choices.
    let branch = indexTurns(root);
    while (!branch.leaf) {
      const choices = [...branch.children.values()].map(k => {
        const valid = k.plans.filter(p => !p.winner && p.n);
        return { k, n: valid.reduce((sum, p) => sum + p.n, 0), sum: valid.reduce((sum, p) => sum + p.sum, 0) };
      }).filter(c => c.n);
      if (!choices.length) break;
      branch = choices.sort((a, b) => b.n - a.n || b.sum - a.sum)[0].k;
    }
    chosen = branch.leaf ?? chosen;
  }
  options.record?.(ranked.map(k => ({ x: k.x, n: k.n, loss: k.winner === -1, played: k === chosen })));
  return commit(chosen, options.random ? [chosen] : ranked);
}
