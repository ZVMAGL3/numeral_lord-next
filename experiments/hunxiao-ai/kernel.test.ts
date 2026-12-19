import assert from "node:assert/strict";
import { test } from "node:test";
import type { CellId, GameState, UnitId, UnitState } from "../../packages/game-core/src/index.js";
import { createEnvironment } from "./environment.js";
import { PositionSpace, Work } from "./kernel-position.js";
import { Allocations, assignments } from "./kernel-allocations.js";
import { TacticalSolver } from "./kernel-tactics.js";

const space = new PositionSpace();
const env = space.env;
const work = () => new Work({timeMs:10000,operations:100000});
const root = space.initial;

test("allocation diagram agrees with independent Cartesian enumeration after overlapping exclusions", () => {
  for (let b = 0; b <= 6; b++) {
    const d = new Allocations(3,b,work());
    let ref: number[][] = [];
    for (let i=0;i<=b;i++) for (let j=0;j<=b;j++) for (let k=0;k<=b;k++) {
      if (i+j+k<=b) ref.push([i,j,k]);
    }
    for (const box of [[-1,2,3],[1,0,3],[2,2,1],[1,0,3],[6,6,6]]) {
      d.exclude(box);
      ref = ref.filter(v => v.some((n,i) => n > box[i]!));
      assert.equal(d.count(),BigInt(ref.length));
      assert.deepEqual([...d.vectors()],ref);
      assert.ok(ref.every(v => d.contains(v)));
    }
  }
  assert.equal(new Allocations(0,0,work()).count(),1n);
  assert.ok(new Allocations(40,40,work()).count() > BigInt(Number.MAX_SAFE_INTEGER));
  assert.deepEqual([...assignments([[0],[0]],work())],[]);
  assert.deepEqual([...assignments([[0,1],[0,1]],work())],[[0,1],[1,0]]);
});

test("every fused vector, including pass and automatic handoff, equals a full native replay", () => {
  const s = env.step(root,{type:"end-action-phase"});
  const d = new Allocations(space.slots(s).length,3,work());
  for (const points of d.vectors()) {
    const choice = {type:"allocate" as const,points};
    const native = [...space.commands(s,choice)].reduce((x,a) => env.step(x,a),s);
    assert.deepEqual(space.play(s,choice,work()),native);
  }
});

function board(rows: [string,number,number][], budget = 2): GameState {
  const cells = {...root.cells}, units: Record<UnitId,UnitState> = {};
  for (const c of Object.values(cells)) {
    const {unitId,...rest} = c;
    cells[c.id] = rest;
  }
  for (const [k,seat,strength] of rows) {
    const cellId = k as CellId, id = ("test-"+k) as UnitId;
    cells[cellId] = {...cells[cellId]!,unitId:id};
    units[id] = {id,cellId,strength,ownerId:space.players[seat-1]!.id,definitionId:"core/roamer"};
  }
  const p = space.players[0]!;
  return {...root,cells,units,players:{...root.players,[p.id]:{...p,reinforcementPoints:budget}},
    turn:{...root.turn,phase:"reinforcement"}};
}

test("two independent moves converge despite split IDs, counters and exhaustion stay distinct", () => {
  const start = board([["1,1",1,3],["5,5",1,3],["7,7",2,1]]);
  const s: GameState = {...start,turn:{...start.turn,phase:"action"}};
  const move = (x: GameState, from: string) => {
    const a = env.legal(x).find(a => a.type === "move-unit" && x.units[a.unitId]!.cellId === from)!;
    return env.step(x,a);
  };
  const a = move(move(s,"1,1"),"5,5"), b = move(move(s,"5,5"),"1,1");
  assert.notDeepEqual(Object.keys(a.units).sort(),Object.keys(b.units).sort());
  assert.equal(space.key(a),space.key(b));
  const solver = new TacticalSolver(space);
  assert.equal(solver.solve(a,{handoffs:0}).status,"refuted");
  assert.equal(solver.solve(b,{handoffs:0}).hits,1);
  assert.notEqual(space.key(s),space.key({...s,turn:{...s.turn,exhaustedUnitIds:[Object.values(s.units)[0]!.id]}}));
  assert.notEqual(space.key(s),space.key({...s,turn:{...s.turn,counterattacksUsed:{["1,1" as CellId]:1}}}));
});

test("direct covers agree with native AND/OR search including every point order", () => {
  const attacker = space.players[1]!;
  function brute(x: GameState): boolean {
    if (x.turn.phase === "finished") return env.terminalValue(x,attacker.teamId)! > 0;
    if (x.turn.currentPlayerId !== attacker.id) return env.legal(x).every(a => brute(env.step(x,a)));
    if (x.turn.phase !== "action") return false;
    return [...env.legal(x)].sort((a,b) => Number(b.type==="attack-unit")-Number(a.type==="attack-unit")).some(a => brute(env.step(x,a)));
  }
  for (const multi of [false,true]) for (const strength of [2,3,4]) {
    const rows: [string,number,number][] = [["1,1",1,1],["2,1",1,1],["7,7",2,1],["1,0",2,strength]];
    if (multi) rows.push(["5,5",1,1],["5,4",2,strength]);
    const s = board(rows,1);
    const result = new TacticalSolver(space).solve(s,{handoffs:1,attacker:attacker.id,timeMs:10000});
    assert.equal(result.status,brute(s) ? "forced" : "refuted");
    if (strength===4) assert.ok(BigInt(result.covered)>0);
  }
});

test("interruption is never a proof, rules are isolated and capacity is enforced", () => {
  const solver = new TacticalSolver(space,2);
  for (const limits of [{operations:0},{timeMs:0},{signal:AbortSignal.abort()},{operations:3}]) {
    assert.equal(solver.solve(root,{handoffs:2,...limits}).status,"unknown");
  }
  assert.equal(solver.solve({...root,settings:{...root.settings,friendlyFire:true}},{handoffs:0}).status,"unsupported");
  assert.throws(() => new PositionSpace(createEnvironment(undefined,{includeTemporaryRoundLimit:true})));
  for (let round=1;round<=4;round++) {
    const result = solver.solve({...root,turn:{...root.turn,round}},{handoffs:0});
    assert.equal(result.status,"refuted");
    assert.ok(result.cached<=2);
  }
});

test("a surviving last fort refutes forced capture and returns a playable defense", () => {
  const s = board([["1,1",1,1],["2,1",1,1],["7,7",2,1],["1,0",2,1]],1);
  const solver = new TacticalSolver(space);
  const q = {handoffs:1,attacker:space.players[1]!.id};
  const result = solver.solve(s,q);
  assert.equal(result.status,"refuted");
  assert.equal(result.covered,"2");
  assert.equal(result.allocations,1);
  const after = result.commands.reduce((x,a) => env.step(x,a),s);
  assert.equal(after.units["test-1,1" as UnitId]!.strength,2);
  assert.deepEqual(solver.solve(s,q).commands,result.commands);
  assert.equal(solver.solve(after,{handoffs:0}).status,"refuted");
});

test("independent powered moves are skipped before replay even without a transposition table", () => {
  const start = board([["1,1",1,2],["5,5",1,2],["7,7",2,1],["6,7",1,1]]);
  const s: GameState = {...start,turn:{...start.turn,phase:"action",exhaustedUnitIds:["test-6,7" as UnitId]}};
  const result = new TacticalSolver(space,0).solve(s,{handoffs:0});
  assert.equal(result.status,"refuted");
  assert.equal(result.hits,0);
  assert.ok(result.reordered>0);
  function native(x: GameState): boolean {
    if (x.turn.phase === "finished") return env.terminalValue(x,env.team(s))! > 0;
    return x.turn.phase === "action" && env.legal(x).some(a => native(env.step(x,a)));
  }
  assert.equal(native(s),false);
});
