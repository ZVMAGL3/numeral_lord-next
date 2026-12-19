import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getPoweredUnitIds, calculateReinforcementIncome } from "../../packages/game-core/src/index.ts";
import { PositionSpace } from "./kernel-position.ts";
import { studyModel } from "./turn-projection.mjs";

const space = new PositionSpace(), env = space.env;
const terrains = env.ruleSnapshot.terrains;
const totals = {};
const count = key => totals[key] = (totals[key] ?? 0) + 1;
function verify(m, x, s) {
  count("states");
  const { t } = x;
  assert.equal(x.side, m.sign(s.turn.currentPlayerId));
  assert.equal(x.round, s.turn.round);
  assert.equal(x.phase, s.turn.phase);
  assert.deepEqual(s.result?.winningTeamIds ?? [], space.players.filter(p => m.sign(p.id) === x.winner).map(p => p.teamId));
  for (const p of Object.values(s.players)) {
    const side = m.sign(p.id);
    assert.equal(x.funds[side], p.reinforcementPoints);
    assert.equal(m.income(t, side), calculateReinforcementIncome(s, p.id, terrains));
  }
  const lit = getPoweredUnitIds(s, terrains);
  for (const [i, k] of m.cells.entries()) {
    const u = s.units[s.cells[k].unitId];
    assert.ok(t.a[i] === (u ? u.strength * m.sign(u.ownerId) : 0), "strength " + k);
    assert.equal(t.p[i], Number(!!u && lit.has(u.id)), "power " + k);
    assert.equal(t.spent[i], Number(!!u && s.turn.exhaustedUnitIds.includes(u.id)), "fatigue " + k);
    assert.equal(t.counter[i], s.turn.counterattacksUsed[k] ?? 0, "counter " + k);
  }
  const legal = m.legal(x);
  assert.deepEqual([...legal.keys()].sort(), env.legal(s).map(a => m.key(s,a)).sort());
  return legal;
}

function traverse(s, select, limit) {
  const m = studyModel(space, s);
  let x = m.root, legal = verify(m,x,s);
  for (let depth = 0; depth < limit && legal.size; depth++) {
    const actions = env.legal(s), chosen = select(actions,s);
    if (!chosen) return;
    const selected = m.key(s,chosen);
    let next;
    for (const cmd of actions) {
      const key = m.key(s,cmd);
      try {
        const y = m.step(x, legal.get(key)), after = env.step(s,cmd);
        count(cmd.type);
        if (y.phase === "finished") count("terminal");
        if (x.side !== y.side) count("handoff");
        if (cmd.type === "attack-unit") {
          const i = legal.get(key).i, j = legal.get(key).j;
          if (x.t.counter[j]) count("repeat");
          if (y.phase !== "finished" && x.t.a.some((a,k) => k!==i && k!==j && y.t.a[k]!==a)) count("cuts");
        }
        const options = verify(m,y,after);
        if (key === selected) next = [y,after,options];
      } catch (error) {
        console.error({ depth, key, round: x.round, side: x.side });
        throw error;
      }
    }
    assert.ok(next, selected);
    [x,s,legal] = next;
  }
}

let seed = 20261219;
function random(n) {
  seed = (Math.imul(1664525,seed) + 1013904223) >>> 0;
  return Math.floor(seed * n / 2 ** 32);
}
for (let trial = 0; trial < 12; trial++) {
  traverse(space.initial, actions => {
    const attacks = actions.filter(a => a.type === "attack-unit");
    const choices = attacks.length && random(3) ? attacks : actions;
    return choices[random(choices.length)];
  }, 56);
}
console.log("generated", totals);
for (let trial = 0; trial < 160; trial++) {
  const s = { ...space.initial, cells: {}, units: {}, turn: { ...space.initial.turn,
    currentPlayerId: space.players[trial % 2].id, exhaustedUnitIds: [], counterattacksUsed: {} } };
  for (const [k, { unitId, ...cell }] of Object.entries(space.initial.cells)) {
    s.cells[k] = cell;
    const fort = space.forts.includes(k);
    if (!fort && (!["core/plain","core/ocean"].includes(cell.terrainId) || random(5) === 0)) continue;
    const id = "u" + k;
    const ownerId = space.players[fort ? Number(cell.coordinate.column >= 4) : random(2)].id;
    cell.unitId = id;
    s.units[id] = { id, cellId: k, ownerId, definitionId: "core/roamer", strength: 1 + random(5) };
    if (ownerId === s.turn.currentPlayerId && !random(6)) s.turn.exhaustedUnitIds.push(id);
    if (random(3) === 0) s.turn.counterattacksUsed[k] = fort ? random(7) : 1;
  }
  traverse(s, actions => actions[0], 1);
}
console.log("with dense positions", totals);
// Exercise both terminal balance cases without needing private replays.
for (const remote of [false,true]) {
  const s = { ...space.initial, cells:{}, units:{},
    turn:{ ...space.initial.turn, currentPlayerId:space.players[1].id } };
  for (const { unitId,...c } of Object.values(space.initial.cells)) s.cells[c.id] = c;
  const rows = [["1,1",1,1],["2,1",1,1],["1,0",2,3],["7,7",2,1]];
  if (remote) rows.push(["7,1",1,2]);
  for (const [cellId,seat,strength] of rows) {
    const id = "unit-" + cellId;
    s.cells[cellId].unitId = id;
    s.units[id] = { id,cellId,strength,ownerId:space.players[seat-1].id,definitionId:"core/roamer" };
  }
  traverse(s, actions => actions.find(a => a.type === "attack-unit" && a.targetId === "1,1"), 1);
}
assert.ok(totals.terminal >= 2 && totals.cuts && totals.repeat && totals.handoff);
for (const file of process.argv.slice(2)) {
  const replay = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(JSON.parse(replay.mapCode),env.normalizedMap);
  assert.ok(!replay.friendlyFire && !Object.keys(replay.roomModSettings ?? {}).length);
  let node = replay.nodes.root;
  traverse(space.initial, () => {
    if (!node.children.length) return;
    node = replay.nodes[node.children[0]];
    return node.intent;
  }, Object.keys(replay.nodes).length);
  assert.equal(node.children.length,0);
}
console.log("total", totals);
