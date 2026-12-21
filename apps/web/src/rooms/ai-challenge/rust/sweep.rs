//! Purchases A, a complete B turn, A's reply and optionally B's final turn.
use super::*;

// All positions within one sweep share occupancy, power, map, side,
// B's funds and fresh counters. Only the allocation of A's cash varies.
struct Defense {
    before: State,
    after: State,
}
impl Defense {
    fn transfer(&self, x: &State, variable: u128, owned: u128) -> Option<State> {
        let mut y = self.after;
        for i in bits(owned) {
            if variable & bit(i) == 0 && x.b.a[i] == self.before.b.a[i] {
                continue;
            }
            // B can only reduce or remove A's guards. Identical strength
            // and power guarantee no attack or supply cut at this cell.
            // Thus every step, capture, stop and anchor test is unchanged.
            if y.b.a[i] != self.before.b.a[i] || y.b.p(i) == 0 {
                return None;
            }
            y.b.a[i] = x.b.a[i];
        }
        y.funds[x.actor()] =
            x.funds[x.actor()] + (y.funds[x.actor()] - self.before.funds[x.actor()]);
        // Handoff can automatically skip A's action phase. Different
        // purchases change that test. In the final reply solver an
        // empty action list is identical to a forced stop.
        y.action = true;
        Some(y)
    }
}

struct Sweep {
    owned: u128,
    left: usize,
    order: Path,
    end: f64,
    limit: usize,
    defense: Option<Defense>,
}
impl Sweep {
    fn prove(&mut self, g: &mut Graph, x: &State, variable: u128, threshold: f64) -> Option<f64> {
        if threshold <= -1. && self.left != 4 {
            return None;
        }

        let extra = if variable == 0 {
            0
        } else {
            x.funds[x.actor()] as i32
        };
        if self.left == 4 {
            // Expand onto vacant land only, so the same B sequence
            // works for every completion. This is just one witness.
            let map = g.map.as_ref().unwrap();
            let mut z = *x;
            z.handoff(map);
            while z.action {
                let m = map
                    .moves(&z.b, z.side)
                    .into_iter()
                    .find(|&m| z.b.p(m / N) > 0 && z.b.a[m % N] == 0 && map.land & bit(m % N) != 0);
                let Some(m) = m else { break };
                z.b = map.step(&z.b, m);
            }
            let own = bits(z.b.power)
                .filter(|&i| z.b.a[i] * z.side > 0)
                .fold(0, |m, i| m | bit(i));
            let y = g.reach.defend(map, &z, own);
            let v = g.reach.envelope(map, &y, variable, extra, true);
            if v <= threshold {
                g.four += 1;
                return Some(v);
            }
            if threshold > -1. && g.family(y, variable, extra, threshold, self.end, true) {
                g.four += 1;
                return Some(threshold);
            }
            return Some(v);
        }
        if let Some(y) = self
            .defense
            .as_ref()
            .and_then(|d| d.transfer(x, variable, self.owned))
        {
            let v = g
                .reach
                .envelope(g.map.as_ref().unwrap(), &y, variable, extra, false);
            if v <= threshold {
                g.reused += 1;
                return Some(v);
            }
            if variable.count_ones() >= 2
                && g.family(y, variable, extra, threshold, self.end, false)
            {
                g.reused += 1;
                return Some(threshold);
            }
            if variable != 0 && variable.count_ones() <= 5 {
                if let Some(projected) = g.project(y, variable, extra) {
                    let (a, b) = if x.side > 0 {
                        (threshold, threshold.next_up())
                    } else {
                        (-threshold.next_up(), -threshold)
                    };
                    if let Some((v, _)) = g.reply(&projected, self.end, true, a, b) {
                        let v = v * x.side as f64;
                        if v <= threshold {
                            g.reused += 1;
                            return Some(v);
                        }
                    }
                }
            }
        }
        if extra == 0 {
            return None;
        }
        let map = g.map.as_ref().unwrap();
        let mut z = *x;
        z.handoff(map);
        // One fixed legal response to the whole family. Its exact
        // allocation need not be optimal. B can always stop and buy.
        let own = bits(z.b.power)
            .filter(|&i| z.b.a[i] * z.side > 0)
            .fold(0, |m, i| m | bit(i));
        let y = g.reach.defend(map, &z, own);
        let v = g.reach.envelope(map, &y, variable, extra, false);
        (v <= threshold).then_some(v)
    }

    // Negamax coordinates relative to the purchasing actor throughout.
    // A prefix represents all integer completions with sum <= balance.
    fn visit(
        &mut self,
        g: &mut Graph,
        x: &State,
        slots: u128,
        mut a: f64,
        b: f64,
        mask: Option<u128>,
    ) -> Option<f64> {
        if time() >= self.end || g.states.len() >= self.limit {
            return None;
        }
        let money = x.funds[x.actor()];
        let variable = if money == 0 { 0 } else { slots };
        if mask == Some(0) {
            return Some(a);
        }
        let upper = self.prove(g, x, variable, a).unwrap_or(1.);
        if upper <= a {
            if variable != 0 {
                g.symbolic += 1;
            }
            return Some(upper);
        }
        // A legal defense bounds every child even without an
        // incumbent. A fail-high at that bound proves equality.
        if upper < b {
            g.narrowed += 1;
        }
        let b = b.min(upper);
        if variable == 0 {
            let mut y = *x;
            y.handoff(g.map.as_ref().unwrap());
            let id = if g.caching() {
                Some(g.intern(y))
            } else {
                g.find(&y, Graph::hash(&y))
            };
            let side = x.side as f64;
            let search = |g: &mut Graph, hi: f64| {
                let (lo, hi) = if side > 0. { (a, hi) } else { (-hi, -a) };
                g.search(id, &y, self.left - 1, self.end, self.limit, true, lo, hi)
                    .map(|v| side * v)
            };
            g.last_defense = None;
            let hi = if a > -1. { a.next_up().min(b) } else { b };
            let mut v = search(g, hi)?;
            if hi < b && v > a && v < b {
                v = search(g, b)?;
            }
            if self.left == 3 {
                if let Some(after) = g.last_defense.take() {
                    self.defense = Some(Defense { before: *x, after });
                }
            }
            return Some(v.min(upper));
        }
        let j = self.order[self.order.len() - variable.count_ones() as usize];
        let mut pending = mask;
        if pending.is_none()
            && a > -1.
            && (self.left == 4
                || self.owned.count_ones() >= 6
                || money >= 5
                || x.b.power.count_ones() < 9)
        {
            let order = &self.order[self.order.len() - variable.count_ones() as usize..];
            pending = g.cover(x, order, self.left, a, self.end);
            if pending == Some(0) {
                return Some(a);
            }
        }
        let mut best: f64 = -1.;
        for n in 0..=money {
            let mut z = *x;
            z.b.a[j] += x.side * n as i32;
            z.funds[x.actor()] -= n;
            let child = pending.map(|bits| {
                let size = cover::count(variable.count_ones() as usize - 1, money - n);
                pending = Some(bits.checked_shr(size as u32).unwrap_or(0));
                bits & cover::low(size)
            });
            let v = self.visit(g, &z, slots & !bit(j), a, b, child)?;
            best = best.max(v);
            a = a.max(v);
            if a >= b {
                g.cuts += 1;
                break;
            }
        }
        Some(best.min(upper))
    }
}
impl Graph {
    pub(super) fn sweep(
        &mut self,
        x: &State,
        owned: u128,
        left: usize,
        end: f64,
        limit: usize,
        a: f64,
        b: f64,
    ) -> Option<f64> {
        let mut group = Sweep {
            owned,
            left,
            order: self.reach.split_order(x, owned),
            end,
            limit,
            defense: None,
        };
        let (lo, hi) = if x.side > 0 { (a, b) } else { (-b, -a) };
        group
            .visit(self, x, owned, lo, hi, None)
            .map(|v| v * x.side as f64)
    }
}
