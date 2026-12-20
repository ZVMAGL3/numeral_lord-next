// K best solutions of a multiple-choice knapsack. One row per stack,
// one choice per total allocation (including zero). Different purchase
// orders of the same allocation are never expanded separately.
export function topAllocations(rows, funds, k, valid = () => true) {
  let dp = Array.from({ length: funds + 1 }, () => []);
  dp[0].push({ value: 0 });
  for (const { i, gain } of rows) {
    if (!valid()) return [];
    const next = Array.from({ length: funds + 1 }, () => []);
    for (let b = 0; b <= funds; b++) {
      const best = next[b];
      for (let x = 0; x <= b; x++) {
        for (const prev of dp[b - x]) {
          const value = prev.value + gain[x];
          if (best.length === k && best[k - 1].value >= value) break;
          let j = best.length;
          while (j && best[j - 1].value < value) j--;
          best.splice(j, 0, { value, prev, i, x });
          if (best.length > k) best.pop();
        }
      }
    }
    dp = next;
  }
  return dp[funds].map(end => {
    const plan = [];
    for (let row = end; row.prev; row = row.prev)
      for (let n = 0; n < row.x; n++) plan.push(row.i);
    return plan;
  });
}

// Approximate the next income boundary in soldier units. A stack can use
// one projected route. Loss of supply costs a payment and at most one
// soldier per dependent stack. Overlapping routes are not independent,
// so only use this separable approximation to propose complete plans.
export function allocations(sim, t, side, funds, limit, count, guardLimit = limit - funds) {
  if (!funds) return [[]];
  if (funds > limit - sim.nodes || !sim.valid(limit)) return [];
  const ctx = sim.deployment(t, side);
  if (ctx.board === t && ctx.funds === funds && ctx.count >= count) return ctx.options;
  const { cuts, routes, exposure, pressure } = ctx;
  const { force, paths } = sim.defense(t, side, funds, guardLimit, ctx);
  if (paths.length) sim.replies.set(t, paths);
  const rows = [];
  for (const { i, hits, growth } of routes) {
    const before = t.a[i] * side;
    const danger = Math.max(exposure[i], pressure[i], force[i]);
    const gain = [];
    for (let x = 0; x <= funds; x++) {
      const strength = before + x;
      let projected = 0;
      for (const { cost } of growth)
        if (cost < strength) projected = Math.max(projected, cost);
      for (const { j, cost } of hits) {
        const remaining = strength - cost + t.a[j] * side;
        if (remaining < 0) continue;
        const loss = t.p[j] + 2 * cuts[j];
        const occupied = Number(remaining > 0 && sim.land[j]);
        projected = Math.max(projected, loss + occupied);
      }
      gain.push(strength > danger ? projected : -(t.p[i] + 2 * cuts[i]));
    }
    rows.push({ i, gain });
  }
  const options = topAllocations(rows, funds, count, () => sim.valid(limit));
  Object.assign(ctx, { board: t, funds, count, options });
  return options;
}
