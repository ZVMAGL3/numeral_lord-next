// Spend the late reinforcement budget where it can change an immediate
// trade. Preserve a garrison if dismantling it forfeits an affordable defense.
import { planner, aiIntentKey } from "./planner.js";
import { chooseAiIntent as search } from "./search.js";
import { getLegalIntents } from "@numeral-lord/game-core";
export { aiIntentKey };
export function chooseAiIntent(state, terrains, units, conditions, options = {}) {
  const start = performance.now();
  const legal = getLegalIntents(state, terrains, units).filter(m => !options.allowedRootKeys || options.allowedRootKeys.has(aiIntentKey(m)));
  if (legal.length < 2)
    return legal[0];
  const actor = state.turn.currentPlayerId;
  const funds = state.players[actor].reinforcementPoints;
  const sim = planner(state, options), t = sim.root;
  const { adj, base, idx, exposure, pressure } = sim;
  sim.threats(t, 1);
  const locked = new Set();
  let defend = -1, priority = 0;
  for (let i = 0; i < t.a.length; i++) {
    const hold = t.a[i];
    if (!base[i] || hold <= 0)
      continue;
    let strike = 0;
    for (const j of adj[i])
      strike = Math.max(strike, -t.a[j] - t.p[j]);
    const need = strike - hold;
    if (strike < 2 || need > funds)
      continue;
    if (hold >= 2 && strike >= funds + 1)
      locked.add(i);
    if (need >= 0 && need + 1 >= funds && strike > priority) {
      defend = i;
      priority = strike;
    }
  }
  let allowed = options.allowedRootKeys;
  const origin = m => m.unitId ? idx.get(state.units[m.unitId].cellId) : -1;
  if (state.turn.phase === "action" && locked.size) {
    const alternatives = legal.filter(m => !locked.has(origin(m)) || (m.type === "attack-unit" && base[idx.get(m.targetId)]));
    if (alternatives.length)
      allowed = new Set(alternatives.map(aiIntentKey));
  }
  if (state.turn.phase === "reinforcement") {
    // Six available counters suffice for all six neighbouring cells.
    // An empty last anchor also loses: survive the combined hits with >=1.
    let last = -1;
    for (let i = 0; i < t.a.length; i++)
      if (base[i] && t.a[i] > 0) {
        if (last >= 0) {
          last = -1;
          break;
        }
        last = i;
      }
    if (last >= 0 && pressure[last] >= t.a[last] && pressure[last] + 1 - t.a[last] === funds) {
      const save = legal.find(m => origin(m) === last);
      if (save)
        return save;
    }
    if (defend !== -1) {
      const urgent = legal.find(m => origin(m) === defend);
      if (urgent)
        return urgent;
    }
    if (funds <= 3) {
      let high = 0, protect;
      for (const move of legal) {
        const i = origin(move);
        if (i < 0 || t.a[i] !== 1 || !exposure[i])
          continue;
        // A single-point strike on a supply bridge also loses all downstream
        // income. Distinguish it from dispersed pressure on isolated cells.
        const downstream = adj[i].filter(j => t.p[j] && t.a[j] > 0 && !base[j] && adj[j].every(k => k === i || !t.p[k] || t.a[k] <= 0)).length;
        const worth = exposure[i] === 1 && downstream ? 6 + downstream : pressure[i] === 1 ? 4 : 0;
        if (worth > high) {
          high = worth;
          protect = move;
        }
      }
      if (protect)
        return protect;
    }
  }
  return search(state, terrains, units, conditions, { ...options, allowedRootKeys: allowed, maxTimeMs: Math.max(1, (options.maxTimeMs ?? Infinity) - (performance.now() - start)) });
}
