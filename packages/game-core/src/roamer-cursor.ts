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

  function touch(i: number) {
    if (seen[i]) return;
    seen[i] = 1;
    log.push(i, a[i]!, p[i]!, spent[i]!, counter[i]!);
    writes++;
  }

  function pop() {
    const frame = frames.pop();
    if (!frame) throw new RangeError("No command to undo");
    for (let k = log.length - 5; k >= frame.offset; k -= 5) {
      const i = log[k]!;
      seen[i] = 0;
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
    push, pop,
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
