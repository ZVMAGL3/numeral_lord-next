import test from "node:test";
import assert from "node:assert/strict";
import { play, search } from "./zero-search.mjs";

// A acts twice, B then loses on the only legal move.
const env = {
  initialState: () => 0,
  team: state => state < 2 ? "A" : "B",
  encode(state) { return { teamId: this.team(state), intents: [state] }; },
  step(state, action) { assert.equal(action,state); return state + 1; },
  terminalValue: (state, team) => state === 3 ? (team === "A" ? 1 : -1) : null
};
const predict = async () => ({ policy: [1], value: 0.5 });
const random = () => 0.5;

test("same player keeps sign, handoff flips it, terminal uses mover", async () => {
  const root = { state: 0 };
  const { crossed } = await search(env, root, predict, 3, random);
  assert.equal(crossed,2);
  const first = root.edges[0], second = first.child.edges[0];
  assert.equal(first.sum,0.5 + 1 + 1);
  assert.equal(second.sum,2);
  assert.equal(second.child.edges[0].sum,-2);
});

test("new root targets omit inherited visits and cover every legal action", async () => {
  const root = { state: 0 };
  const wide = { ...env, encode: s => ({ teamId:env.team(s), intents:[s,s,s] }) };
  const predictWide = async () => ({policy:[0.2,0.3,0.5],value:0});
  await search(wide,root,predictWide,2,random);
  const before = root.edges.map(e=>e.n);
  const {policy} = await search(wide,root,predictWide,3,random);
  assert.deepEqual(policy,root.edges.map((e,i)=>(e.n-before[i])/3));
  assert.equal(policy.length,3);
});

test("cutoffs produce no labels, terminal samples follow each actor", async () => {
  const run = limit => play(env,predict,{limit,random,simulations:4});
  const truncated = await run(2);
  assert.equal(truncated.result,null);
  assert.deepEqual(truncated.rows,[]);
  assert.deepEqual((await run(3)).rows.map(r=>r.result),[1,1,-1]);
});
