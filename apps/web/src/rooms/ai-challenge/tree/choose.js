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
  const roots = plans(sim, sim.root, 1, funds, Math.floor(budget * (action ? 0.39 : 0.23)),
    5, { action, moves, hints });
  if (!roots.length) {
    const fallback = [...moves.keys()].sort((a, b) => hints.get(b) - hints.get(a))[0];
    return moves.get(fallback);
  }
  if (roots[0].winner) return moves.get(roots[0].first);

  // Policy affects ordering. The value after the worst sampled response
  // decides between deployments, even when both begin with the same move.
  for (const r of roots) r.score = evaluate(sim, r, -1);
  roots.sort((a, b) => b.score - a.score || hints.get(b.first) - hints.get(a.first));
  // Reserve a place for a different first command before filling remaining
  // slots with alternative deployments of the same action line.
  const firsts = new Set();
  const shortlist = [];
  for (const r of roots) {
    if (firsts.has(r.first)) continue;
    firsts.add(r.first);
    shortlist.push(r);
    if (shortlist.length === 5) break;
  }
  for (const r of roots) {
    if (shortlist.length === 5) break;
    if (!shortlist.includes(r)) shortlist.push(r);
  }
  const replyLimit = Math.floor(budget * 0.77);
  for (const [index, r] of shortlist.entries()) {
    const limit = sim.nodes + Math.floor((replyLimit - sim.nodes) / (shortlist.length - index));
    const replies = plans(sim, r.t, -1, bank + income(r.t, -1), limit, 3);
    if (!replies.length) break;
    for (const reply of replies) reply.score = evaluate(sim, reply, 1);
    replies.sort((a, b) => a.score - b.score);
    r.replies = replies;
    r.score = replies[0].score;
  }
  // Extend the two strongest refutations. Only back up a deeper layer when
  // all surviving candidates have had an equal chance to answer.
  const continuations = shortlist.flatMap(r => r.replies?.slice(0, 2) ?? []).filter(r => !r.winner);
  if (shortlist.every(r => r.replies)) {
    for (const [index, reply] of continuations.entries()) {
      const limit = sim.nodes + Math.floor((budget - sim.nodes) / (continuations.length - index));
      const answers = plans(sim, reply.t, 1, income(reply.t, 1), limit, 2);
      if (!answers.length) break;
      reply.next = Math.max(...answers.map(a => evaluate(sim, a, -1)));
    }
    if (continuations.every(r => r.next !== undefined)) {
      for (const r of shortlist) {
        r.score = Math.min(...r.replies.slice(0, 2).map(reply =>
          reply.winner ? reply.score : 0.35 * reply.score + 0.65 * reply.next));
      }
    }
  }
  const examined = shortlist.filter(r => r.replies);
  const pool = examined.length && examined[0].score > -1 ? examined : shortlist;
  const ranked = pool.sort((a, b) => b.score - a.score);
  options.inspect?.(ranked.map(r => ({ intent: moves.get(r.first), score: r.score })), sim.nodes);
  return moves.get(ranked[0].first);
}
