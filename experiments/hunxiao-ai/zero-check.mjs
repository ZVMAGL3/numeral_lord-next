import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createEnvironment } from "./environment.ts";

const env = createEnvironment();
for (const dir of process.argv.slice(2)) {
  const read = name => JSON.parse(readFileSync(join(dir,name),"utf8"));
  const config = read("config.json");
  assert.equal(config.rules,env.fingerprint);
  let commands=0, crossed=0, completed=0, games=0, samples=0;
  for (const name of readdirSync(dir).filter(n=>/^game-\d+-\d+\.json$/.test(n))) {
    const {moves, targets, result, crossed: count} = read(name);
    games++;
    commands += moves.length;
    crossed += count;
    let s = env.initialState();
    const first = env.team(s);
    assert.equal(targets.length,result === null ? 0 : moves.length);
    for (const [i,move] of moves.entries()) {
      if (targets.length) {
        const {teamId,policy,result:value} = targets[i];
        assert.equal(teamId,env.team(s));
        assert.equal(value,teamId === first ? result : -result);
        const legal = env.legal(s);
        assert.equal(policy.length,legal.length);
        assert.ok(policy.every(p=>p>=0 && p<=1));
        assert.ok(Math.abs(policy.reduce((a,b)=>a+b,0)-1)<1e-6);
        assert.ok(policy[legal.findIndex(m=>JSON.stringify(m)===JSON.stringify(move))]>0);
      }
      s = env.step(s,move);
    }
    assert.equal(env.terminalValue(s,first),result);
    if (result !== null) completed++;
    else assert.equal(moves.length,config.limit);
    samples += targets.length;
  }
  assert.ok(games);
  console.log({dir,games,completed,samples,commands,crossed,simulations:commands*config.simulations});
}
