// Both rows describe a fresh turn. Row 0 moves first.
export function features(sim, t, actor) {
  const { a, p } = t, { base, adj, land } = sim;
  const rows = [Array(14).fill(0), Array(14).fill(0)];
  for (let i = 0; i < a.length; i++) {
    if (!a[i])
      continue;
    const side = Math.sign(a[i]), r = rows[side === actor ? 0 : 1], v = Math.abs(a[i]), power = p[i];
    r[0] += v / 50;
    r[1] += power / 20;
    r[2] += Number(base[i]) / 2;
    r[3] += Number(!power) * v / 20;
    r[4] += Number(base[i]) * v / 15;
    let exits = 0, hit = 0, sum = 0, links = 0, kill = 0;
    for (const j of adj[i]) {
      if (!a[j]) {
        if (land[j])
          exits++;
        continue;
      }
      if (a[j] * side > 0) {
        links += p[j];
        continue;
      }
      const force = Math.max(0, Math.abs(a[j]) - p[j]);
      hit = Math.max(hit, force);
      sum += force;
      if (v - power >= Math.abs(a[j]))
        kill = Math.max(kill, base[j] ? 5 : p[j] ? 2 : 1);
    }
    r[5] += Math.min(exits, Math.max(0, v - power)) / 15;
    r[6] += Number(v > power) / 15;
    r[7] += Number(hit >= v) * power / 8;
    r[8] += Number(sum >= v && base[i]);
    r[9] += Number(sum >= v) * v / 16;
    r[10] += kill / 12;
    r[11] += Number(links === 1 && power && !base[i]) / 12;
    r[12] += Number(power && exits > 0) / 15;
    r[13] += Number(v === 1 && power) / 15;
  }
  return rows.flat();
}
