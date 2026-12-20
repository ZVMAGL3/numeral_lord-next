// A position waits once per handoff distance, with the union of the
// commands that reached it. Bucketing keeps allocation order out of the UI.
class Frontier {
  buckets = [];
  size = 0;
  cursor = 0;
  iterators = [];
  merge(id, mask) {
    const bucket = this.buckets[id & 255] ??= new Map();
    const prior = bucket.get(id);
    if (prior === undefined) this.size++;
    bucket.set(id, (prior ?? 0n) | mask);
  }
  take(id) {
    const bucket = this.buckets[id & 255];
    const mask = bucket?.get(id);
    if (mask !== undefined) {
      bucket.delete(id);
      this.size--;
      if (!bucket.size) this.iterators[id & 255]=null;
    }
    return mask;
  }
  has(id) { return this.buckets[id & 255]?.has(id) ?? false; }
  first() {
    while (this.size) {
      const bucket = this.buckets[this.cursor++ & 255];
      if (!bucket?.size) continue;
      const k=(this.cursor-1)&255;
      const it=this.iterators[k] ??= bucket.keys();
      const entry=it.next();
      if (!entry.done) return entry.value;
      this.iterators[k]=bucket.keys();
      return this.iterators[k].next().value;
    }
  }
}

// This is an index over Rust IDs, never a second rules engine. Each open
// position subscribes to the states reached by its commands. A state can
// belong to multiple origins, including multiple views of the same game.
export class Projection {
  levels = [];
  depth = 0;
  solved = false;
  expanded = 0;
  sessions = new Map();
  constructor(arena, id, rows, side, SetType) {
    this.arena = arena;
    this.id = id;
    this.rows = rows;
    this.side = side;
    this.SetType = SetType;
    this.union = new SetType();
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.origin)) groups.set(row.origin, {nodes:new SetType(), ends:new SetType()});
      row.group = groups.get(row.origin);
      row.nodes = new SetType();
      row.ends = new SetType();
    }
  }
  level(turn) {
    return this.levels[turn] ??= {
      pending:new Frontier(), seen:new Map(), ends:new this.SetType(),
      rowEnds:this.rows.map(()=>new this.SetType()), terminals:new Map(), boundary:false, expanded:0
    };
  }
  // A matching route reads only existing edge lists. Replaying membership
  // for a newly opened view does not run moves or minimax again.
  seed() {
    const queue = [];
    this.level(0);
    this.rows.forEach((r,i) => this.arrive(0,r.id,r.tag,1n << BigInt(i),queue));
    this.drain(queue);
  }
  arrive(turn,id,tag,mask,queue) {
    const level = this.level(turn);
    if (tag) {
      level.ends.add(id);
      this.union.add(id);
      if (tag === 2) level.terminals.set(id,(level.terminals.get(id)??0n)|mask);
      else level.boundary = true;
    }
    let fresh = false;
    for (let bits=mask,i=0;bits;bits>>=1n,i++) if(bits & 1n) {
      const row=this.rows[i];
      if (row.nodes.add(id)) {
        row.group.nodes.add(id);
        fresh = true;
      }
      if (tag) {
        level.rowEnds[i].add(id);
        if(row.ends.add(id)) row.group.ends.add(id);
      }
    }
    if (tag === 2) return;
    const distance = turn + tag;
    const target = this.level(distance);
    const delta = mask & ~(target.seen.get(id) ?? 0n);
    if (!delta) return;
    target.pending.merge(id,delta);
    // Repeated physical states can form cycles across handoffs. Stop
    // automatic replay at a repeated horizon, never delete its work.
    if (this.arena.opened.has(id) && (fresh || distance <= this.depth || distance === turn ||
        Number.isFinite(this.arena.graph.cached(this.id,distance+1))))
      queue.push([distance,id]);
  }
  drain(queue) {
    while(queue.length) {
      const [turn,id,known] = queue.pop();
      const level = this.level(turn);
      const mask = level.pending.take(id);
      if (!mask) continue;
      const prior = level.seen.get(id) ?? 0n;
      level.seen.set(id,prior | mask);
      if (!prior) { level.expanded++; this.expanded++; }
      const links = known ?? this.arena.graph.commands(id);
      for (const link of links) this.arrive(turn,link>>>2,link&3,mask,queue);
    }
  }
  publish(id,links) {
    const queue=[];
    for(let h=0;h<this.levels.length;h++) {
      const level=this.levels[h];
      if(level.pending.has(id)) queue.push([h,id,links]);
    }
    if (!queue.length) return;
    this.drain(queue);
    this.arena.dirty.add(this);
  }
  // Resume exactly where the previous frame stopped. Earlier turns stay
  // closed; a new horizon starts at the previous handoff boundary.
  refresh() {
    while (!this.solved && !this.level(this.depth).pending.size) {
      const graph=this.arena.graph, horizon=this.depth+1;
      let v=graph.cached(this.id,horizon);
      // A last missing child may have completed in another view. Combine
      // already-cached scalar values without descending into any subtree.
      if(!Number.isFinite(v)&&this.rows.every(r=>Number.isFinite(graph.cached(r.id,horizon-Number(r.tag===1)))))
        v=graph.estimate(this.id,horizon,5);
      if (!Number.isFinite(v)) break;
      this.solved=!this.level(this.depth).boundary;
      const previous=this.level(this.depth++);
      // Earlier wins stay in every later boundary, including when the same
      // physical terminal was also found at a different handoff distance.
      if(!this.solved){
        const next=this.level(this.depth);
        for(const [id,mask] of previous.terminals){
          next.terminals.set(id,(next.terminals.get(id)??0n)|mask);
          next.ends.add(id);
          for(let i=0,bits=mask;bits;i++,bits>>=1n)if(bits&1n)next.rowEnds[i].add(id);
        }
      }
      this.arena.dirty.add(this);
    }
  }
  step(deadline) {
    this.refresh();
    if (this.solved) return;
    const level=this.level(this.depth);
    while (level.pending.size) {
      if (performance.now() >= deadline || this.arena.limited()) return;
      const id=level.pending.first();
      if (this.arena.opened.has(id)) this.drain([[this.depth,id]]);
      else this.arena.expand(id);
    }
    const remaining=deadline-performance.now();
    if (remaining>0 && !this.arena.limited()) {
      this.arena.graph.estimate(this.id,this.depth+1,remaining);
      this.arena.folded=true;
      this.refresh();
    }
  }
}
