import { economy } from "./polynomial.mjs";

// Resolve a whole reinforcement phase in one vector. The caller requests
// a position after handoff, so unspent funds mean voluntary stop.
export function allocate(sim,x,vector) {
  if (x.phase!=="reinforcement" || x.winner) throw RangeError("expected reinforcement");
  const a=x.t.a.slice(), side=x.side;
  let balance=x.funds[side];
  for (const [i,k] of vector) {
    if (!Number.isSafeInteger(k) || k<0 || k>balance || !x.t.p[i] ||
        !(side*a[i]>0) || Math.abs(a[i])+k>0x7fffffff)
      throw RangeError("invalid allocation");
    a[i]+=side*k;
    balance-=k;
  }
  return sim.step({...x,t:{...x.t,a},funds:{...x.funds,[side]:balance}},
    {type:"end-reinforcement-phase"});
}

// Opponent may stop, move once, or attack a single target repeatedly.
// A failed strike destroys or exhausts its source. No new attacker can
// arrive during a failed prefix, so the branching depth is at most six.
export function reserveResponse(sim,x,focus=false) {
  const side=x.side;
  const budget=x.funds[side];
  const start=allocate(sim,x,[]);
  const n=sim.cells.length;
  const bound=x.funds[1]+x.funds[-1]+x.t.a.reduce((v,b)=>v+Math.abs(b),0)+2*n;
  if (!Number.isSafeInteger(bound) || bound>=Number.MAX_SAFE_INTEGER)
    throw RangeError("score envelope");
  for (let i=0;i<n;i++) if (x.t.a[i]*side>0 && x.t.p[i] &&
      budget>0x7fffffff-Math.abs(x.t.a[i])) throw RangeError("unsupported stack range");
  const replies=start.phase==="action" ? [...sim.legal(start)].filter(([,e])=>e.j!==undefined) : [];
  const groups=new Map();
  const fixed=[{line:[],score:side*economy(start)}];
  let calls=0, prefixes=0, loggedCells=0, boards=0;
  function workspace(y) {
    boards++;
    return sim.cursor(y);
  }
  const initial=workspace(start);
  function push(cursor,e) {
    calls++;
    const before=cursor.loggedCells;
    cursor.push(e);
    loggedCells+=cursor.loggedCells-before;
    return cursor.position;
  }
  function single(cursor,e) {
    push(cursor,e);
    const score=side*cursor.economy;
    cursor.pop();
    return score;
  }
  const worst=values=>values.reduce((a,b)=>a.score<=b.score?a:b);
  const attacks=(y,j)=>y.phase==="action" ? [...sim.legal(y,sim.adj[j])].filter(([,e])=>
    e.type==="attack-unit" && e.j===j) : [];
  function evaluate(cursor,j,edges,line=[]) {
    const values=[];
    for (const [key,e] of edges) {
      const z=push(cursor,e);
      const path=[...line,key];
      values.push({line:path,score:side*cursor.economy});
      if (focus && z.phase==="action" && z.t.a[j]*side>0) {
        const more=attacks(z,j);
        if (more.length) values.push(evaluate(cursor,j,more,path));
      }
      cursor.pop();
    }
    return worst(values);
  }
  for (const [key,e] of replies) {
    if (e.type!=="attack-unit") {
      fixed.push({line:[key],score:single(initial,e)});
      continue;
    }
    if (!groups.has(e.j)) groups.set(e.j,{choices:new Set([0]),edges:[]});
    groups.get(e.j).edges.push([key,e]);
  }
  // Probe maximum reinforcement. Any failed prefix feasible at a smaller
  // purchase must still fail here. Source losses change subsequent forces,
  // so discover each threshold on the actual post-retaliation board.
  function discover(cursor,j,edges,choices,k) {
    const y=cursor.position;
    for (const [,e] of edges) {
      const tie=Math.abs(y.t.a[e.i])-y.t.p[e.i]-Math.abs(y.t.a[j])+k;
      for (const v of [tie,tie+1]) if (v>0 && v<=budget) choices.add(v);
      if (focus && tie<k) {
        const z=push(cursor,e);
        prefixes++;
        if (z.phase==="action") discover(cursor,j,attacks(z,j),choices,k);
        cursor.pop();
      }
    }
  }
  const ceiling=worst(fixed);
  const levels=new Set([ceiling.score]);
  for (const [j,g] of groups) {
    if (x.t.p[j]) discover(workspace(allocate(sim,x,[[j,budget]])),j,g.edges,g.choices,budget);
    g.rows=[...g.choices].sort((a,b)=>a-b).map(k=>{
      const cursor=k ? workspace(allocate(sim,x,[[j,k]])) : initial;
      const row=evaluate(cursor,j,g.edges);
      levels.add(row.score);
      return {...row,k};
    });
  }
  function realize(t) {
    if (ceiling.score<t) return;
    let cost=0;
    const vector=[];
    for (const [j,g] of groups) {
      const row=g.rows.find(r=>r.score>=t);
      if (!row || (cost+=row.k)>budget) return;
      if (row.k) vector.push([j,row.k]);
    }
    return {vector,cost};
  }
  const sorted=[...levels].sort((a,b)=>a-b);
  let l=0,r=sorted.length;
  while (l+1<r) {
    const mid=Math.floor((l+r)/2);
    if (realize(sorted[mid])) l=mid;
    else r=mid;
  }
  const {vector,cost}=realize(sorted[l]);
  const after=allocate(sim,x,vector);
  const final=workspace(after);
  const witnesses=[{line:[],score:side*economy(after)}];
  for (const [key,e] of replies) if (e.type!=="attack-unit")
    witnesses.push({line:[key],score:single(final,e)});
  for (const [j,g] of groups) witnesses.push(evaluate(final,j,g.edges));
  const witness=worst(witnesses);
  if (witness.score!==sorted[l]) throw Error("nonseparable response");
  return {value:side*witness.score,vector,cost,line:witness.line,calls,prefixes,loggedCells,boards,
    targets:groups.size,levels:sorted.length,replies:replies.length};
}
