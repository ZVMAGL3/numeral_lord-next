// K best solutions of a multiple-choice knapsack. One row per stack,
// one choice per total allocation (including zero). Different purchase
// orders of the same allocation are never expanded separately.
export function topAllocations(rows, funds, k, valid = () => true) {
  if (!rows.length) return funds ? [] : [[]];
  if (!k) return [];
  // Rolling scores and packed predecessor indices. For tied scores keep
  // the first k in ascending spend and previous-rank order.
  const stride = (funds + 1) * k;
  const take = new Uint32Array(rows.length * stride);
  let prev = new Float64Array(stride), next = new Float64Array(stride);
  prev.fill(-Infinity);
  prev[0] = 0;
  for (let r = 0; r < rows.length; r++) {
    if (!valid()) return [];
    next.fill(-Infinity);
    const gain = rows[r].gain, offset = r * stride;
    const start = r === rows.length - 1 ? funds : 0;
    for (let b = start; b <= funds; b++) {
      const lo = b * k, hi = lo + k - 1;
      for (let x = r ? 0 : b; x <= b; x++) {
        const base = (b - x) * k;
        for (let rank = 0; rank < k; rank++) {
          const value = prev[base + rank] + gain[x];
          if (value <= next[hi]) break;
          let j = hi;
          while (j > lo && next[j - 1] < value) {
            next[j] = next[j - 1];
            take[offset + j] = take[offset + j - 1];
            j--;
          }
          next[j] = value;
          take[offset + j] = base + rank;
        }
      }
    }
    const tmp = prev;
    prev = next;
    next = tmp;
  }
  const plans = [];
  for (let end = funds * k; end < stride && prev[end] > -Infinity; end++) {
    const plan = [];
    let index = end;
    for (let r = rows.length - 1; r >= 0; r--) {
      const parent = take[r * stride + index];
      const x = Math.floor(index / k) - Math.floor(parent / k);
      for (let j = 0; j < x; j++) plan.push(rows[r].i);
      index = parent;
    }
    plans.push(plan);
  }
  return plans;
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
