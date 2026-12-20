import { supplyComponent } from "./supply-graph.js";
import type { RoamerBoard } from "./roamer.js";

/** Per-simulation scratch space. No mutable traversal state lives on a position. */
export function createSupplyNetwork(
  adj: readonly (readonly number[])[], land: readonly boolean[],
  base: readonly boolean[], hubs: readonly number[]
) {
  const n = adj.length;
  const queue = new Int32Array(n);

  function connect(t: RoamerBoard) {
    let count = 0;
    t.p.fill(0);
    for (const i of hubs) if (t.a[i]) {
      t.p[i] = 1;
      queue[count++] = i;
    }
    for (let h = 0; h < count; h++) {
      const i = queue[h]!;
      for (const j of adj[i]!) {
        if (t.p[j] || !land[j] || t.a[i]! * t.a[j]! <= 0) continue;
        t.p[j] = 1;
        queue[count++] = j;
      }
    }
    return t;
  }

  const visited = new Uint8Array(n);

  // A legal move vacates only an unpowered source. A capture can cut
  // the defender's network; a failed strike can cut the attacker's.
  // Thus at most one previously powered cell disappears in a command.
  function cut(out: RoamerBoard, removed: number, side: number, touch?: (k: number) => void) {
    const { a, p, spent } = out;
    p[removed] = 0;
    let end = 0;
    const claim = (k: number) => {
      if (!p[k] || visited[k] || a[k]! * side <= 0) return false;
      visited[k] = 1;
      return true;
    };
    for (const seed of adj[removed]!) {
      const start = end;
      const component = supplyComponent(seed, queue, start, claim, k => adj[k]!, k => base[k]!);
      end = component.end;
      // All members of an isolated component lose one simultaneously.
      // Removing its zero stacks cannot break another powered component.
      if (!component.anchored) for (let h = start; h < end; h++) {
        const k = queue[h]!;
        touch?.(k);
        p[k] = 0;
        a[k] = a[k]! - side;
        if (!a[k]) spent[k] = 0;
      }
    }
    for (let h = 0; h < end; h++) visited[queue[h]!] = 0;
  }

  function update(out: RoamerBoard, i: number, j: number, side: number, touch?: (k: number) => void) {
    const { a, p } = out;
    if (p[i] && !a[i]) cut(out, i, side, touch);
    if (p[j] && a[j]! * side >= 0) cut(out, j, -side, touch);
    // Only the arrival can create a new supply path. Existing powered
    // components were already closed, so visit only newly lit cells.
    if (a[j]! * side <= 0 || !land[j]) return;
    if (!base[j] && !adj[j]!.some(k => p[k] && a[k]! * side > 0)) return;
    p[j] = 1;
    queue[0] = j;
    let end = 1;
    for (let h = 0; h < end; h++) {
      for (const k of adj[queue[h]!]!) {
        if (p[k] || !land[k] || a[k]! * side <= 0) continue;
        touch?.(k);
        p[k] = 1;
        queue[end++] = k;
      }
    }
  }

  return { connect, update };
}
