// Run with tsx from the repository root. Workers play independent games.
import { fork } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { coreTerrainCatalog as terrains, coreUnitCatalog as units, coreMatchConditionCatalog as conditions,
  createMatchFromMapCode } from "../../packages/core-content/src/index.ts";
import { applyIntent, getLegalIntents } from "../../packages/game-core/src/index.ts";
import { chooseAiIntent } from "../../apps/web/src/rooms/ai-challenge/tree/choose.js";
import { createTurnQueue } from "../../apps/web/src/rooms/ai-challenge/turn-queue.ts";
import { infer } from "../../apps/web/src/rooms/ai-challenge/tree/turn-net.js";

const dir = "node_modules/.cache/turn-league";
const tree = "apps/web/src/rooms/ai-challenge/tree/";
const read = file => JSON.parse(readFileSync(file, "utf8"));
const map = readFileSync("apps/web/src/rooms/ai-challenge-map.json", "utf8");
const arg = (name, fallback) => process.argv.find(s => s.startsWith("--" + name + "="))?.split("=")[1] ?? fallback;
const budget = +arg("nodes", 480);
const rounds = +arg("rounds", 36);
function rng(seed) {
  return () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
}

async function game({ seed, candidate, opponent, seat, training, baseline }) {
  const random = rng(seed);
  const old = baseline ? (await import(pathToFileURL(resolve(baseline, tree + "choose.js")).href)).chooseAiIntent : chooseAiIntent;
  let state = createMatchFromMapCode(map);
  const samples = [];
  const queue = createTurnQueue();
  const memory = new Map();
  while (!state.result && state.turn.round <= rounds && state.sequence < 1500) {
    const actor = state.players[state.turn.currentPlayerId];
    const ours = actor.seat === seat;
    const choose = ours || training ? chooseAiIntent : old;
    const options = { memory, maxNodes: baseline && !ours ? +arg("oldNodes", budget) : budget, net: ours || training ? candidate : opponent };
    let sample;
    if (training) {
      if (state.turn.round <= 6) options.random = random;
      options.record = rows => { sample = rows; };
    }
    // Identical randomized opening prefixes in both games of each seat pair.
    const opening = !training && state.sequence < seed % 5;
    const legal = opening ? getLegalIntents(state, terrains, units) : null;
    options.onPlan = (plan, alternatives) => queue.prepare(state, terrains, plan, alternatives);
    let m = legal ? legal[Math.floor(random() * legal.length)] : queue.take(state, terrains);
    if (!m) {
      const first = choose(state, terrains, units, conditions, options);
      m = queue.take(state, terrains) ?? first;
    }
    if (sample?.length && sample.some(k => k.n)) samples.push({ seat: actor.seat, rows: sample });
    const result = applyIntent(state, m, "league-" + state.sequence, terrains, units, conditions);
    if (!result.accepted) throw new Error(result.error.code);
    state = result.state;
  }
  const winner = Object.values(state.players).find(p => state.result?.winningTeamIds.includes(p.teamId))?.seat ?? 0;
  return { winner, seat, samples, commands: state.sequence };
}

function train(net, games, seed) {
  const random = rng(seed);
  const vector = n => Array.from({ length: n }, () => (random() - 0.5) * 0.3);
  const data = games.flatMap(g => g.samples.map(s => ({ ...s, z: !g.winner ? null : s.seat === g.winner ? 1 : -1 })));
  if (!data.length) throw new Error("No samples");
  const model = net ? structuredClone(net) : { w: Array.from({ length: 24 }, () => vector(data[0].rows[0].x.length)), p: vector(24), v: vector(24) };
  for (let epoch = 0; epoch < 6; epoch++) {
    for (let i = data.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [data[i], data[j]] = [data[j], data[i]];
    }
    for (const { rows, z } of data) {
      const pred = rows.map(r => infer(model, r.x));
      const peak = Math.max(...pred.map(p => p.policy));
      const logits = pred.map(p => Math.exp(p.policy - peak));
      const sum = logits.reduce((a, b) => a + b);
      const count = rows.reduce((n, r) => n + (r.loss ? 0 : r.n), 0);
      if (!count) continue;
      for (let i = 0; i < rows.length; i++) {
        const { hidden, value } = pred[i], { x, n, loss } = rows[i];
        const dp = logits[i] / sum - (loss ? 0 : n / count);
        // The outcome labels only the plan actually played. Truncations
        // train policy only, never teach the value head an invented draw.
        const dv = loss ? (value + 1) * (1 - value * value) :
          z !== null && rows[i].played ? (value - z) * (1 - value * value) : 0;
        for (let j = 0; j < hidden.length; j++) {
          const h = hidden[j], rate = 0.012 / (1 + epoch);
          const grad = rate * (model.p[j] * dp + model.v[j] * dv) * (1 - h * h);
          model.p[j] -= rate * dp * h;
          model.v[j] -= rate * dv * h;
          const weights = model.w[j];
          for (let k = 0; k < x.length; k++) weights[k] -= grad * x[k];
        }
      }
    }
  }
  return model;
}

async function batch(jobs) {
  const results = [];
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(jobs.length, +arg("workers", 4)) }, () => new Promise((done, fail) => {
    const worker = fork(fileURLToPath(import.meta.url), [...process.argv.slice(2), "--worker"]);
    worker.on("error", fail);
    worker.on("exit", code => code === 0 ? done() : fail(new Error("worker exited " + code)));
    function next() {
      if (index >= jobs.length) return worker.disconnect();
      const i = index++;
      worker.once("message", result => { results[i] = result; next(); });
      worker.send(jobs[i]);
    }
    next();
  })));
  return results;
}

async function run() {
  mkdirSync(dir, { recursive: true });
  let champion = read(tree + "turn-net.json");
  const pairs = +arg("pairs", 6);
  const baseline = arg("baseline", "");
  const seed = +arg("seed", 1307);
  const arena = (candidate, opponent, base, offset) => batch(Array.from({ length: pairs * 2 }, (_, i) =>
    ({ seed: offset + (i >> 1), candidate, opponent, baseline: base, seat: 1 + i % 2 })));
  function report(games) {
    const wins = games.filter(g => g.winner === g.seat).length;
    const losses = games.filter(g => g.winner && g.winner !== g.seat).length;
    console.log({ wins, losses, unfinished: games.length - wins - losses });
    return wins >= pairs && wins > losses;
  }
  for (let gen = 0; gen < +arg("iterations", 2); gen++) {
    const offset = seed + gen * 10000;
    const games = await batch(Array.from({ length: +arg("games", 16) }, (_, i) =>
      ({ seed: offset + i, candidate: champion, training: true })));
    console.log({ gen, finished: games.filter(g => g.winner).length, samples: games.reduce((n, g) => n + g.samples.length, 0) });
    const candidate = train(champion, games, offset);
    writeFileSync(dir + "/candidate-" + gen + ".json", JSON.stringify(candidate));
    if (report(await arena(candidate, champion, "", offset + 5000))) {
      champion = candidate;
      console.log("Promoted generation", gen);
    }
    writeFileSync(dir + "/champion.json", JSON.stringify(champion));
  }
  if (baseline) {
    console.log("Against baseline search");
    report(await arena(champion, null, baseline, seed + 900000));
  }
}
if (process.argv.includes("--worker")) process.on("message", async job => process.send(await game(job)));
else await run();
