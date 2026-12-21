//! Delayed purchases through one fixed opposing turn. The ledger is
//! already included once in State.funds. Unbound cells stay powered
//! until their first departure or an event that would disconnect them.
use super::*;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Family {
    x: State,
    open: u128,
    cash: i32,
}
impl Family {
    fn bind(mut self, i: usize, n: i32) -> Self {
        self.open &= !bit(i);
        self.cash -= n;
        self.x.b.a[i] += self.x.side * n;
        self.x.funds[self.x.actor()] -= n as usize;
        if self.cash == 0 {
            self.open = 0;
        }
        self
    }
}

struct Proof {
    threshold: f64,
    end: f64,
    second: bool,
    work: usize,
    proved: HashSet<Family>,
}
impl Proof {
    // Universal over both allocations and final actions. A missing
    // proof simply sends the group back to the ordinary split.
    fn check(&mut self, g: &mut Graph, f: Family) -> bool {
        if self.work == 0 || (self.work % 32 == 0 && time() >= self.end) {
            return false;
        }
        self.work -= 1;
        let x = &f.x;
        if x.winner != 0 {
            return x.winner != x.side;
        }
        // If there is one more opposing turn, price the legal pass
        // and full spend, with income computed on this exact occupancy.
        let stop = if self.second {
            let income = bits(x.b.power).filter(|&i| x.b.a[i] * x.side < 0).count();
            let mut us = x.funds[x.actor()] as i64;
            let mut them = if income == 0 {
                0
            } else {
                (income + x.funds[1 - x.actor()]) as i64
            };
            for &v in &x.b.a {
                let n = (v * x.side) as i64;
                us += n.max(0);
                them += (-n).max(0);
            }
            (us - them) as f64 / (us + them) as f64
        } else {
            x.material(x.funds[x.actor()]) * x.side as f64
        };
        if stop > self.threshold {
            return false;
        }
        if self.proved.contains(&f) {
            return true;
        }
        let map = g.map.as_ref().unwrap();
        if g.reach.envelope(map, x, f.open, f.cash, self.second) <= self.threshold {
            return true;
        }
        let mut active = x.b;
        for i in bits(f.open) {
            active.a[i] += x.side * f.cash;
        }
        let mut moves = map.moves(&active, x.side);
        if !self.second {
            let foes = (0..N)
                .filter(|&i| active.a[i] * x.side < 0)
                .fold(0, |m, i| m | bit(i));
            let sources = moves.iter().fold(0, |m, &code| m | bit(code / N));
            let idle = g.reach.rear(map, &State { b: active, ..*x }, foes, sources);
            moves.retain(|&code| idle & bit(code / N) == 0);
        }
        g.reach.order(map, x, &mut moves);
        for m in moves {
            let i = m / N;
            if f.open & bit(i) != 0 {
                let start = if x.b.live(i, x.side) { 0 } else { 1 };
                for n in (start..=f.cash).rev() {
                    if !self.step(g, f.bind(i, n), m) {
                        return false;
                    }
                }
            } else if !self.step(g, f, m) {
                return false;
            }
        }
        self.proved.insert(f);
        true
    }
    fn step(&mut self, g: &mut Graph, f: Family, m: usize) -> bool {
        let map = g.map.as_ref().unwrap();
        let mut y = f;
        y.x.b = map.step(&f.x.b, m);
        // A loss of power can remove a one-point guard. Resolve the
        // affected coordinate BEFORE applying this command. Its strength
        // cannot change the legality of the already selected source.
        if let Some(i) = bits(f.open & !y.x.b.power).next() {
            for n in 0..=f.cash {
                if !self.step(g, f.bind(i, n), m) {
                    return false;
                }
            }
            return true;
        }
        if f.x.b.a[m % N] != 0 {
            y.x.terminal(map);
        }
        g.deferred += 1;
        self.check(g, y)
    }
}
impl Graph {
    pub(super) fn family(
        &mut self,
        mut x: State,
        open: u128,
        cash: i32,
        threshold: f64,
        end: f64,
        second: bool,
    ) -> bool {
        // Try only small proofs. Back off when recent attempts cost
        // much more than splitting. Never infer a value on failure.
        if !(1..=12).contains(&cash)
            || open.count_ones() < 2
            || (!second && self.deferred > 4000 + self.families * 250 && self.symbolic % 64 != 0)
        {
            return false;
        }
        x.action = true;
        let mut proof = Proof {
            threshold,
            end,
            second,
            work: 96,
            proved: HashSet::new(),
        };
        let ok = proof.check(self, Family { x, open, cash });
        if ok {
            self.families += 1;
        }
        ok
    }
}
