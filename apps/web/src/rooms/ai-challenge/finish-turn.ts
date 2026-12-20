import { optimizeSequence, type createRoamerSimulation } from "@numeral-lord/game-core";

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
    for (const [key, edge] of sim.legal(x, nearby)) {
      if (edge.j === undefined || distance[edge.j]! < 0 || distance[edge.j]! >= left) continue;
      if (!available()) break;
      cursor.push(edge);
      nodes++;
      path.push(key);
      const line = visit(left - 1);
      path.pop();
      cursor.pop();
      if (line) return line;
    }
  }
  // In low-branching positions search all legal action orders, including
  // paths outside the local ring. A truncated bound is never a proof.
  if (available() && sim.legal(sim.root).size ** 2 <= budget) {
    const bound = optimizeSequence(sim, sim.root, { commands: 7, transitions: Math.floor(budget / 2) },
      () => 0, x => x.phase !== "action" || performance.now() >= deadline);
    nodes += bound.transitions;
    if (bound.exact && bound.lower === Infinity && bound.line) return { line: bound.line, nodes };
  }
  const line = visit(7);
  return { line, nodes };
}
