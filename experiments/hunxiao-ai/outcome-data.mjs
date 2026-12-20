import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createEnvironment } from "./environment.ts";
import { planner } from "../../apps/web/src/rooms/ai-challenge/tree/planner.js";
import { encodePlan, infer } from "../../apps/web/src/rooms/ai-challenge/tree/turn-net.js";
import { predict } from "../../apps/web/src/rooms/ai-challenge/tree/predict.js";
import models from "../../apps/web/src/rooms/ai-challenge/tree/value.json";
import net from "../../apps/web/src/rooms/ai-challenge/tree/turn-net.json";

const env = createEnvironment();
const [source, output] = process.argv.slice(2);
const read = file => JSON.parse(readFileSync(file, "utf8"));
const seen = new Set(), games = [];
function snapshot(state) {
  const sim = planner(state), t = sim.root;
  const x = encodePlan(sim, t, -1);
  const value = predict(models, x.slice(14, 28).concat(x.slice(0, 14)));
  const turn = (1 - infer(net, x).value) / 2;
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
  return { own: row(1), rival: row(-1), value, turn, team: env.team(state) };
}

function replay(moves) {
  const key = JSON.stringify(moves);
  if (seen.has(key)) return;
  seen.add(key);
  let state = env.initialState(), opening;
  const rows = [];
  for (const m of moves) {
    const before = state;
    state = env.step(state, m);
    if (state.result || state.turn.currentPlayerId === before.turn.currentPlayerId) continue;
    if (state.turn.round < 2) continue;
    opening ??= planner(state).root.a.join(",");
    rows.push(snapshot(state));
  }
  const winners = state.result?.winningTeamIds;
  if (winners?.length === 1 && rows.length)
    games.push({ opening, rows: rows.map(({ team, ...r }) => ({ ...r, y: +(team === winners[0]) })) });
}
for (const run of readdirSync(source).sort()) {
  const dir = join(source, run);
  if (!existsSync(join(dir, "verified.json"))) continue;
  for (const { key, seat, outcome } of read(join(dir, "verified.json")).games) {
    if (!/^hx(-|$)/.test(key) || outcome === "cutoff") continue;
    const game = read(join(dir, key + "-" + seat + ".json"));
    replay(game.setup.concat(game.moves));
  }
}
console.log(games.length, "games", new Set(games.map(g => g.opening)).size, "openings");
writeFileSync(output, JSON.stringify(games));
