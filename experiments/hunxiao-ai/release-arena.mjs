// Run two trusted Vite builds of the challenge worker under Node 24.
// Each game has independent module state. Both seats get the same openings.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileFunction } from "node:vm";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { coreTerrainCatalog as terrains, coreUnitCatalog as units, coreMatchConditionCatalog as conditions,
  createMatchFromMapCode } from "../../packages/core-content/src/index.ts";
import { applyIntent, getLegalIntents } from "../../packages/game-core/src/index.ts";

const [oldDir, newDir, count = "12", workers = "4"] = process.argv.slice(2);
const thinkMs = Number(process.env.ARENA_THINK_MS ?? 5000);
if (!Number.isInteger(thinkMs) || thinkMs < 100 || thinkMs > 15000) throw Error("Invalid per-command time budget");
const map = readFileSync("apps/web/src/rooms/ai-challenge-map.json", "utf8");
function load(dir) {
  const names = readdirSync(dir).filter(s => /^ai-turn[.]worker-.*[.]js$/.test(s));
  if (names.length !== 1) throw Error("Expected one worker in " + dir);
  const [name] = names;
  const script = compileFunction(readFileSync(join(dir, name), "utf8"), ["self", "fetch"]);
  const weights = new Map();
  return () => {
    let reply;
    const self = { postMessage(data) { reply = data; } };
    script(self, async url => {
      const file = url.split("/").pop();
      if (!/^web-policy-[\w-]+[.]bin$/.test(file)) throw Error("Unexpected asset " + url);
      if (!weights.has(file)) weights.set(file, readFileSync(join(dir, file)));
      return new Response(weights.get(file));
    });
    return async state => {
      reply = undefined;
      await self.onmessage({ data: { state, terrains, challenge: true, thinkMs } });
      if (!reply?.intent) throw Error("Worker failed");
      return reply.intent;
    };
  };
}
function advance(state, intent) {
  const result = applyIntent(state, intent, "arena-" + state.sequence, terrains, units, conditions);
  if (!result.accepted) throw Error(result.error.code);
  return result.state;
}
function openings() {
  const seen = new Set(), rows = [];
  let seed = Number(process.env.ARENA_SEED ?? 175311);
  for (let i = 0; rows.length < +count && i < 500; i++) {
    let state = createMatchFromMapCode(map);
    for (let j = 0; j < i % 13 && !state.result; j++) {
      const legal = getLegalIntents(state, terrains, units);
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      state = advance(state, legal[Math.floor(seed / 4294967296 * legal.length)]);
    }
    const key = JSON.stringify([state.turn, state.players, Object.values(state.cells).map(c => {
      const u = state.units[c.unitId];
      return u && [u.ownerId, u.strength];
    })]);
    if (seen.has(key) || state.result) continue;
    seen.add(key);
    rows.push(state);
  }
  if (rows.length !== +count) throw Error("Insufficient distinct openings");
  return rows;
}
const starts = openings();
if (process.send) {
  const builds = [load(oldDir), load(newDir)];
  process.on("message", async id => {
    const seat = id % 2 + 1;
    let state = starts[id >> 1];
    const handoffs = [];
    const bots = builds.map(make => make()), time = [0, 0];
    while (!state.result && state.turn.round <= 36 && state.sequence < 1500) {
      const index = Number(state.players[state.turn.currentPlayerId].seat === seat);
      const start = performance.now();
      const intent = await bots[index](state);
      time[index] += performance.now() - start;
      const actor = state.turn.currentPlayerId;
      state = advance(state, intent);
      if (process.env.ARENA_SAMPLES && !state.result && actor !== state.turn.currentPlayerId && state.turn.round >= 2)
        handoffs.push(state);
    }
    const winner = Object.values(state.players).find(p => state.result?.winningTeamIds.includes(p.teamId));
    if (process.env.ARENA_SAMPLES && winner)
      writeFileSync(join(process.env.ARENA_SAMPLES, id + ".json"), JSON.stringify({ handoffs, winner: winner.teamId }));
    process.send({ id, seat, result: !winner ? 0 : winner.seat === seat ? 1 : -1,
      round: state.turn.round, commands: state.sequence, time: time.map(Math.round) });
  });
} else {
  const results = [];
  let id = 0;
  await Promise.all(Array.from({ length: +workers }, () => new Promise((done, fail) => {
    const worker = fork(fileURLToPath(import.meta.url), process.argv.slice(2));
    worker.on("error", fail);
    worker.on("exit", code => code ? fail(Error("worker exited " + code)) : done());
    worker.on("message", game => {
      console.log(JSON.stringify(game));
      results.push(game);
      next();
    });
    function next() {
      if (id < starts.length * 2) worker.send(id++);
      else worker.disconnect();
    }
    next();
  })));
  for (const seat of [1, 2, 0]) {
    const group = results.filter(r => !seat || seat === r.seat);
    console.log({ seat: seat || "all", wins: group.filter(r => r.result === 1).length,
      losses: group.filter(r => r.result === -1).length, unfinished: group.filter(r => !r.result).length });
  }
}
