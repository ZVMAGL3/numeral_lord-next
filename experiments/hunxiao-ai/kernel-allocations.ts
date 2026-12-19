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
