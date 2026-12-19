import assert from "node:assert/strict";
import { countRoutes, plainRoutes } from "./frontier.mjs";
import { readFileSync } from "node:fs";

const factor = (...paths) => ({ paths: paths.map(cells => ({ cells })) });
const sum = (counts, field) => [...counts.values()].reduce((s,v) => s + v[field], 0n);
function check(rows) {
  const result = countRoutes(rows);
  const expected = new Map();
  function walk(i, used, ways) {
    if (i === rows.length) {
      const value = expected.get(used.size) ?? { tuples: 0n, histories: 0n };
      value.tuples++;
      value.histories += ways;
      expected.set(used.size, value);
      return;
    }
    walk(i + 1, used, ways);
    for (const { cells } of rows[i].paths) {
      if (cells.some(c => used.has(c))) continue;
      const next = new Set([...used, ...cells]);
      let n = ways;
      for (let j = used.size + 1; j <= next.size; j++) n *= BigInt(j);
      for (let j = 2; j <= cells.length; j++) n /= BigInt(j);
      walk(i + 1, next, n);
    }
  }
  walk(0, new Set(), 1n);
  assert.deepEqual(result.counts, expected);
  assert.ok(result.peakMasks <= 2 ** result.width);
  return result;
}
check([]);
check([factor([1,2],[2,1]), factor([2],[3]), factor([4])]);
assert.throws(() => countRoutes([factor([1])], 0), /budget/);
assert.throws(() => countRoutes(Array(19).fill(factor([1]))), /budget/);

// All labelled simple graphs on five origins. A shared destination per edge.
// Independent order oracle enumerates all 120 permutations.
function permutations(ids) {
  if (!ids.length) return [[]];
  return ids.flatMap(i => permutations(ids.filter(j => i !== j)).map(p => [i,...p]));
}
const ids = [0,1,2,3,4], orders = permutations(ids);
const edges = ids.flatMap(i => ids.slice(i+1).map(j => [i,j]));
for (let graph = 0; graph < 1024; graph++) {
  const active = edges.filter((_,k) => graph & (1 << k));
  const rows = ids.map(i => factor(...active.filter(e => e.includes(i)).map(e => [e.join("-")])));
  const { width, order } = check(rows);
  function cost(p) {
    return Math.max(...ids.map(k => active.filter(([i,j]) =>
      (p.indexOf(i) < k) !== (p.indexOf(j) < k)).length));
  }
  assert.equal(width, Math.min(...orders.map(cost)));
  assert.equal(cost(order), width);
}
console.log("1024 graphs passed");
for (const chain of [false,true]) {
  const rows = Array.from({length:12}, (_,i) =>
    factor([5*i+1],[5*i+2],[5*i+3],[chain ? 5*i+6 : 5*i+4]));
  const { counts, width, peakMasks, transitions } = countRoutes(rows);
  const tuples = sum(counts, "tuples");
  assert.equal(tuples, chain ? 153027601n : 244140625n);
  console.log({ chain, width, peakMasks, transitions, tuples, histories: sum(counts,"histories") });
}

if (process.argv.includes("--native")) {
  const { PositionSpace } = await import("./kernel-position.ts");
  const { getPoweredUnitIds } = await import("../../packages/game-core/src/index.ts");
  const space = new PositionSpace(), env = space.env;
  function board(rows) {
    const s = { ...space.initial, cells: {}, units: {} };
    for (const [k,{ unitId, ...cell }] of Object.entries(space.initial.cells)) s.cells[k] = cell;
    for (const [cellId,seat,strength] of [...rows,["7,7",2,1]]) {
      const id = "unit-" + cellId;
      s.cells[cellId].unitId = id;
      s.units[id] = { id, cellId, definitionId:"core/roamer", ownerId:"player-"+seat, strength };
    }
    return s;
  }
  const a = ["1,1",1,2], b = ["2,1",1,2];
  for (const [name,s] of Object.entries({
    initial:space.initial,
    independent:board([a,["5,5",1,2],["3,3",1,2]]),
    overlap:board([a,b]),
    multi:board([["1,1",1,3],["2,1",1,3]]),
    interception:board([["1,1",1,4],["3,3",2,1]]),
    reconnect:board([a,["3,0",1,2]]),
    blocked:board([a,b,["1,0",2,1]])
  })) verify(name, s);
  function verify(name, s, verbose = true) {
    const lit = getPoweredUnitIds(s, env.ruleSnapshot.terrains);
    const factors = plainRoutes(space, s, lit);
    const quiet = (x,cmd) => {
      if (cmd.type !== "move-unit" || x.cells[cmd.destinationId].terrainId !== "core/plain") return false;
      const old = s.cells[x.units[cmd.unitId].cellId].unitId;
      return !old || lit.has(old);
    };
    const { counts, width } = check(factors);
    // Equal rule positions have identical continuations. Each incoming
    // command still contributes the entire suffix histogram once.
    const memo = new Map();
    function visit(x) {
      const key = space.key(x);
      if (memo.has(key)) return memo.get(key);
      const result = new Map([[0,1n]]);
      if (x.turn.phase === "action") for (const cmd of env.legal(x)) {
        if (!quiet(x,cmd)) continue;
        for (const [k,n] of visit(env.step(x,cmd))) result.set(k+1,(result.get(k+1) ?? 0n) + n);
      }
      memo.set(key,result);
      return result;
    }
    const native = visit(s);
    assert.deepEqual(new Map([...counts].map(([k,v]) => [k,v.histories])), native, name);
    const stats = { width, max: Math.max(...counts.keys()), tuples: sum(counts,"tuples"),
      histories: sum(counts,"histories") };
    if (verbose) console.log(name, stats, native);
    return stats;
  }
  for (const file of process.argv.slice(3)) {
    const replay = JSON.parse(readFileSync(file,"utf8"));
    assert.deepEqual(JSON.parse(replay.mapCode), env.normalizedMap);
    assert.ok(!replay.friendlyFire && !Object.keys(replay.roomModSettings ?? {}).length);
    let node = replay.nodes.root, s = space.initial, fresh = true;
    const rows = [];
    while (node.children.length) {
      if (fresh && s.turn.phase === "action") rows.push(verify(file, s, false));
      node = replay.nodes[node.children[0]];
      const next = env.step(s, node.intent);
      fresh = next.turn.currentPlayerId !== s.turn.currentPlayerId;
      s = next;
    }
    console.log(file, rows.length, sum(rows,"tuples"), sum(rows,"histories"),
      Math.max(...rows.map(r => r.width)), Math.max(...rows.map(r => r.max)));
  }
}
