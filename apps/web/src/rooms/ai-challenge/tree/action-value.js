// Before buying, only differences between siblings at the same balance matter.
export function actionFeatures(sim, t, side, risk = [0, 0]) {
  const cuts = sim.cuts(t);
  const targets = [];
  let score = 0;
  for (const s of [side, -side]) {
    let target = -1, value = 0, loss = 0;
    for (let i = 0; i < sim.n; i++) {
      const v = s * t.a[i];
      if (v <= 0) continue;
      value += v + t.p[i];
      if (!t.p[i]) continue;
      for (const j of sim.adj[i]) {
        if (-s * t.a[j] - t.p[j] < v || (s !== side && t.spent[j])) continue;
        if (cuts[i] + 1 > loss) { loss = cuts[i] + 1; target = i; }
        break;
      }
    }
    targets.push(target);
    // A cut removes income from the target and all downstream stacks.
    // Downstream stacks also lose one soldier immediately.
    score += side * s * (value - risk[s === side ? 0 : 1] * (loss + Math.max(0, loss - 1)));
  }
  return { score, targets };
}
