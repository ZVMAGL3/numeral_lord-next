import { Work } from "./kernel-position.js";

// A node denotes all suffix allocations satisfying the remaining budget.
// Outgoing arcs are disjoint intervals. Missing nodes denote unrestricted suffixes.
interface Arc { lo: number; hi: number; child: Node }
type Node = readonly Arc[] | null;
const empty: Node = [];

export class Allocations {
  private root: Node = null;
  constructor(readonly size: number, readonly budget: number, private work: Work) {
    if (!Number.isSafeInteger(size) || size < 0 || size > 81 ||
        !Number.isSafeInteger(budget) || budget < 0) throw new RangeError("Invalid allocation dimensions");
  }

  // Remove every x <= bound, sharing identical suffixes. Publish only on completion.
  exclude(bound: readonly number[]) {
    if (bound.length !== this.size || !bound.every(Number.isSafeInteger)) throw new RangeError("Invalid box");
    if (bound.some(x => x < 0)) return;
    const memo = new Map<Node, Map<number, Node>>();
    const cut = (node: Node, i: number): Node => {
      this.work.tick();
      if (node === empty || i === this.size) return empty;
      const byLevel = memo.get(node) ?? new Map<number, Node>();
      if (byLevel.has(i)) return byLevel.get(i)!;
      memo.set(node, byLevel);
      const result: Arc[] = [];
      for (const {lo,hi,child} of node ?? [{lo:0,hi:this.budget,child:null}]) {
        this.work.tick();
        const edge = Math.min(hi,bound[i]!);
        if (lo <= edge) {
          const rest = cut(child,i+1);
          if (rest !== empty) result.push({lo,hi:edge,child:rest});
        }
        if (edge < hi) result.push({lo:Math.max(lo,edge+1),hi,child});
      }
      const out = result.length ? result : empty;
      byLevel.set(i,out);
      return out;
    };
    this.root = cut(this.root,0);
  }

  // Union of two survivors' diagrams under the SAME global budget. Missing
  // intervals are empty, whereas null is a completely free suffix.
  private include(other: Allocations) {
    const memo = new Map<Node,Map<Node,Node>>();
    const merge = (a: Node,b: Node): Node => {
      this.work.tick();
      if (!a || !b) return null;
      if (a === empty || a === b) return b;
      if (b === empty) return a;
      const row = memo.get(a) ?? new Map<Node,Node>();
      if (row.has(b)) return row.get(b)!;
      memo.set(a,row);
      const out: Arc[] = [];
      let i = 0, j = 0, x = 0;
      while (x <= this.budget) {
        this.work.tick();
        const l = a[i], r = b[j];
        if (!l && !r) break;
        const end = (arc?: Arc) => !arc ? this.budget : x < arc.lo ? arc.lo-1 : arc.hi;
        const hi = Math.min(end(l),end(r));
        const child = merge(l && l.lo <= x ? l.child : empty,r && r.lo <= x ? r.child : empty);
        const prev = out.at(-1);
        if (child !== empty) {
          if (prev && prev.hi+1 === x && prev.child === child) prev.hi = hi;
          else out.push({lo:x,hi,child});
        }
        if (l?.hi === hi) i++;
        if (r?.hi === hi) j++;
        x = hi+1;
      }
      row.set(b,out);
      return out;
    };
    this.root = merge(this.root,other.root);
  }

  // Each target needs a distinct attacker. Losing all targets requires
  // losing EVERY independent component, so survival is a union, not a product.
  static defend(size: number,budget: number,work: Work,targets: readonly Target[],force: readonly number[]) {
    const edges = targets.map(t => t.sources.filter(i => force[i]! >= t.guard));
    const groups = components(edges);
    const safe = new Allocations(size,budget,work);
    safe.root = empty;
    let matches = 0;
    for (const group of groups) {
      const part = new Allocations(size,budget,work);
      const rows = group.map(t => edges[t]!);
      if (group.length === 1 && rows[0]!.length) {
        // All smaller boxes are contained in the strongest attacker's box.
        rows[0] = [rows[0]!.reduce((a,b) => force[a]! >= force[b]! ? a : b)];
      }
      let found = false;
      for (const match of assignments(rows,work)) {
        matches++;
        found = true;
        const bound = Array<number>(size).fill(budget);
        for (const [i,u] of match.entries()) {
          const t = targets[group[i]!]!;
          bound[t.slot] = force[u]! - t.guard;
        }
        part.exclude(bound);
        if (part.root === empty) break;
      }
      if (!found) return {family:part,groups:groups.length,matches};
      safe.include(part);
    }
    return {family:safe,groups:groups.length,matches};
  }

  contains(points: readonly number[]) {
    if (points.length !== this.size) return false;
    let node: Node = this.root, left = this.budget;
    for (const x of points) {
      if (!Number.isSafeInteger(x) || x < 0 || (left -= x) < 0) return false;
      if (node) {
        const arc: Arc | undefined = node.find(a => a.lo <= x && x <= a.hi);
        if (!arc) return false;
        node = arc.child;
      }
    }
    return node !== empty;
  }

  count() {
    const memo = new Map<Node, Map<number,bigint>>();
    const visit = (node: Node, i: number, left: number): bigint => {
      this.work.tick();
      if (node === empty) return 0n;
      if (!node) {
        // Stars and bars, with an extra slot for unspent points.
        let n = 1n;
        for (let j = 1; j <= this.size-i; j++) n = n * (BigInt(left)+BigInt(j)) / BigInt(j);
        return n;
      }
      const cache = memo.get(node) ?? new Map<number,bigint>();
      if (cache.has(left)) return cache.get(left)!;
      memo.set(node,cache);
      let n = 0n;
      for (const a of node) {
        for (let x = a.lo; x <= Math.min(left,a.hi); x++) n += visit(a.child,i+1,left-x);
      }
      cache.set(left,n);
      return n;
    };
    return visit(this.root,0,this.budget);
  }

  vectors() {
    const path = new Array<number>(this.size), work = this.work;
    function* visit(node: Node, i: number, left: number): Generator<number[]> {
      work.tick();
      if (node === empty) return;
      if (i === path.length) { yield path.slice(); return; }
      for (const a of node ?? [{lo:0,hi:left,child:null}]) {
        for (let x = a.lo; x <= Math.min(left,a.hi); x++) {
          path[i] = x;
          yield* visit(a.child,i+1,left-x);
        }
      }
    }
    return visit(this.root,0,this.budget);
  }
}

interface Target { slot: number; guard: number; sources: readonly number[] }

// Connected components of the bipartite incidence graph, projected onto forts.
function components(edges: readonly (readonly number[])[]) {
  const owners = new Map<number,number[]>();
  for (const [i,row] of edges.entries()) for (const u of row) {
    const list = owners.get(u) ?? [];
    list.push(i);
    owners.set(u,list);
  }
  const unseen = new Set(edges.keys()), groups: number[][] = [];
  for (const start of unseen) {
    const group = new Set([start]);
    unseen.delete(start);
    for (const t of group) for (const u of edges[t]!) {
      for (const j of owners.get(u) ?? []) if (unseen.delete(j)) group.add(j);
      owners.delete(u);
    }
    groups.push([...group]);
  }
  return groups;
}

// Enumerate injective attacker-to-fort assignments, never permutations of the
// same assignment. A unit cannot be spent on two different targets.
export function* assignments(edges: readonly (readonly number[])[], work: Work) {
  const order = edges.map((_,i) => i).sort((a,b) => edges[a]!.length - edges[b]!.length);
  const used = new Set<number>(), result: number[] = [];
  function* visit(i: number): Generator<number[]> {
    work.tick();
    if (i === order.length) { yield result.slice(); return; }
    const t = order[i]!;
    for (const u of edges[t]!) {
      if (used.has(u)) continue;
      used.add(u);
      result[t] = u;
      yield* visit(i+1);
      used.delete(u);
    }
  }
  yield* visit(0);
}
