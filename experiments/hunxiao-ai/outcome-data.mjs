import { actionFeatures } from "../../apps/web/src/rooms/ai-challenge/tree/action-value.js";
import { outcomeFeatures } from "../../apps/web/src/rooms/ai-challenge/tree/outcome.js";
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
  const [own, rival] = outcomeFeatures(sim, t, 1);
  return { own, rival, value, turn, team: env.team(state) };
}

function replay(moves) {
  const key = JSON.stringify(moves);
  if (seen.has(key)) return;
  seen.add(key);
  let state = env.initialState(), opening;
  const actions = [];
  let pending = [];
  const rows = [];
  for (const m of moves) {
    const before = state;
    if (process.argv[4] === "--actions" && state.turn.round >= 2 && state.turn.phase === "action") {
      const sim = planner(state);
      const x = actionFeatures(sim, sim.root, 1);
      const targets = x.targets.map(i => i < 0 ? null : Object.values(state.cells)[i].id);
      const row = { team: env.team(state), targets, lost: [null, null] };
      actions.push(row);
      pending.push(row);
    }
    state = env.step(state, m);
    if (!state.result && state.turn.currentPlayerId === before.turn.currentPlayerId) continue;
    for (const row of pending) {
      const ownTurn = env.team(before) === row.team;
      const cell = row.targets[ownTurn ? 1 : 0];
      if (cell) {
        const unit = state.units[state.cells[cell].unitId];
        row.lost[ownTurn ? 1 : 0] = Number(!unit || (state.players[unit.ownerId].teamId === row.team) === ownTurn);
      }
    }
    pending = pending.filter(row => env.team(before) === row.team);
    if (state.result) continue;
    if (state.turn.round < 2) continue;
    opening ??= planner(state).root.a.join(",");
    if (process.argv[4] !== "--actions") rows.push(snapshot(state));
  }
  const winners = state.result?.winningTeamIds;
  if (winners?.length === 1 && (rows.length || actions.length))
    games.push({ opening, rows: (actions.length ? actions : rows).map(({ team, targets, ...r }) => ({ ...r, y: +(team === winners[0]) })) });
}
for (const run of readdirSync(source).sort()) {
  if (process.argv[4] === "--arena") {
    if (!/^\d+[.]json$/.test(run)) continue;
    const { handoffs, winner } = read(join(source, run));
    if (!handoffs.length || handoffs[0].turn.round !== 2 || handoffs[0].players[handoffs[0].turn.currentPlayerId].seat !== 1) continue;
    const opening = planner(handoffs[0]).root.a.join(",");
    const rows = handoffs.map(snapshot).map(({ team, ...r }) => ({ ...r, y: +(team === winner) }));
    games.push({ opening, rows });
    continue;
  }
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
