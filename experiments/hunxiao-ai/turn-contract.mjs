import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PositionSpace } from "./kernel-position.ts";
import { studyModel } from "./turn-projection.mjs";
import { applyCommand, createCommandFromIntent } from "../../packages/game-core/src/index.ts";
import { coreMatchConditionCatalog, coreTerrainCatalog, coreUnitCatalog } from "../../packages/core-content/src/index.ts";

const space = new PositionSpace(), env = space.env;
const roots = [];
let seed = 721;
const rand = n => Math.floor(((seed = (Math.imul(1664525,seed) + 1013904223) >>> 0) / 2**32)*n);
const traces = new Map();
function record(name, value) {
  if (!traces.has(name)) traces.set(name, createHash("sha256"));
  traces.get(name).update(JSON.stringify(value) + "\n");
}
const apply = (s,c) => applyCommand(s,c,coreTerrainCatalog,coreUnitCatalog,coreMatchConditionCatalog);
const events = new Set();
let accepted = 0, rejected = 0, continued = 0;
for (let game = 0; game < 4; game++) {
  let s = space.initial;
  for (let i = 0; i < 100 && s.turn.phase !== "finished"; i++) {
    const legal = env.legal(s);
    if (i % 12 === 0) roots.push(s);
    const attacks = legal.filter(a => a.type === "attack-unit");
    const pool = attacks.length ? attacks : legal;
    const chosen = pool[rand(pool.length)];
    let next;
    const original = JSON.stringify(s);
    for (const a of legal) {
      const cmd = createCommandFromIntent(s,a,"baseline-" + i);
      const result = apply(s,cmd);
      assert.ok(result.accepted);
      assert.equal(result.state.sequence,s.sequence+1);
      for (const e of result.events) events.add(e.type);
      if (result.outcome?.continuation) continued++;
      record(a.type,[cmd,result]);
      accepted++;
      if (a === chosen) next = result.state;
    }
    const first = createCommandFromIntent(s,chosen,"reject");
    for (const bad of [null,{ ...first, type:"unknown" }, { ...first, expectedSequence:s.sequence+1 },
        { ...first, actorId:"absent" }, { ...first, type:s.turn.phase === "action" ? "end-reinforcement-phase" : "end-action-phase" }]) {
      const result = apply(s,bad);
      assert.equal(result.accepted,false);
      assert.equal(result.state,s);
      record("rejected",result.error);
      rejected++;
    }
    assert.equal(JSON.stringify(s),original);
    s = next;
  }
}
// Last anchor falls. A remote roamer survives until elimination, whereas
// the one-point neighbour dies in the preceding power-loss pass.
for (const remote of [false,true]) {
  const cells = {}, units = {};
  for (const { unitId,...c } of Object.values(space.initial.cells)) cells[c.id] = c;
  const rows = [["1,1",1,1],["2,1",1,1],["1,0",2,3],["7,7",2,1]];
  if (remote) rows.push(["7,1",1,2]);
  for (const [cellId,seat,strength] of rows) {
    const id = "unit-" + cellId;
    cells[cellId].unitId = id;
    units[id] = { id,cellId,strength,ownerId:space.players[seat-1].id,definitionId:"core/roamer" };
  }
  const s = { ...space.initial, cells, units, turn:{ ...space.initial.turn,currentPlayerId:space.players[1].id } };
  const a = env.legal(s).find(a => a.type === "attack-unit" && a.targetId === "1,1");
  const cmd = createCommandFromIntent(s,a,"terminal");
  const result = apply(s,cmd);
  assert.ok(result.accepted);
  const names = result.events.map(e => e.type);
  assert.ok(names.includes("unit-destroyed") && names.at(-1) === "match-finished");
  assert.equal(names.includes("player-eliminated"),remote);
  assert.equal(result.outcome,undefined);
  const retry = apply(result.state,cmd);
  assert.equal(retry.error.code,"match-finished");
  record("terminal",[result,retry.error]);
}
const baseline = Object.fromEntries([...traces].map(([k,h]) => [k,h.digest("hex")]));
console.log({ accepted, rejected, continued, events:[...events], baseline });
// Freeze the observable JSON (including event order, IDs and continuation).
// A mismatch requires inspecting the changed results before updating this list.
assert.deepEqual(baseline,{
  "move-unit":"069ffe2343eb5ce48e40c8c5b51bc19e9d01f2a16d8da784aded6799785d49cb",
  "end-action-phase":"4d91cf5259d79dbbb78d10346bf66d9ce2080c0a0859ef0f9882f2073244d62f",
  rejected:"4b872bb0330bbd9dcd338f25bb4812ebc954f75dbd5a341ddeb1fcd8a33a1d66",
  "reinforce-unit":"53932b0cc01c6d9f404ac80205c4c9a6f7ef719731d764dc2807938a16c2c211",
  "end-reinforcement-phase":"da5150190bb8c57747b6ce6bdedb1985750b51d759f4f8880046d68434ea7fc8",
  "attack-unit":"5e438199f9927a54f6d7f01abcbc994b5223fe22d7a563bb3412e2236f44e1bc",
  terminal:"bb2781bc3aab126a99748169b82092fda99ed9b3bc0a718d32547b18f115a411"
});

if (process.argv.includes("--bench")) {
  // Count all two-command continuations from identical roots. Include root
  // conversion and legal generation. Do not retain any successor between runs.
  function run(compact) {
    const start = performance.now();
    let nodes = 0, sum = 0;
    for (const s of roots) {
      if (compact) {
        const m = studyModel(space,s);
        for (const a of m.legal(m.root).values()) {
          const child = m.step(m.root,a);
          for (const b of m.legal(child).values()) {
            const y = m.step(child,b);
            nodes++;
            sum += y.round + y.funds[y.side];
          }
        }
      } else {
        for (const a of env.legal(s)) {
          const child = env.step(s,a);
          for (const b of env.legal(child)) {
            const y = env.step(child,b);
            nodes++;
            sum += y.turn.round + y.players[y.turn.currentPlayerId].reinforcementPoints;
          }
        }
      }
    }
    return [performance.now()-start, nodes, sum];
  }
  const times = [[],[]];
  for (let i=0;i<6;i++) {
    const pair = (i%2 ? [1,0] : [0,1]).map(k => {
      const [ms,nodes,sum] = run(k);
      if (i) times[k].push(ms);
      return {nodes,sum};
    });
    assert.deepEqual(pair[0],pair[1]);
    if (!i) console.log({ roots:roots.length, ...pair[0] });
  }
  console.log("median ms [native, compact]",times.map(t => t.sort((a,b) => a-b)[2]));
}
