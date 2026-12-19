// Research adapter. Only use with PositionSpace's default two-seat rules.
// Keep the planner's sign convention fixed for the entire rollout.
import { planner } from "../../apps/web/src/rooms/ai-challenge/tree/planner.js";
import { PositionSpace } from "./kernel-position.ts";

const standard = new PositionSpace();
const maxStack = 2 ** 31 - 1;
export class OutsideModel extends Error {}

export function studyModel(space, state) {
  if (space.env.fingerprint !== standard.env.fingerprint || !standard.accepts(state)
      || !["action", "reinforcement"].includes(state.turn.phase) || state.result
      || !Number.isSafeInteger(state.turn.round) || state.turn.round < 1
      || Object.values(state.cells).some(c => c.unitId && state.units[c.unitId]?.cellId !== c.id)
      || Object.values(state.units).some(u => u.strength > maxStack)
      || Object.entries(state.turn.counterattacksUsed).some(([k,n]) => !state.cells[k]
        || !Number.isInteger(n) || n < 0 || n > (space.forts.includes(k) ? 6 : 1))) {
    throw new OutsideModel("Unsupported root");
  }
  const sim = planner(state);
  const cells = [...sim.idx.keys()];
  const rootId = state.turn.currentPlayerId;
  const sign = id => id === rootId ? 1 : -1;
  const players = Object.values(state.players);
  const seats = Object.fromEntries(players.map(p => [sign(p.id), p.seat]));
  const root = {
    t: sim.root, side: 1, round: state.turn.round, phase: state.turn.phase, winner: 0,
    funds: Object.fromEntries(players.map(p => [sign(p.id), p.reinforcementPoints]))
  };
  const indices = cells.map((_, i) => i);
  const owns = (t, side) => indices.some(i => sim.base[i] && side * t.a[i] > 0);
  const income = (t, side) => indices.filter(i => t.p[i] && t.a[i] * side > 0).length;
  const key = (s, m) => {
    if (!m.unitId) return m.type;
    return [m.type, s.units[m.unitId].cellId, m.destinationId ?? m.targetId].join("|");
  };
  function legal({ t, phase, funds, side }) {
    const out = new Map();
    if (phase === "action") {
      out.set("end-action-phase", {});
      for (const { i, j } of sim.actions(t, side)) {
        const type = t.a[j] ? "attack-unit" : "move-unit";
        out.set([type, cells[i], cells[j]].join("|"), { i, j });
      }
    } else if (phase === "reinforcement") {
      out.set("end-reinforcement-phase", {});
      if (funds[side]) for (const i of indices) {
        if (t.a[i] * side > 0 && t.p[i]) out.set("reinforce-unit|" + cells[i] + "|", { i });
      }
    }
    return out;
  }
  const stop = x => ({ ...x, phase: "reinforcement", t: { ...x.t, spent: new Int32Array(sim.n) } });
  const auto = x => sim.actions(x.t, x.side).length ? x : stop(x);
  function step(x, { i, j }) {
    const { side, t } = x;
    if (x.phase === "action") {
      if (i === undefined) return stop(x);
      const next = sim.apply(t, i, j);
      // A depowered stack can vanish even if its exhaustion bit was set.
      for (const k of indices) if (!next.a[k]) next.spent[k] = 0;
      for (const loser of [side, -side]) {
        if (owns(next, loser)) continue;
        const funds = { ...x.funds };
        for (const k of indices) if (next.a[k] * loser > 0) {
          next.a[k] = next.p[k] = next.spent[k] = 0;
          funds[loser] = 0;
        }
        return { ...x, t: next, funds, winner: -loser, phase: "finished" };
      }
      return auto({ ...x, t: next });
    }
    const funds = { ...x.funds };
    if (i !== undefined && Math.abs(t.a[i]) === maxStack) throw new OutsideModel("Stack overflow");
    const next = i === undefined ? t : sim.charge(t, i, side);
    if (i !== undefined && --funds[side]) return { ...x, t: next, funds };
    funds[-side] += income(next, -side);
    if (!Number.isSafeInteger(funds[-side]) || x.round >= Number.MAX_SAFE_INTEGER) {
      throw new OutsideModel("Turn overflow");
    }
    return auto({ ...x, t: sim.renew(next), funds, side: -side, phase: "action",
      round: x.round + Number(seats[-side] <= seats[side]) });
  }
  return { root, legal, key, step, cells, sign, income };
}
