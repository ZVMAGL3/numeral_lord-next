// Two teams. Edge sums are always in the parent actor's perspective.
export function sample(weights, random) {
  let draw = random() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < weights.length; i++) if ((draw -= weights[i]) < 0) return i;
  return weights.length - 1;
}

export async function search(env, root, predict, simulations, random) {
  async function expand(node) {
    node.input = env.encode(node.state);
    const { policy, value } = await predict(node.input);
    if (policy.length !== node.input.intents.length || !policy.length ||
        !Number.isFinite(value) || Math.abs(value) > 1 ||
        !policy.every(p => Number.isFinite(p) && p >= 0) ||
        Math.abs(policy.reduce((a,b) => a+b, 0) - 1) > 1e-5) throw Error("Invalid prediction");
    node.edges = policy.map(prior => ({ prior, n: 0, sum: 0 }));
    node.visits = 0;
    node.value = value;
    return value;
  }
  if (!root.edges) await expand(root);
  const noise = root.edges.map(() => -Math.log(1 - random()));
  const total = noise.reduce((a,b) => a+b, 0);
  const priors = root.edges.map((e,i) => total ? 0.75*e.prior + 0.25*noise[i]/total : e.prior);
  const before = root.edges.map(e => e.n);
  let crossed = 0;
  for (let i = 0; i < simulations; i++) {
    const path = [];
    let node = root, team, value;
    while (true) {
      let best = -Infinity, index = 0;
      const scale = 1.5 * Math.sqrt(node.visits + 1);
      node.edges.forEach((e,k) => {
        const p = node === root ? priors[k] : e.prior;
        // A biased early value head can otherwise make every unexplored
        // alternative preferable to a handoff (or freeze out all siblings).
        const q = e.n ? e.sum/e.n : node.value;
        const score = q + scale*p/(1+e.n);
        if (score > best) { best = score; index = k; }
      });
      // Spend one simulation on a sampled prior even under tiny budgets.
      if (node === root && i === 0) index = sample(priors, random);
      const edge = node.edges[index];
      team = node.input.teamId;
      path.push({ node, edge });
      edge.child ??= { state: env.step(node.state, node.input.intents[index]) };
      node = edge.child;
      value = env.terminalValue(node.state, team);
      if (value !== null) break;
      team = env.team(node.state);
      if (!node.edges) {
        value = await expand(node);
        // On first handoff, evaluate one actual reply before backing up.
        if (team !== root.input.teamId && path.at(-1).node.input.teamId === root.input.teamId &&
            !path.some(x => x.node.input.teamId !== root.input.teamId)) continue;
        break;
      }
    }
    if (path.some(x => x.node.input.teamId !== root.input.teamId)) crossed++;
    for (const x of path) {
      x.node.visits++;
      x.edge.n++;
      x.edge.sum += x.node.input.teamId === team ? value : -value;
    }
  }
  // Reuse the subtree for selection, label only visits made at this root.
  const policy = root.edges.map((e,i) => (e.n - before[i])/simulations);
  return { policy, crossed };
}

export async function play(env, predict, { simulations, limit, random }) {
  let root = { state: env.initialState() }, crossed = 0;
  const moves = [], rows = [];
  while (moves.length < limit) {
    const { policy, crossed: count } = await search(env, root, predict, simulations, random);
    crossed += count;
    const index = sample(policy, random);
    moves.push(root.input.intents[index]);
    rows.push({ ...root.input, policy });
    root = root.edges[index].child;
    const result = env.terminalValue(root.state, rows[0].teamId);
    if (result !== null) {
      for (const row of rows) row.result = env.terminalValue(root.state, row.teamId);
      return { moves, rows, result, crossed };
    }
  }
  return { moves, rows: [], result: null, crossed };
}
