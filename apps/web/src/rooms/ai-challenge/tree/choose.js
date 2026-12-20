import { encodePlan, infer } from "./turn-net.js";
import weights from "./turn-net.json";
import { getLegalIntents } from "@numeral-lord/game-core";
import { planner, aiIntentKey } from "./planner.js";
import { plans } from "./search.js";
import { features } from "./features.js";
import { predict } from "./predict.js";
import models from "./value.json";

export { aiIntentKey };

// Values are always from the starting player's perspective. Keep terminal
// outcomes outside the range of both the model and the material estimate.
function evaluate(sim, plan, actor) {
  if (plan.winner) return plan.winner;
  const learned = actor * (2 * predict(models, features(sim, plan.t, actor)) - 1);
  const material = Math.tanh(sim.evaluate(plan.t, actor) / 55);
  return 0.99 * (0.55 * learned + 0.45 * material);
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
    const x = encodePlan(sim, plan.t, mover);
    const model = infer(net, x);
    const estimate = evaluate(sim, plan, -mover);
    const value = plan.winner || (net ? 0.8 * estimate + 0.2 * mover * model.value : estimate);
    const prior = model.policy + 2 * mover * estimate + (hints?.get(plan.first) ?? 0) * 0.4;
    return { ...plan, x, value, prior, side: -mover, n: 0, sum: 0, kids: null };
  });
  const peak = Math.max(...kids.map(k => k.prior));
  let total = 0;
  for (const k of kids) total += (k.prior = Math.exp(k.prior - peak));
  for (const k of kids) k.prior /= total;
  return kids;
}

function select(parent) {
  let best = -Infinity, selected;
  for (const k of parent.kids) {
    const q = k.n ? k.sum / k.n : k.value;
    const score = !k.n ? 10 + k.prior :
      parent.side * q + 1.55 * k.prior * Math.sqrt(parent.n + 1) / (1 + k.n);
    if (score > best) { best = score; selected = k; }
  }
  return selected;
}

export function chooseAiIntent(state, terrains, units, conditions, options = {}) {
  const sim = planner(state, options);
  const legal = getLegalIntents(state, terrains, units)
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
  const reused = prior && prior.signature === signature && prior.round + 1 === state.turn.round &&
    action && !bank && funds === income(sim.root, 1) && !sim.root.spent.some(Boolean) &&
    !sim.root.counter.some(Boolean) && prior.replies.find(k =>
      !k.winner && k.t.a.every((v, i) => v === sim.root.a[i]));
  const roots = plans(sim, sim.root, 1, funds, Math.floor(budget * (action ? 0.31 : 0.22)),
    5, { action, moves, hints });
  if (!roots.length) {
    const fallback = [...moves.keys()].sort((a, b) => hints.get(b) - hints.get(a))[0];
    return moves.get(fallback);
  }
  function commit(plan) {
    options.onPlan?.({ moves: plan.moves, buys: plan.buys, winner: plan.winner === 1 ? 1 : 0 });
    return moves.get(plan.first);
  }
  if (roots[0].winner) return commit(roots[0]);

  const net = options.net === undefined ? weights : options.net;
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
  for (let pass = 0; pass < 128 && sim.valid(budget); pass++) {
    const path = [root];
    let leaf = root;
    while (leaf.kids?.length && !leaf.winner && path.length <= 7) {
      leaf = select(leaf);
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
        const cap = Math.min(budget, sim.nodes + Math.min(share, 130 + 6 * points));
        variants = plans(sim, t, side, points, cap, 2);
        if (variants.length) cache.set(key, variants);
      }
      leaf.kids = children(sim, variants, side, net);
      if (leaf.kids.length) {
        if (leaf.kids[0].winner) leaf.winner = leaf.kids[0].winner;
        leaf = select(leaf);
        path.push(leaf);
      }
    }
    const result = leaf.winner || leaf.value;
    for (const node of path) {
      node.n++;
      node.sum += result;
    }
  }
  const score = k => k.winner || (k.n ? k.sum / k.n : k.value);
  const ranked = root.kids.sort((a, b) =>
    Number(a.winner === -1) - Number(b.winner === -1) || b.n - a.n || score(b) - score(a));
  options.inspect?.(ranked.map(k => ({ intent: moves.get(k.first), score: score(k) })), sim.nodes);
  let chosen = ranked[0];
  if (options.random) {
    const mass = ranked.map(k => k.winner === -1 ? 0 : k.n);
    let draw = options.random() * mass.reduce((a, b) => a + b, 0);
    for (let i = 0; i < mass.length; i++)
      if ((draw -= mass[i]) < 0) { chosen = ranked[i]; break; }
  }
  options.record?.(ranked.map(k => ({ x: k.x, n: k.n, loss: k.winner === -1, played: k === chosen })));
  if (chosen.kids?.length) memory?.set(actor, { signature, round: state.turn.round, replies: chosen.kids });
  return commit(chosen);
}
