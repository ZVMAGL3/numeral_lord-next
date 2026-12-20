// Offline analysis. Scores are from the simulation root player's perspective.
const terminal = x => x.winner * Number.MAX_SAFE_INTEGER;
const limit = Number.MAX_SAFE_INTEGER;
function check(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(name);
}

function domain(start,commands) {
  check(commands,"commands");
  const bound=start.funds[1]+start.funds[-1]+start.t.a.reduce((n,v)=>n+Math.abs(v),0)
    +(commands+1)*start.t.a.length;
  if (!Number.isSafeInteger(bound) || bound>=limit/4) throw RangeError("score range");
}

// Material plus reserve is conserved on reinforcement. Handoffs add actual
// income. At the boundary, value one further production cycle on each side.
export function economy(x) {
  if (x.winner) return terminal(x);
  let score = x.funds[1] - x.funds[-1];
  for (let i = 0; i < x.t.a.length; i++) {
    const v = x.t.a[i];
    score += v + Math.sign(v) * x.t.p[i];
  }
  if (!Number.isSafeInteger(score) || Math.abs(score) >= limit) throw RangeError("score");
  return score;
}

function identity(x) {
  return [x.side,x.round,x.phase,x.winner,x.funds[1],x.funds[-1],
    x.t.a.join(),x.t.spent.join(),x.t.counter.join()].join("|");
}

// Omit only all-zero cells. Empty cells can retain counters. Explicit
// indices and separators make this an exact key, without hash collisions.
function sparseIdentity(x) {
  const {a,spent,counter}=x.t;
  let key=[x.side,x.round,x.phase,x.winner,x.funds[1],x.funds[-1]].join("|");
  for (let i=0;i<a.length;i++) if (a[i] || spent[i] || counter[i])
    key+="|"+i+","+a[i]+","+spent[i]+","+counter[i];
  return key;
}

function domains(sim,start,commands) {
  // Blocked cells have outgoing entries in adj but cannot be entered.
  const reachable = new Set(sim.adj.flat());
  const frozen = [];
  const fixed = i => start.t.a[i] === start.side && start.t.p[i];
  for (const i of reachable) if (sim.base[i] && fixed(i)) {
    reachable.delete(i);
    frozen.push(i);
  }
  for (const i of frozen) for (const j of sim.adj[i]) {
    if (fixed(j) && reachable.delete(j)) frozen.push(j);
  }
  // Any mobile stack descends from an initially unspent friendly stack.
  // A powered singleton dies on disconnection. No reinforcement or
  // fatigue reset occurs within a phase, so it cannot become mobile.
  // Keep every occupied cell: remote power loss and relay paths are nonlocal.
  // Potential 2*strength - powered - 1 drops on every continuing advance:
  // losing one soldier pays for becoming unpowered; a lossless capture
  // from an unpowered source must gain power or exhaust. Disconnection
  // itself costs one soldier. The last exhausted arrival gets no further move.
  // A descending bucket queue propagates max_i(min(K, potential_i)-dist).
  const cap = Math.min(commands,sim.cells.length);
  const buckets = Array.from({length:cap+1},()=>[]);
  const radius = new Int32Array(sim.cells.length).fill(-1);
  for (const i of reachable) if (start.t.a[i]*start.side>start.t.p[i] && !start.t.spent[i]) {
    const r = Math.min(cap,2*Math.abs(start.t.a[i])-start.t.p[i]-1);
    radius[i]=r;
    buckets[r].push(i);
  }
  for (let r=cap;r>0;r--) for (const i of buckets[r]) {
    if (radius[i]!==r) continue;
    for (const j of sim.adj[i]) if (reachable.has(j) && radius[j]<r-1) {
      radius[j]=r-1;
      buckets[r-1].push(j);
    }
  }
  for (const i of reachable) if (!start.t.a[i] && radius[i]<0) reachable.delete(i);
  const parts = [];
  for (const i of reachable) {
    if (!reachable.delete(i)) continue;
    const q = [i];
    for (const j of q) for (const k of sim.adj[j]) if (reachable.delete(k)) q.push(k);
    parts.push(q);
  }
  return parts;
}

function execute(sim, start, path) {
  let x = start;
  for (const key of path) {
    const edge = sim.legal(x).get(key);
    if (!edge) throw Error("Invalid witness: " + key);
    x = sim.step(x,edge);
  }
  return x;
}

// One action phase, at most K physical moves/attacks. Voluntary stop is
// free. The last anchor of either side couples otherwise independent regions.
// A fixed guard for each side is a sufficient certificate for separation.
export function factorPhase(sim, start, commands, width = sim.cells.length) {
  domain(start,commands);
  check(width,"width");
  if (!width || start.phase !== "action" || start.winner) throw RangeError("action phase required");
  const side = start.side;
  const parts = domains(sim,start,commands);
  const actor = i => start.t.a[i] * side;
  const active = parts.filter(part => part.some(i =>
    actor(i) > start.t.p[i] && !start.t.spent[i] && sim.adj[i].some(j => actor(j) <= 0)));
  const movable = new Set(active.flat());
  const safe = [1,-1].every(s => sim.base.some((b,i) => b && start.t.a[i]*s > 0 && !movable.has(i)));
  const groups = safe ? active : active.length ? [active.flat()] : [];
  const base = economy(start);
  let dp = new Map([[0,{gain:0,path:[]}]]);
  let complete = true, edges = 0, merged = 0, retained = 0, joins = 0;
  for (const group of groups) {
    const inside = new Set(group);
    const best = new Map();
    let layer = [{x:start,gain:0,path:[]}];
    // With fixed anchors, outside cells and balances never change.
    // Power follows from the occupied cells and the fixed boundary.
    const keyOf = safe ? x => {
      const {a,spent,counter}=x.t;
      let id=x.phase;
      for (const i of group) id+="|"+a[i]+","+spent[i]+","+counter[i];
      return id;
    } : identity;
    const seen = new Set([keyOf(start)]);
    for (let d=0; layer.length; d++) {
      retained += layer.length;
      best.set(d,layer[0]);
      if (d === commands) break;
      const next = [];
      for (const {x,path} of layer) {
        if (x.phase !== "action") continue;
        for (const [key,e] of sim.legal(x,group)) {
          if (e.j === undefined || !inside.has(e.i)) continue;
          const y = sim.step(x,e);
          edges++;
          const id = keyOf(y);
          if (seen.has(id)) { merged++; continue; }
          seen.add(id);
          const value = economy(y);
          next.push({x:y,gain:y.winner ? side * value : side*(value-base),path:[...path,key]});
        }
      }
      next.sort((a,b) => b.gain-a.gain);
      if (next.length > width) complete = false;
      layer = next.slice(0,width);
    }
    const updated = new Map();
    for (const [k,prev] of dp) for (const [d,option] of best) {
      if (k+d > commands) continue;
      joins++;
      const gain = prev.gain + option.gain;
      if (gain > (updated.get(k+d)?.gain ?? -Infinity))
        updated.set(k+d,{gain,path:[...prev.path,...option.path]});
    }
    dp = updated;
  }
  const best = [...dp.values()].sort((a,b) => b.gain-a.gain || a.path.length-b.path.length)[0];
  const end = execute(sim,start,best.path);
  const score = economy(end);
  if (best.gain !== (end.winner ? side*score : side*(score-base))) throw Error("nonadditive");
  const exact = complete || end.winner === side;
  return {exact,score,path:best.path,groups:groups.length,maxGroup:groups.reduce((m,g)=>Math.max(m,g.length),0),edges,merged,retained,joins,
    lower:exact || side === 1 ? score : -limit, upper:exact || side === -1 ? score : limit};
}

// A player who always passes cannot lose an anchor farther away than
// the remaining number of commands. Income is bounded by the number
// of occupied cells, which increases by at most one per command.
function floorByPassing(sim,x,side,left) {
  const dist = new Int32Array(sim.cells.length).fill(-1);
  const q=[];
  let count=0, total=x.funds[-side], own=x.funds[side], income=0;
  for (const [i,v] of x.t.a.entries()) {
    if (side*v<0) {
      dist[i]=0;
      q.push(i);
      total+=Math.abs(v);
      count++;
    } else if (side*v>0) {
      own+=Math.abs(v);
      income+=x.t.p[i];
    }
  }
  for (const i of q) for (const j of sim.adj[i]) if (dist[j]<0) {
    dist[j]=dist[i]+1;
    q.push(j);
  }
  // If every stop is immediate, the opponent still has to switch seats.
  // Reaching a previously empty neighbour of our anchor exhausts the
  // arriving stack. Acting again requires at least two seat changes.
  const delay = x.side===side ? (x.phase==="action" ? 2 : 1)
    : x.phase==="reinforcement" ? 2 : 0;
  const far=i=>dist[i]<0 || dist[i]+delay>left;
  let anchor=false, contact=false;
  for (const [i,v] of x.t.a.entries()) if (side*v>0) {
    if (!far(i)) contact=true;
    if (sim.base[i] && (far(i) || dist[i]>1 && dist[i]+delay+2>left)) anchor=true;
  }
  if (!anchor) return -limit;
  const payments=Math.floor((left+Number(x.side===side))/2);
  // A handoff cannot also create another enemy stack.
  let upper=total;
  for (let j=1;j<=payments;j++) upper+=Math.min(sim.cells.length,count+left-j);
  upper+=Math.min(sim.cells.length,count+left);
  if (!Number.isSafeInteger(upper) || upper>=limit) return -limit;
  return (contact ? x.funds[side]+2 : own+income)-upper;
}

// Spend every available reinforcement on a surviving anchor. For each
// possible handoff count h, bound the remaining hostile physical commands.
function reserveFloor(sim,x,side,left,minimum=0) {
  const n=sim.cells.length, a=x.t.a;
  const first=x.side===side;
  const dist=new Int32Array(n).fill(-1), queue=[];
  let enemy=x.funds[-side], reserves=x.funds[side], largest=0;
  for (let i=0;i<n;i++) {
    if (a[i]*side<0) {
      queue.push(i);
      dist[i]=0;
      enemy+=Math.abs(a[i]);
    } else largest=Math.max(largest,a[i]*side);
  }
  // Do not rely on an unrepresentable sequence of purchases.
  if (largest+left>0x7fffffff) return -limit;
  const occupied=queue.length, initialIncome=sim.income(x.t,-side);
  for (const i of queue) for (const j of sim.adj[i]) if (dist[j]<0) {
    dist[j]=dist[i]+1;
    queue.push(j);
  }
  // A certified supply path persists when later receipts delay an attack.
  // Recompute reachable cells until the guaranteed income stops growing.
  let guaranteed=1;
  for (;;) {
    let moves=0, afterReset=0;
    const scenarios=[];
    for (let h=0;h<=left;h++) {
      const paid=Math.floor((h+Number(first))/2);
      const later=paid-Number(first && paid>0);
      const initial=paid && first ? Math.max(0,reserves-1)+Number(x.phase==="action")
        : paid ? reserves : 0;
      const cost=h+initial+later*(guaranteed-1);
      if (cost>left) break;
      const canAct=first ? h>=1 : x.phase==="action" || h>=2;
      const physical=canAct ? left-cost : 0;
      moves=Math.max(moves,physical);
      const reset=first ? 3 : x.phase==="action" ? 2 : 4;
      if (h>=reset) afterReset=Math.max(afterReset,physical);
      scenarios.push({paid,physical,receipts:h-paid});
    }
    const protectedCells=new Uint8Array(n), lit=[];
    for (let i=0;i<n;i++) if (a[i]*side>0 && sim.base[i] &&
        (dist[i]<0 || dist[i]>moves || (dist[i]>1 && dist[i]>afterReset))) {
      protectedCells[i]=1;
      lit.push(i);
    }
    // A safe anchor at or above the cutoff can absorb the entire balance.
    // The cutoff disappears at handoff, so later purchases are unrestricted.
    if (!lit.length || (minimum && !lit.some(i=>i>=minimum))) return -limit;
    for (const i of lit) for (const j of sim.adj[i]) {
      if (!protectedCells[j] && a[j]*side>0 && sim.land[j] && (dist[j]<0 || dist[j]>moves)) {
        protectedCells[j]=1;
        lit.push(j);
      }
    }
    if (lit.length>guaranteed) {
      guaranteed=lit.length;
      continue;
    }
    // Reinforce one of the initial safe anchors. Only hostile actions
    // remove friendly units, so the friendly supply graph can only shrink.
    let stock=reserves+lit.length;
    for (let i=0;i<n;i++) if (a[i]*side>0) {
      if (protectedCells[i]) stock+=Math.abs(a[i]);
      else if (dist[i]<0 || dist[i]>moves) stock+=Math.max(0,Math.abs(a[i])-x.t.p[i]);
    }
    let worst=limit;
    for (const {paid,physical,receipts} of scenarios) {
      const cap=Math.min(n-lit.length,occupied+physical);
      const finalIncome=physical ? cap : initialIncome;
      // If we act first, the first hostile payment precedes any movement.
      const before=Number(first && paid>0);
      const bill=before*initialIncome+(paid+1-before)*finalIncome;
      worst=Math.min(worst,stock+receipts*guaranteed-enemy-bill);
    }
    return worst;
  }
}

// General alternating game. Keep at most W concrete positions per ply.
// Every discarded edge remains in its parent's interval recurrence.
export function sandwich(sim,start,commands,width=sim.cells.length,reserve=true) {
  domain(start,commands);
  check(width,"width");
  if (!width) throw RangeError("positive width required");
  const root = {x:start};
  const layers = [[root]];
  let edges=0, merged=0, discarded=0, retained=1;
  for (let d=0; d<commands; d++) {
    const next = new Map();
    for (const node of layers[d]) {
      const {x} = node;
      node.children = [];
      for (const [key,e] of sim.legal(x)) {
        const y = sim.step(x,e);
        edges++;
        const id = identity(y);
        let child = next.get(id);
        if (!child) {
          const value = economy(y);
          child = {x:y,priority:x.side*value};
          next.set(id,child);
        } else {
          merged++;
        }
        node.children.push([key,child]);
      }
    }
    const candidates = [];
    for (const child of next.values()) {
      if (child.x.winner || d+1 === commands) {
        child.lower = child.upper = economy(child.x);
        delete child.x;
      } else candidates.push(child);
    }
    // Heuristic ordering only. Bounds account for every omitted child.
    candidates.sort((a,b)=>b.priority-a.priority);
    const keep = candidates.slice(0,width);
    retained += keep.length;
    for (const child of candidates.slice(width)) {
      discarded++;
      child.lower = floorByPassing(sim,child.x,1,commands-d-1);
      child.upper = -floorByPassing(sim,child.x,-1,commands-d-1);
      if (reserve) {
        child.lower=Math.max(child.lower,reserveFloor(sim,child.x,1,commands-d-1));
        child.upper=Math.min(child.upper,-reserveFloor(sim,child.x,-1,commands-d-1));
        if (child.lower>child.upper) throw Error("inconsistent reserve bounds");
      }
      delete child.x;
    }
    if (!keep.length) break;
    layers.push(keep);
  }
  for (const layer of layers.reverse()) for (const node of layer) {
    if (!node.children?.length) {
      node.lower = node.upper = economy(node.x);
      continue;
    }
    const max = node.x.side === 1;
    const op = max ? Math.max : Math.min;
    let lo = max ? -Infinity : Infinity, hi=lo;
    for (const [,c] of node.children) {
      lo = op(lo,c.lower);
      hi = op(hi,c.upper);
    }
    node.choice=node.children.find(([,c])=>c.lower===lo && c.upper===hi)
      ?? node.children.find(([,c])=>max ? c.lower===lo : c.upper===hi);
    node.lower = lo;
    node.upper = hi;
  }
  const {lower,upper} = root;
  const path = [];
  for (let node=root; node.choice; node=node.choice[1]) path.push(node.choice[0]);
  execute(sim,start,path);
  const alternatives=(root.children??[]).map(([key,c])=>({key,lower:c.lower,upper:c.upper}));
  const actor=start.side;
  const floor=c=>actor===1?c.lower:-c.upper;
  const ceiling=c=>actor===1?c.upper:-c.lower;
  let regret=0;
  for (const c of alternatives) if (c.key!==path[0])
    regret=Math.max(regret,ceiling(c)-floor(root.choice[1]));
  return {lower,upper,exact:lower===upper,path,edges,merged,retained,discarded,
    alternatives,regret:Number.isSafeInteger(regret)?regret:Infinity};
}

// Threshold proof search. A proposition is either demonstrated, disproved,
// or unresolved. Never count a budget cutoff as a proof.
function thresholdEngine(sim,start,commands,budget,reserve,ordered=false) {
  domain(start,commands);
  check(budget,"budget");
  const table=new Map();
  let edges=0, hits=0, skipped=0, tails=0;
  // Store edges and proof intervals, never the borrowed board. Traversal
  // replays only unresolved descendants; count these separately from expansion.
  const cursor=sim.cursor(start);
  let replays=0;
  const root = {lo:-limit,hi:limit};
  function decide(node,left,t) {
    if (node.lo>=t) return true;
    if (node.hi<t) return false;
    const x=cursor.position;
    if (!left || x.winner) {
      node.lo=node.hi=cursor.economy;
      return node.lo>=t;
    }
    const max=x.side===1;
    // Only the current player needs a reachable purchase index.
    if (reserve && !node.bounded) {
      node.bounded=true;
      node.lo=Math.max(reserveFloor(sim,x,1,left,max?node.minimum:0),floorByPassing(sim,x,1,left));
      node.hi=-Math.max(reserveFloor(sim,x,-1,left,max?0:node.minimum),floorByPassing(sim,x,-1,left));
      if (node.lo>node.hi) throw Error("empty interval");
      if (node.lo>=t) return true;
      if (node.hi<t) return false;
    }
    if (!node.children) {
      const moves=sim.legal(x);
      if (ordered && x.phase==="reinforcement") {
        let representative=false;
        for (const [key,e] of moves) {
          if (e.i===undefined) continue;
          // With one command left every purchase has identical economic
          // value. With two left and >=2 points, the next command is
          // still ours and can only transfer stock or trigger a handoff.
          const tail=left===1 || (left===2 && x.funds[x.side]>=2);
          if (e.i<(node.minimum??0)) {
            moves.delete(key);
            skipped++;
          } else if (tail && representative) {
            moves.delete(key);
            tails++;
          } else representative=true;
        }
      }
      if (edges+moves.size>budget) return;
      node.children=[];
      for (const [key,e] of moves) {
        cursor.push(e);
        const y=cursor.position;
        edges++;
        const minimum=ordered && e.type==="reinforce-unit" && y.side===x.side ? e.i : 0;
        const id=left+"#"+minimum+"#"+sparseIdentity(y);
        let c=table.get(id);
        if (!c) {
          const v=cursor.economy;
          const leaf=y.winner || left===1;
          c={v,minimum,lo:leaf?v:-limit,hi:leaf?v:limit};
          table.set(id,c);
        } else hits++;
        cursor.pop();
        node.children.push({key,e,c});
      }
      node.children.sort((a,b)=>x.side*(b.c.v-a.c.v));
    }
    let resolved=true;
    for (const {c,e} of node.children) {
      let test;
      if (c.lo>=t) test=true;
      else if (c.hi<t) test=false;
      else {
        cursor.push(e);
        replays++;
        try { test=decide(c,left-1,t); }
        finally { cursor.pop(); }
      }
      if (test===undefined) {resolved=false;break;}
      if (test===max) break;
    }
    const op=max?Math.max:Math.min;
    let lo=max?-limit:limit,hi=lo;
    for (const {c} of node.children) {
      lo=op(lo,c.lo);
      hi=op(hi,c.hi);
    }
    node.lo=Math.max(node.lo,lo);
    node.hi=Math.min(node.hi,hi);
    if (node.lo>node.hi) throw Error("empty interval");
    if (node.lo>=t) return true;
    if (node.hi<t) return false;
    if (resolved) throw Error("inconsistent threshold");
  }
  return {root,decide,cursor,stats:()=>({edges,hits,skipped,tails,states:table.size,
    replays,loggedCells:cursor.loggedCells})};
}

export function prove(sim,start,commands,budget=sim.cells.length**2*commands,reserve=false) {
  const {root,decide,stats}=thresholdEngine(sim,start,commands,budget,reserve);
  let probes=0;
  let t=economy(start);
  // Start at the static value. Exponential bracketing, then binary refinement.
  let step=1, direction=0;
  while (root.lo<root.hi) {
    probes++;
    t=Math.max(root.lo+1,Math.min(t,root.hi));
    const answer=decide(root,commands,t);
    if (answer===undefined) break;
    const sign=answer?1:-1;
    if (direction && direction!==sign || root.hi<limit && root.lo> -limit)
      t=Math.ceil(root.hi/2+root.lo/2);
    else {
      direction=sign;
      t=answer?root.lo+step:root.hi-step+1;
      step=Math.min(limit,step*2);
    }
  }
  const exact=root.lo===root.hi;
  const path=[];
  // A strategy bound may settle a value without an explicit child witness.
  if (exact) for (let n=root; n.children;) {
    const found=n.children.find(({c})=>c.lo===n.lo && c.hi===n.hi);
    if (!found && reserve) break;
    if (!found) throw Error("missing witness");
    path.push(found.key);
    n=found.c;
  }
  const completeLine=exact && (path.length===commands || !!execute(sim,start,path).winner);
  return {lower:root.lo,upper:root.hi,exact,path,completeLine,probes,...stats()};
}

// Static disconnected components, ordered by board index. Equal signatures
// certify an order-preserving graph isomorphism. Missed isomorphisms cost
// time only. No point-one barriers here: the players may reinforce them.
function symmetry(sim) {
  const todo=new Set(sim.cells.map((_,i)=>i).filter(i=>sim.land[i] || sim.sea[i]));
  const types=new Map();
  for (const start of todo) {
    const part=[start];
    todo.delete(start);
    for (const i of part) for (const j of sim.adj[i]) if (todo.delete(j)) part.push(j);
    part.sort((a,b)=>a-b);
    const local=new Map(part.map((i,j)=>[i,j]));
    const shape=JSON.stringify(part.map(i=>[sim.base[i],sim.sea[i],
      sim.adj[i].map(j=>local.get(j)).sort((a,b)=>a-b)]));
    if (!types.has(shape)) types.set(shape,[]);
    types.get(shape).push(part);
  }
  const blocks=[...types.values()];
  return x=>{
    const {a,spent,counter}=x.t;
    const entries=blocks.map(parts=>parts.map(p=>p.map(i=>
      [a[i],spent[i],counter[i]].join(",")).join(";")).sort().join("/"));
    return [x.side,x.round,x.phase,x.winner,x.funds[1],x.funds[-1],...entries].join("|");
  };
}

// Retrograde DP on a layered quotient graph. Store scores only. To lift an
// optimal line, regenerate legal moves in the actual coordinate system.
export function orbitGame(sim,start,commands,width=sim.cells.length**2,reduce=true) {
  domain(start,commands);
  check(width,"width");
  if (!width) throw RangeError("positive width required");
  const key=reduce?symmetry(sim):identity;
  const root={x:start};
  const layers=[new Map([[key(start),root]])];
  let edges=0,merged=0,states=1,peak=1;
  for (let d=0;d<commands;d++) {
    const next=new Map();
    for (const node of layers[d].values()) {
      const {x}=node;
      if (x.winner) continue;
      node.children=new Set();
      for (const e of sim.legal(x).values()) {
        const y=sim.step(x,e);
        edges++;
        const id=key(y);
        let child=next.get(id);
        if (!child) {
          if (next.size>=width) return {exact:false,edges,states,merged,peak};
          child={x:y};
          next.set(id,child);
          states++;
        } else merged++;
        node.children.add(child);
      }
    }
    peak=Math.max(peak,next.size);
    layers.push(next);
    if (!next.size) break;
  }
  for (let d=layers.length-1;d>=0;d--) for (const node of layers[d].values()) {
    if (!node.children) node.value=economy(node.x);
    else {
      const max=node.x.side===1;
      node.value=max?-Infinity:Infinity;
      for (const child of node.children)
        node.value=(max?Math.max:Math.min)(node.value,child.value);
    }
  }
  let x=start;
  const path=[];
  while (path.length<commands && !x.winner) {
    let chosen;
    for (const [label,e] of sim.legal(x)) {
      const y=sim.step(x,e);
      if (layers[path.length+1].get(key(y)).value===root.value) {
        chosen=y;
        path.push(label);
        break;
      }
    }
    if (!chosen) throw Error("unliftable orbit");
    x=chosen;
  }
  return {exact:true,value:root.value,path,edges,states,merged,peak};
}

// All root actions share a depth-indexed table. Bounds are compared in
// actor units. The threshold engine itself keeps the original root signs.
export function certifyMove(sim,start,commands,budget=sim.cells.length**2*commands,ordered=false,refine=false) {
  domain(start,commands);
  check(budget,"budget");
  // At most one unit can be added to a stack per command.
  if (ordered && start.t.a.some(v=>Math.abs(v)>0x7fffffff-commands))
    throw RangeError("unsupported stack range");
  if (!commands || start.winner) throw RangeError("live decision required");
  const moves=sim.legal(start);
  if (budget<moves.size) return {certified:false,edges:0,regret:Infinity};
  const {decide,stats,cursor}=thresholdEngine(sim,start,commands,budget-moves.size,true,ordered);
  const side=start.side;
  const lo=n=>side===1?n.lo:-n.hi, hi=n=>side===1?n.hi:-n.lo;
  const roots=[];
  for (const [key,edge] of moves) {
    cursor.push(edge);
    const value=cursor.economy;
    const leaf=commands===1 || cursor.position.winner;
    cursor.pop();
    roots.push({key,edge,lo:leaf?value:-limit,hi:leaf?value:limit,estimate:side*value});
  }
  let probes=0;
  const query=(n,t)=>{
    probes++;
    cursor.push(n.edge);
    let test;
    try { test=decide(n,commands-1,side===1?t:1-t); }
    finally { cursor.pop(); }
    if (n.hi < -cap) n.hi=-limit;
    if (n.lo > cap) n.lo=limit;
    return test===undefined?undefined:side===1?test:!test;
  };
  const rank=()=>roots.sort((a,b)=>lo(b)-lo(a) || hi(b)-hi(a) || b.estimate-a.estimate);
  // At each comparison either retire a contender or tighten one interval.
  // Clamp the guess to a finite economic envelope plus the two terminal cases.
  const cap=start.funds[1]+start.funds[-1]+start.t.a.reduce((v,a)=>v+Math.abs(a),0)
    +(commands+1)*sim.cells.length;
  const pivot=n=>{
    const l=Math.max(lo(n),-cap-1), u=Math.min(hi(n),cap+1);
    if (l>=u) return hi(n)>cap ? cap+1 : -cap;
    if (!n.tried) {
      n.tried=true;
      return Math.min(u,Math.max(l+1,n.estimate));
    }
    return Math.ceil((l+u)/2);
  };
  // Bound even unsuccessful probes independently of the magnitude of funds.
  const maxProbes=4*roots.length*(3+Math.ceil(Math.log2(2*cap+3)));
  while (roots.length>1 && probes+2<=maxProbes) {
    rank();
    const best=roots[0];
    const rival=roots.slice(1).reduce((a,b)=>hi(a)>=hi(b)?a:b);
    if (hi(rival)<=lo(best)) break;
    if (lo(best)===-limit && hi(best)>-limit) {
      if (query(best,pivot(best))===undefined) break;
      continue;
    }
    const test=query(rival,lo(best)+1);
    if (test===undefined) break;
    if (test && hi(rival)>lo(rival) && hi(best)>lo(rival)) {
      if (query(rival,pivot(rival))===undefined) break;
    }
  }
  rank();
  const best=roots[0];
  const second=roots.slice(1).reduce((v,n)=>Math.max(v,hi(n)),-limit);
  // Optional value refinement after the move is proved. Keep the same
  // table and edge budget. A failed probe leaves the move proof intact.
  if (refine && second<=lo(best)) {
    let first=true;
    while (lo(best)<hi(best) && probes<maxProbes) {
      const threshold=first && lo(best)>-limit ? lo(best)+1 : pivot(best);
      first=false;
      if (query(best,threshold)===undefined) break;
    }
  }
  const gap=Math.max(0,second-lo(best));
  const counts=stats();
  return {key:best.key,certified:gap===0,strict:roots.length===1 || second<lo(best),
    regret:Number.isSafeInteger(gap)?gap:Infinity,
    alternatives:roots.map(({key,lo,hi})=>({key,lower:lo,upper:hi})),
    probes,...counts,replays:counts.replays+probes,edges:counts.edges+moves.size};
}
