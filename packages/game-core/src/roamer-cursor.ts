import type { RoamerEdge, RoamerPosition } from "./roamer.js";

type Advance = (x: RoamerPosition, edge: RoamerEdge, touch: (index: number) => void) => RoamerPosition;
type Frame = { position: RoamerPosition; offset: number; balance: number };

/** Depth-first search only. position borrows the working arrays until the
 * next push/pop. Use simulation.step for persistent sibling positions. */
export function createCursor(start: RoamerPosition, advance: Advance) {
  const a = start.t.a.slice(), p = start.t.p.slice();
  const spent = start.t.spent.slice(), counter = start.t.counter.slice();
  let position: RoamerPosition = { ...start, funds: { ...start.funds }, t: { a, p, spent, counter } };
  const frames: Frame[] = [];
  const log: number[] = [];
  const seen = new Uint8Array(a.length);
  const contribution = (v: number, power: number) => v + Math.sign(v) * power;
  let balance = a.reduce((s, v, i) => s + contribution(v, p[i]!), 0);
  let writes = 0;

  // Exact simulation-local keys. Power follows from occupancy and terrain.
  // Preserve marks on empty cells, and invalidate blocks on both push and pop.
  const blocks = new Array<string>(Math.ceil(a.length / 16));
  const dirty = new Uint8Array(blocks.length).fill(1);
  function identity() {
    for (let block = 0; block < blocks.length; block++) {
      if (!dirty[block]) continue;
      const start = block * 16;
      let part = "";
      for (let i = start; i < Math.min(start + 16, a.length); i++) {
        const v = a[i]!;
        if (v || spent[i] || counter[i]) {
          part += "|" + i + "," + v + "," + spent[i] + "," + counter[i];
        }
      }
      blocks[block] = part;
      dirty[block] = 0;
    }
    const { side, round, phase, winner, funds } = position;
    return side + "|" + round + "|" + phase + "|" + winner + "|" + funds[1] + "|" + funds[-1] + blocks.join("");
  }

  function touch(i: number) {
    if (seen[i]) return;
    seen[i] = 1;
    dirty[i >>> 4] = 1;
    log.push(i, a[i]!, p[i]!, spent[i]!, counter[i]!);
    writes++;
  }

  function pop() {
    const frame = frames.pop();
    if (!frame) throw new RangeError("No command to undo");
    for (let k = log.length - 5; k >= frame.offset; k -= 5) {
      const i = log[k]!;
      seen[i] = 0;
      dirty[i >>> 4] = 1;
      a[i] = log[k + 1]!;
      p[i] = log[k + 2]!;
      spent[i] = log[k + 3]!;
      counter[i] = log[k + 4]!;
    }
    log.length = frame.offset;
    position = frame.position;
    balance = frame.balance;
  }

  function push(edge: RoamerEdge) {
    const offset = log.length;
    frames.push({ position, offset, balance });
    try {
      position = advance(position, edge, touch);
      for (let k = offset; k < log.length; k += 5) {
        const i = log[k]!;
        seen[i] = 0;
        balance += contribution(a[i]!, p[i]!) - contribution(log[k + 1]!, log[k + 2]!);
      }
    } catch (error) {
      pop();
      throw error;
    }
  }

  return {
    push, pop, identity,
    get position() { return position; },
    get depth() { return frames.length; },
    get loggedCells() { return writes; },
    get economy() {
      if (position.winner) return position.winner * Number.MAX_SAFE_INTEGER;
      const score = position.funds[1]! - position.funds[-1]! + balance;
      if (!Number.isSafeInteger(score) || Math.abs(score) >= Number.MAX_SAFE_INTEGER)
        throw new RangeError("Economic score outside supported range");
      return score;
    }
  };
}
