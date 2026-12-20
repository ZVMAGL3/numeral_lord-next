import { powerCuts } from "@numeral-lord/game-core";
import { features } from "./features.js";

// Both heads see the candidate handoff from the mover's perspective.
// Include threatened downstream income and available force at enemy anchors.
export function encodePlan(sim, t, side) {
  const x = features(sim, t, side);
  const cuts = sim.cuts ? sim.cuts(t) : powerCuts(sim, { t });
  const { a, p } = t;
  for (const s of [side, -side]) {
    let loss = 0, mobile = 0, siege = 0, breach = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i] * s <= 0) continue;
      mobile += Math.abs(a[i]) - p[i];
      let force = 0;
      for (const j of sim.adj[i]) force += Math.max(0, -a[j] * s - p[j]);
      if (force >= Math.abs(a[i])) loss = Math.max(loss, cuts[i]);
      if (sim.base[i]) {
        siege += force;
        breach += Number(force >= Math.abs(a[i]));
      }
    }
    x.push(loss / 8, mobile / 30, siege / 12, breach);
  }
  return x;
}

export function infer(net, x) {
  if (!net) return { policy: 0, value: 0 };
  const hidden = net.w.map(row => Math.tanh(row.reduce((v, w, i) => v + w * x[i], 0)));
  const dot = row => row.reduce((v, w, i) => v + w * hidden[i], 0);
  return { hidden, policy: dot(net.p), value: Math.tanh(dot(net.v)) };
}
