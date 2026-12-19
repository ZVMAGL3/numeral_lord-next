import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { GameIntent, GameState } from "../../packages/game-core/src/index.js";
import { PositionSpace, Work } from "./kernel-position.js";
import { TacticalSolver } from "./kernel-tactics.js";

// Independent check of a two-handoff witness. Use native single commands only.
// Every opponent action order is visited, including early stops. For points,
// recurse in coordinate order and include unspent points. Only accept actual
// terminal wins by direct attacks, so an inconclusive check is not a refutation.
function verify(space: PositionSpace, root: GameState, commands: GameIntent[]) {
  const { env } = space;
  const us = root.turn.currentPlayerId, team = env.team(root);
  const work = new Work({operations:2_000_000,timeMs:180000});
  let endings = 0;
  function walk(s: GameState, floor = ""): boolean {
    work.tick();
    if (s.turn.phase === "finished") return env.terminalValue(s,team)! > 0;
    if (s.turn.currentPlayerId === us) {
      if (s.turn.phase !== "action") return false;
      return env.legal(s).some(a => a.type === "attack-unit" && space.forts.includes(a.targetId)
        && walk(env.step(s,a)));
    }
    return env.legal(s).every(a => {
      const cell = a.type === "reinforce-unit" ? s.units[a.unitId]!.cellId : "";
      if (cell && cell < floor) return true;
      const next = env.step(s,a);
      if (next.turn.currentPlayerId === us) endings++;
      return walk(next,cell);
    });
  }
  const after = commands.reduce((s,a) => env.step(s,a),root);
  if (after.turn.currentPlayerId === us || !walk(after)) throw new Error("Direct proof not verified");
  return {endings, visits:work.operations};
}

const [file,index,flag] = process.argv.slice(2);
const n = Number(index);
if (!file || !Number.isSafeInteger(n) || n < 0) throw new Error("Expected replay file and main line index");
const replay = JSON.parse(readFileSync(file,"utf8")) as {
  mapCode: string; friendlyFire: boolean; initialSequence: number; roomModSettings?: object;
  nodes: Record<string,{children:string[];intent:GameIntent}>;
};
const space = new PositionSpace();
const map = typeof replay.mapCode === "string" ? JSON.parse(replay.mapCode) : replay.mapCode;
if (!isDeepStrictEqual(map,space.env.normalizedMap) || replay.friendlyFire ||
    replay.initialSequence !== space.initial.sequence || Object.keys(replay.roomModSettings ?? {}).length) {
  throw new Error("Unsupported replay");
}
let node = replay.nodes.root!, state = space.initial;
for (let i=0;i<n;i++) {
  node = replay.nodes[node.children[0]!]!;
  if (!node) throw new RangeError("Main line ended");
  state = space.env.step(state,node.intent);
}
const solver = new TacticalSolver(space);
if (flag === "--compare") {
  const times: number[][] = [[],[]];
  let reference: string | undefined;
  for (let pass=0;pass<6;pass++) for (const mode of pass%2 ? [1,0] : [0,1]) {
    solver.clear();
    const start = performance.now();
    const r = solver.solve(state,{handoffs:2,operations:200000,timeMs:10000,commute:Boolean(mode)});
    const elapsed = performance.now()-start;
    if (r.status==="unknown" || r.status==="unsupported") throw new Error("Incomplete comparison");
    const signature = JSON.stringify([r.status,r.commands]);
    reference ??= signature;
    if (signature !== reference) throw new Error("Search disagreement");
    if (pass) times[mode]!.push(elapsed);
  }
  const [off,on] = times.map(x => x.sort((a,b) => a-b)[2]);
  console.log({medianMs:{off,on}});
  solver.clear();
}
const start = performance.now();
const {commands,...result} = solver.solve(state,{handoffs:2,operations:100000,timeMs:10000});
const ms = performance.now()-start;
const points: Record<string,number> = {};
for (const a of commands) if (a.type === "reinforce-unit") {
  const k = state.units[a.unitId]!.cellId;
  points[k] = (points[k] ?? 0)+1;
}
console.log({ ...result,ms, points, commands:commands.filter(a => a.type !== "reinforce-unit") });
if (flag === "--verify" && result.status === "forced") console.log(verify(space,state,commands));
