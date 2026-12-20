// Only compare fresh turns predicted for the same player on this map.
// Each cell contributes signed sqrt(strength) and signed power. Keep
// anchors categorical: a single ownership change can decide the game.
function similarity(sim, predicted) {
  const t = sim.root;
  let dot = 0, left = 0, right = 0;
  for (let i = 0; i < sim.n; i++) {
    const a = t.a[i], b = predicted.a[i], sign = Math.sign(a) * Math.sign(b);
    if (sim.base[i] && Math.sign(a) !== Math.sign(b)) return 0;
    dot += sign * (Math.sqrt(Math.abs(a * b)) + t.p[i] * predicted.p[i]);
    left += Math.abs(a) + t.p[i];
    right += Math.abs(b) + predicted.p[i];
  }
  return dot / Math.sqrt(left * right);
}

// Transfer only a small ordering bonus. The current search computes every
// transition, visit count and outcome itself. A move must still be legal
// and both endpoints and their neighbours must agree exactly.
export function suggest(sim, replies, moves, hints) {
  const t = sim.root;
  const matches = i => t.a[i] === near.t.a[i] && t.p[i] === near.t.p[i];
  let near, best = 0.85;
  for (const reply of replies) {
    if (reply.winner || !reply.kids?.length) continue;
    const score = similarity(sim, reply.t);
    if (score > best) {
      near = reply;
      best = score;
    }
  }
  if (!near) return 0;
  const votes = new Map();
  let total = 0;
  for (const { first, n, winner } of near.kids) {
    if (winner === -1 || !n || first < 0 || !moves.has(first)) continue;
    total += n;
    const from = Math.floor(first / sim.n), to = first % sim.n;
    if (!matches(from) || !matches(to) || !sim.adj[from].every(matches) || !sim.adj[to].every(matches)) continue;
    votes.set(first, (votes.get(first) ?? 0) + n);
  }
  for (const [code, count] of votes) {
    const bonus = Math.min(1, (best - 0.85) / 0.15) * count / total;
    hints.set(code, hints.get(code) + bonus);
  }
  return votes.size;
}
