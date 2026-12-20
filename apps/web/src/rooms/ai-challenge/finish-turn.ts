import type { createRoamerSimulation, RoamerEdge } from "@numeral-lord/game-core";

type Simulation = ReturnType<typeof createRoamerSimulation>;

/** Search for a win before handing over control. Local moves include clearing
 * blockers and sacrificing a stack before a second attacker strikes. A miss
 * says nothing about lines outside this neighborhood or the search budget. */
export function findFinish(sim: Simulation, deadline: number, budget: number) {
  const cursor = sim.cursor();
  const path: string[] = [];
  const visited = new Map<string, number>();
  let nodes = 0;
  const available = () => nodes < budget && performance.now() < deadline;

  function visit(left: number): string[] | undefined {
    const x = cursor.position;
    if (x.winner === 1) return path.slice();
    if (!left || x.side !== 1 || x.phase !== "action" || !available()) return;
    const key = cursor.identity();
    if ((visited.get(key) ?? 0) >= left) return;
    visited.set(key, left);
    const { a, p } = x.t;
    const targets = sim.base.flatMap((hub, i) => hub && a[i]! < 0 ? [i] : []);
    if (!targets.length || targets.length > left) return;

    // Rebuild after a capture. Losing or gaining a stronghold changes the
    // relevant front, and potentially the power of all remaining stacks.
    const distance = new Int16Array(a.length).fill(-1);
    const nearby = targets.slice();
    for (const i of targets) distance[i] = 0;
    for (const i of nearby) {
      if (distance[i]! >= Math.min(4, left)) break;
      for (const j of sim.adj[i]!) if (distance[j] === -1) {
        distance[j] = distance[i]! + 1;
        nearby.push(j);
      }
    }
    if (!nearby.some(i => a[i]! > p[i]! && !x.t.spent[i])) return;
    const moves: { key: string; edge: RoamerEdge; priority: number }[] = [];
    for (const [key, edge] of sim.legal(x, nearby)) {
      if (edge.j === undefined) continue;
      const { i, j } = edge;
      if (distance[j]! < 0 || distance[j]! >= distance[i]!) continue;
      const force = a[i]! - p[i]!;
      const finishes = distance[j] === 0 && force >= -a[j]!;
      const priority = (finishes ? 100 : 0) - distance[j]! * 10
        - (sim.base[i] && !finishes ? 5 : 0) + Math.min(4, force);
      moves.push({ key, edge, priority });
    }
    moves.sort((a, b) => b.priority - a.priority);
    for (const move of moves) {
      if (!available()) break;
      cursor.push(move.edge);
      nodes++;
      path.push(move.key);
      const line = visit(left - 1);
      path.pop();
      cursor.pop();
      if (line) return line;
    }
  }
  const line = visit(7);
  return { line, nodes };
}
