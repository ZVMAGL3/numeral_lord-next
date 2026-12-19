import assert from "node:assert/strict";
import { PositionSpace } from "./kernel-position.ts";
import { studyModel, OutsideModel } from "./turn-projection.mjs";
import { optimizeSequence, positionValue } from "../../packages/game-core/src/position-model.ts";

const space = new PositionSpace(), { initial, env } = space;
function fixture(rows, funds, phase = "reinforcement") {
  const cells = {}, units = {}, p = space.players[0];
  for (const { unitId, ...cell } of Object.values(initial.cells)) cells[cell.id] = cell;
  for (const [cellId, seat, strength] of rows) {
    const id = "piece-" + cellId;
    cells[cellId].unitId = id;
    units[id] = { id, cellId, ownerId: space.players[seat-1].id, strength, definitionId:"core/roamer" };
  }
  return { ...initial, cells, units, turn:{ ...initial.turn, phase },
    players:{ ...initial.players, [p.id]:{ ...p, reinforcementPoints:funds } } };
}
const anchor = ["7,7",2,1];
const no = x => assert.throws(() => studyModel(space,x), OutsideModel);
no({ ...initial, settings:{ ...initial.settings, friendlyFire:true } });
no({ ...initial, settings:{ ...initial.settings, modRuleSet:{ patterns:[] } } });
no({ ...initial, turn:{ ...initial.turn, counterattacksUsed:{ "1,1":7 } } });
no(fixture([["1,1",1,2**31],anchor],1));
const max = fixture([["1,1",1,2**31-1],anchor],1);
const edge = studyModel(space,max);
const add = env.legal(max).find(a => a.type === "reinforce-unit");
assert.throws(() => edge.step(edge.root,edge.legal(edge.root).get(edge.key(max,add))), OutsideModel);
assert.equal(env.step(max,add).units[add.unitId].strength,2**31);

// Current player chooses a reinforcement plan. Opponent sees the plan and
// chooses a full action sequence. Compare ALL safe first choices, no pruning.
let nodes = 0;
function defend(x, api) {
  if (++nodes > 300000) throw Error("Exhaustive verification budget");
  const value = api.leaf(x);
  if (value !== undefined) return value;
  const scores = api.children(x).map(([,y]) => defend(y,api));
  assert.ok(scores.length);
  return api.ours(x) ? scores.some(Boolean) : scores.every(Boolean);
}
function safe(api) {
  return api.children(api.root).filter(([,x]) => defend(x,api)).map(([key]) => key).sort();
}
let games = 0, lost = 0, unique = 0, flexible = 0;
let staticSafe = 0, staticAmbiguous = 0;
for (const hp of [1,2,3]) for (const threat of [1,2,3,4]) for (const funds of [0,1,2]) {
  for (const extra of [[],[["2,1",1,1]],[["2,1",1,1],["2,0",2,1]]]) {
    const s = fixture([["1,1",1,hp],["1,0",2,threat],anchor,...extra],funds);
    const m = studyModel(space,s);
    const ref = safe({
      root:s,
      ours:x => x.turn.currentPlayerId === s.turn.currentPlayerId,
      leaf:x => x.result ? x.result.winningTeamIds.includes(space.players[0].teamId)
        : x.turn.currentPlayerId !== s.turn.currentPlayerId && x.turn.phase === "reinforcement" ? true : undefined,
      children:x => env.legal(x).map(a => [m.key(x,a),env.step(x,a)])
    });
    const got = safe({
      root:m.root, ours:x => x.side === 1,
      leaf:x => x.winner ? x.winner === 1 : x.side === -1 && x.phase === "reinforcement" ? true : undefined,
      children:x => [...m.legal(x)].map(([k,a]) => [k,m.step(x,a)])
    });
    assert.deepEqual(got,ref);
    // A finite leaf is safe only after the entire reply has ended.
    const boundary = x => x.side === -1 && x.phase === "reinforcement";
    const verified = [];
    for (const [key,edge] of m.legal(m.root)) {
      const result = optimizeSequence(m, m.step(m.root,edge),
        { commands: 64, transitions: 300000 },
        x => { assert.ok(boundary(x)); return 0; }, boundary);
      assert.ok(result.exact);
      if (result.lower >= 0) verified.push(key);
    }
    assert.deepEqual(verified.sort(),ref);
    if (ref.length) {
      const scores = [...m.legal(m.root)].map(([key,edge]) =>
        [key,positionValue(m,m.step(m.root,edge)).score]);
      const top = Math.max(...scores.map(([,v]) => v));
      const leaders = scores.filter(([,v]) => v === top);
      const safeCount = leaders.filter(([key]) => ref.includes(key)).length;
      if (safeCount === leaders.length) staticSafe++;
      else if (safeCount) staticAmbiguous++;
    }
    games++;
    if (!ref.length) lost++;
    else if (ref.length === 1) unique++;
    else flexible++;
  }
}
console.log({ games, lost, unique, flexible, nodes });
console.log({ staticSafe, staticAmbiguous, staticUnsafe: unique + flexible - staticSafe - staticAmbiguous });

// Necessity of the counter field. Same units and power, different answers.
const fresh = fixture([["1,1",1,2],["1,0",2,1],anchor],1,"action");
const spent = { ...fresh,turn:{ ...fresh.turn,counterattacksUsed:{ "1,0":1 } } };
for (const [s,occupied] of [[fresh,false],[spent,true]]) {
  const cmd = env.legal(s).find(a => a.type === "attack-unit");
  const m = studyModel(space,s);
  const y = m.step(m.root,m.legal(m.root).get(m.key(s,cmd)));
  assert.equal(!!env.step(s,cmd).cells["1,0"].unitId,occupied);
  assert.equal(!!y.t.a[m.cells.indexOf("1,0")],occupied);
}

// Turn order changes split IDs. Compare the full labelled one-step relation
// from the two equivalent boards, including next player and balances.
const independent = fixture([["1,1",1,3],["5,5",1,3],anchor],2,"action");
const move = (s,k) => env.step(s,env.legal(s).find(a => a.type === "move-unit" && s.units[a.unitId].cellId === k));
const left = move(move(independent,"1,1"),"5,5");
const right = move(move(independent,"5,5"),"1,1");
assert.notDeepEqual(Object.keys(left.units).sort(),Object.keys(right.units).sort());
assert.equal(space.key(left),space.key(right));
const successors = s => {
  const m = studyModel(space,s);
  return new Map(env.legal(s).map(a => [m.key(s,a),space.key(env.step(s,a))]));
};
assert.deepEqual(successors(left),successors(right));
