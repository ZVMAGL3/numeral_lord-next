import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createEnvironment } from "./environment.ts";
import { play } from "./zero-search.mjs";

const { values } = parseArgs({ options: Object.fromEntries(
  ["games","iterations","simulations","limit","seed","device","resume","python"].map(k => [k,{type:"string"}])
)});
function number(key, fallback) {
  const n = Number(values[key] ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) throw Error(key);
  return n;
}
const games = number("games", 4), iterations = number("iterations", 1);
const simulations = number("simulations", 8), limit = number("limit", 1600);
const seed = number("seed", 123), device = values.device ?? "cpu";
const env = createEnvironment();
const dir = fileURLToPath(new URL(".", import.meta.url));
const folder = resolve(dir, "runs", "zero-" + Date.now());
mkdirSync(folder, { recursive: true });
function save(name, data) {
  writeFileSync(resolve(folder,name+".json"),JSON.stringify(data),{flag:"wx"});
}
const args = [resolve(dir,"python/zero.py"),device,folder,String(seed),env.fingerprint];
if (values.resume) args.push(resolve(values.resume));
save("config",{games,iterations,simulations,limit,seed,device,resume:values.resume,rules:env.fingerprint});
console.log(folder);
const worker = spawn(values.python ?? "python",args,{stdio:["pipe","pipe","inherit"]});
const replies = createInterface({input:worker.stdout})[Symbol.asyncIterator]();
async function request(op, rows) {
  worker.stdin.write(JSON.stringify({op,rows})+"\n");
  const reply = await replies.next();
  if (reply.done) throw Error("Zero worker stopped");
  return JSON.parse(reply.value);
}
// Each concurrent game contributes one leaf to a shared inference batch.
let pending = [], busy = false;
async function flush() {
  if (busy || !pending.length) return;
  busy = true;
  const batch = pending;
  pending = [];
  try {
    const output = await request("predict",batch.map(x=>x.row));
    batch.forEach((x,i)=>x.resolve(output[i]));
  } catch (error) {
    batch.forEach(x=>x.reject(error));
  } finally {
    busy = false;
    if (pending.length) setImmediate(flush);
  }
}
function predict(row) {
  return new Promise((resolve,reject)=>{
    pending.push({row,resolve,reject});
    if (pending.length === 1) setImmediate(flush);
  });
}
try {
  for (let i=0; i<iterations; i++) {
    const batch = await Promise.all(Array.from({length:games}, async (_,j)=>{
      let state = (seed + Math.imul(i*games+j,2654435761)) >>> 0;
      const random = () => (state = (Math.imul(state,1664525)+1013904223)>>>0)/4294967296;
      const {moves,rows,result,crossed} = await play(env,predict,{simulations,limit,random});
      save("game-"+i+"-"+j,{moves,result,crossed,targets:rows.map(({teamId,policy,result})=>({teamId,policy,result}))});
      console.log({i,j,commands:moves.length,result,crossed,simulations:moves.length*simulations});
      return rows;
    }));
    const rows = batch.flat();
    if (!rows.length) throw Error("All games truncated. No update.");
    const report = {samples:rows.length, ...await request("train",rows)};
    save("report-"+i,report);
    console.log(report);
  }
} finally {
  worker.stdin.end();
}
