import beta from "./outcome.json";

// Fresh handoff. Keep acting and waiting sides distinct, in training order.
export function outcomeFeatures(sim, t, actor) {
  const cuts = sim.cuts(t);
  const row = side => {
    let troops = 0, income = 0, anchors = 0, exposed = 0, loss = 0, mobile = 0, isolated = 0;
    const expansion = new Set(), attacks = new Set();
    for (let i = 0; i < sim.n; i++) {
      const v = side * t.a[i];
      if (v <= 0) continue;
      troops += v;
      income += t.p[i];
      anchors += +sim.base[i];
      if (!t.p[i]) isolated += v;
      if (t.p[i] && sim.adj[i].some(j => -side * t.a[j] - t.p[j] >= v)) {
        exposed++;
        loss = Math.max(loss, cuts[i] + 1);
      }
      if (v <= t.p[i]) continue;
      mobile++;
      for (const j of sim.adj[i]) {
        if (!t.a[j] && sim.land[j]) expansion.add(j);
        if (t.a[j] * side < 0 && v - t.p[i] >= Math.abs(t.a[j])) attacks.add(j);
      }
    }
    return [troops, income, anchors, exposed, loss, mobile, isolated, expansion.size, attacks.size];
  };
  return [row(actor), row(-actor)];
}

export function outcomeValue(sim, t, actor) {
  const [own, rival] = outcomeFeatures(sim, t, actor);
  let logit = beta[0];
  for (let i = 0; i < own.length; i++)
    logit += own[i] * beta[i + 1] + rival[i] * beta[i + 1 + own.length];
  return Math.tanh(logit / 2);
}
