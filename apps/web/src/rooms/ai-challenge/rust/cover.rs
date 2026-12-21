//! A bit denotes a complete A allocation, including any savings.
//! For each legal B policy compute a superset of rows where some
//! A continuation might beat the threshold. Intersect across B.
use super::*;

pub(super) fn count(k: usize, r: usize) -> usize {
    let mut c = 1;
    for i in 1..=k {
        c = c * (r + i) / i;
        if c > 128 {
            return 129;
        }
    }
    c
}
pub(super) fn low(n: usize) -> u128 {
    u128::MAX >> (128 - n)
}
struct Rows {
    // need[i][n] contains exactly the rows buying at least n at i.
    need: Vec<[u128; 13]>,
}
impl Rows {
    fn mark(&mut self, cells: &[usize], cash: usize, mut start: usize) {
        if let Some((&i, rest)) = cells.split_first() {
            for n in 0..=cash {
                let width = count(rest.len(), cash - n);
                let set = low(width) << start;
                for k in 1..=n {
                    self.need[i][k] |= set;
                }
                self.mark(rest, cash - n, start);
                start += width;
            }
        }
    }
}

// One mobile stack never branches into two mobile stacks. Its original
// source selects a row mask even after several captures.
#[derive(Clone, Copy)]
struct Stack {
    origin: usize,
    at: usize,
    base: i32,
}
struct Fight<'a> {
    map: &'a Map,
    cost: &'a [[u8; N]],
    rows: Option<&'a Rows>,
    side: i32,
    threshold: f64,
    second: bool,
    end: f64,
    work: usize,
    stop: u128,
}
impl Fight<'_> {
    // Quiet moves are relaxed to least travel costs. A real hit of
    // force f needs at least f+travel-base purchased points. Allow
    // weaker hits as well and ignore all friendly collateral damage.
    fn threats(
        &mut self,
        b: &Board,
        foes: u128,
        stacks: &mut [Stack],
        us: i64,
        them: i64,
        mut lanes: u128,
    ) -> Option<u128> {
        self.work = self.work.checked_sub(1)?;
        if self.work % 64 == 0 && time() >= self.end {
            return None;
        }
        let income = if self.second {
            (b.power & foes).count_ones() as i64
        } else {
            0
        };
        if foes & self.map.hubs == 0
            || (us - them - income) as f64 / (us + them + income) as f64 > self.threshold
        {
            return Some(lanes);
        }
        let mut bad = 0;
        for idx in 0..stacks.len() {
            let unit = stacks[idx];
            if unit.base < -12 {
                continue;
            }
            for j in bits(foes) {
                let cost = self.cost[unit.at][j];
                if cost == 255 {
                    continue;
                }
                let avail = unit.base - cost as i32;
                let guard = b.a[j].abs();
                for hit in 1..=guard {
                    let price = (hit - avail).max(0) as usize;
                    if price > 12 {
                        break;
                    }
                    let mask = if price == 0 {
                        lanes
                    } else if let Some(r) = self.rows {
                        lanes & r.need[unit.origin][price]
                    } else {
                        break;
                    };
                    if mask == 0 {
                        break;
                    }
                    let mut next = *b;
                    let paid = if b.counter[j] < if self.map.hubs & bit(j) != 0 { 6 } else { 1 } {
                        next.counter[j] += 1;
                        hit
                    } else {
                        0
                    };
                    let mut lost = hit;
                    let mut rest = foes;
                    next.a[j] += self.side * hit;
                    stacks[idx].base = -100;
                    if hit == guard {
                        rest &= !bit(j);
                        if b.p(j) > 0 {
                            let cut = self.map.disconnected(&next, j, -self.side);
                            next.power &= !(bit(j) | cut);
                            for k in bits(cut) {
                                next.a[k] += self.side;
                                lost += 1;
                                if next.a[k] == 0 {
                                    rest &= !bit(k);
                                }
                            }
                        }
                        // Only a powered capture can continue. It
                        // reserves one guard after paying the counter.
                        if self.map.land & bit(j) != 0 && self.stop & bit(j) == 0 {
                            stacks[idx] = Stack {
                                origin: unit.origin,
                                at: j,
                                base: avail - paid - 1,
                            };
                        }
                    }
                    let response = self.threats(
                        &next,
                        rest,
                        stacks,
                        us - paid as i64,
                        them - lost as i64,
                        mask,
                    );
                    // Restore even on an interrupted column. The next
                    // policy starts with every original stack available.
                    stacks[idx] = unit;
                    bad |= response?;
                    lanes &= !bad;
                    if lanes == 0 {
                        return Some(bad);
                    }
                }
            }
        }
        Some(bad)
    }
}
impl Graph {
    fn routes<'a>(
        cache: &'a mut HashMap<u128, Vec<[u8; N]>>,
        map: &Map,
        mask: u128,
    ) -> &'a [[u8; N]] {
        if cache.len() >= 128 && !cache.contains_key(&mask) {
            cache.clear();
        }
        cache
            .entry(mask)
            .or_insert_with(|| bounds::Reach::distances(map, mask))
    }
    // Singleton version for a concrete purchase. A failure to beat
    // the window is a bound only and has no associated reply line.
    pub(super) fn defended(&mut self, x: &State, a: f64, end: f64) -> bool {
        let map = self.map.as_ref().unwrap();
        let mut stacks = Vec::new();
        let mut foes = 0;
        let mut us = x.funds[x.actor()] as i64;
        let mut them = 0;
        for (i, &v) in x.b.a.iter().enumerate() {
            let n = v * x.side;
            if n < 0 {
                foes |= bit(i);
                them -= n as i64;
            } else {
                us += n as i64;
                if x.b.live(i, x.side) {
                    stacks.push(Stack {
                        origin: i,
                        at: i,
                        base: n - x.b.p(i),
                    });
                }
            }
        }
        if stacks.len() < 2 || foes & x.b.spent != 0 {
            return false;
        }
        let mut stop = 0;
        for j in bits(foes & map.hubs) {
            let force = map.adj[j]
                .iter()
                .filter(|&&k| x.b.live(k, x.side))
                .map(|&k| x.b.a[k].abs() - x.b.p(k))
                .sum::<i32>();
            if force < x.b.a[j].abs() {
                for &k in &map.adj[j] {
                    stop |= bit(k);
                }
            }
        }
        let wall = self.reach.permanent(map, &x.b, x.side);
        let cost = Self::routes(&mut self.routes, map, stop | wall);
        let mut game = Fight {
            map,
            cost,
            rows: None,
            side: x.side,
            threshold: a,
            second: false,
            end,
            work: 72,
            stop,
        };
        let ok = game.threats(&x.b, foes, &mut stacks, us, them, 1) == Some(0);
        self.strikes += 72 - game.work;
        ok
    }

    pub(super) fn cover(
        &mut self,
        x: &State,
        order: &[usize],
        left: usize,
        a: f64,
        end: f64,
    ) -> Option<u128> {
        let cash = x.funds[x.actor()];
        let len = count(order.len(), cash);
        if !(3..=128).contains(&len) || cash > 12 {
            return None;
        }
        if len < 10 && x.b.power.count_ones() >= 9 && left == 3 {
            return None;
        }
        let mut z = *x;
        let map = self.map.as_ref().unwrap();
        z.handoff(map);
        let mut pending = low(len);
        // Capture a fixed guard only if all unbound cells keep power.
        // This is an optional policy, not a restriction on B's choices.
        if z.action && len >= 10 {
            let variable = order.iter().fold(0, |m, &i| m | bit(i));
            for m in map.moves(&z.b, z.side) {
                let (i, j) = (m / N, m % N);
                if z.b.a[j] == 0
                    || variable & bit(j) != 0
                    || z.b.a[i].abs() - z.b.p(i) < z.b.a[j].abs()
                {
                    continue;
                }
                let mut t = z;
                t.b = map.step(&z.b, m);
                if t.b.power & variable != variable {
                    continue;
                }
                t.terminal(map);
                if t.winner == z.side {
                    self.covered += len;
                    return Some(0);
                }
                if t.winner != 0 {
                    continue;
                }
                pending = self.policy(x, t, order, left, a, end, pending);
                if pending == 0 {
                    return Some(0);
                }
                break;
            }
        }
        let map = self.map.as_ref().unwrap();
        if left == 4 {
            while z.action {
                let Some(m) = map
                    .moves(&z.b, z.side)
                    .into_iter()
                    .find(|&m| z.b.p(m / N) > 0 && z.b.a[m % N] == 0 && map.land & bit(m % N) != 0)
                else {
                    break;
                };
                z.b = map.step(&z.b, m);
            }
        }
        let rest = self.policy(x, z, order, left, a, end, pending);
        if pending != low(len) && rest != pending {
            self.mixed += 1;
        }
        (rest != low(len)).then_some(rest)
    }
    fn policy(
        &mut self,
        x: &State,
        z: State,
        order: &[usize],
        left: usize,
        a: f64,
        end: f64,
        initial: u128,
    ) -> u128 {
        let map = self.map.as_ref().unwrap();
        let cash = x.funds[x.actor()];
        let len = count(order.len(), cash);
        // If ending immediately already exceeds the threshold even
        // after a full defense, these quiet policies certify no rows.
        let mut balance = 0i64;
        let mut sum = 0i64;
        for &v in &z.b.a {
            balance += (v * x.side) as i64;
            sum += v.abs() as i64;
        }
        let income = bits(z.b.power).filter(|&i| z.b.a[i] * x.side > 0).count();
        let p = (z.funds[x.actor()] + income) as i64;
        let q = (z.funds[z.actor()]
            + if left == 4 {
                z.b.power.count_ones() as usize - income
            } else {
                0
            }) as i64;
        if (balance + p - q) as f64 / (sum + p + q) as f64 > a {
            return initial;
        }
        let mut rows = Rows {
            need: vec![[0; 13]; N],
        };
        for row in &mut rows.need {
            row[0] = low(len);
        }
        rows.mark(order, cash, 0);
        let foes = (0..N)
            .filter(|&i| z.b.a[i] * z.side > 0)
            .fold(0, |m, i| m | bit(i));
        let own = z.b.power & foes;
        let mut us = (z.funds[x.actor()] + (z.b.power & !foes).count_ones() as usize) as i64;
        let mut them = z.funds[z.actor()] as i64;
        let mut stacks = Vec::new();
        let mut sources = 0;
        for i in 0..N {
            let v = z.b.a[i] * x.side;
            if v > 0 {
                us += v as i64;
                if v > z.b.p(i) || rows.need[i][1] != 0 {
                    stacks.push(Stack {
                        origin: i,
                        at: i,
                        base: v - z.b.p(i),
                    });
                    sources |= bit(i);
                }
            } else {
                them -= v as i64;
            }
        }
        let mut lanes = initial;
        let mut passes = 0;
        let mut policies = vec![self.reach.defend(map, &z, own)];
        for i in bits(own & map.hubs) {
            let mut y = z;
            y.b.a[i] += z.side * z.funds[z.actor()] as i32;
            y.funds[z.actor()] = 0;
            y.handoff(map);
            if !policies.contains(&y) {
                policies.push(y);
            }
        }
        for mut y in policies {
            // Inflate only to establish barriers common to all rows.
            // Opposing choices are fixed before testing any A action.
            if y.funds[z.actor()] != 0 {
                continue;
            }
            for &i in order {
                y.b.a[i] += x.side * cash as i32;
            }
            let mut stop = 0;
            for j in bits(own & map.hubs) {
                let force = map.adj[j]
                    .iter()
                    .filter(|&&k| sources & bit(k) != 0)
                    .map(|&k| y.b.a[k].abs() - y.b.p(k))
                    .sum::<i32>();
                if force < y.b.a[j].abs() {
                    for &k in &map.adj[j] {
                        stop |= bit(k);
                    }
                }
            }
            let wall = self.reach.permanent(map, &y.b, x.side);
            let cost = Self::routes(&mut self.routes, map, stop | wall);
            let mut game = Fight {
                map,
                cost,
                rows: Some(&rows),
                side: x.side,
                threshold: a,
                second: left == 4,
                end,
                work: 512,
                stop,
            };
            let r = game.threats(&y.b, foes, &mut stacks, us, them, lanes);
            self.strikes += 512 - game.work;
            if let Some(bad) = r {
                if bad != lanes {
                    passes += 1;
                    self.covered += (lanes ^ bad).count_ones() as usize;
                    lanes = bad;
                    if lanes == 0 {
                        break;
                    }
                }
            }
        }
        if passes > 1 {
            self.mixed += 1;
        }
        lanes
    }
}
