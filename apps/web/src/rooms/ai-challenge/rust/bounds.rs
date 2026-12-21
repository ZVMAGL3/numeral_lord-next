//! Limits for the final turn. No values here are used as exact TT entries.
use super::*;

#[derive(Default)]
pub(super) struct Reach {
    cost: Vec<[u8; N]>,
    barriers: HashMap<u128, Vec<[u8; N]>>,
    adj: Vec<u128>,
}

impl Reach {
    pub(super) fn new(map: &Map) -> Self {
        let cost = Self::distances(map, 0);
        let adj = map
            .adj
            .iter()
            .map(|a| a.iter().fold(0, |m, &i| m | bit(i)))
            .collect();
        Self {
            cost,
            adj,
            barriers: HashMap::new(),
        }
    }
    // Each moving stack stays inside its origin and all cells that
    // its mobile force can reach. Union overlaps, possible supply links
    // and all adjacency tests for anchors, including newly owned ones.
    pub(super) fn regions(
        &mut self,
        map: &Map,
        b: &Board,
        sources: u128,
        occupied: u128,
        own: u128,
    ) -> (Vec<u128>, u128) {
        let costs = self.costs(map, b, own, sources);
        let mut all = occupied;
        let mut links = [0u128; N];
        for i in bits(sources) {
            let f = b.a[i].abs() - b.p(i);
            for (j, &d) in costs[i].iter().enumerate() {
                if d != 255 && (d as i32) < f {
                    all |= bit(j);
                    links[i] |= bit(j);
                    links[j] |= bit(i);
                }
            }
        }
        let mut result = Vec::new();
        let mut targets = 0;
        for i in bits(sources) {
            targets |= links[i] & own;
        }
        let mut left = all;
        while left != 0 {
            let mut front = bit(left.trailing_zeros() as usize);
            let mut cells = front;
            while front != 0 {
                let i = front.trailing_zeros() as usize;
                front &= !bit(i);
                let contact = if map.hubs & bit(i) != 0 {
                    all
                } else if map.land & bit(i) != 0 {
                    map.land | map.hubs
                } else {
                    map.hubs
                };
                let more = (links[i] | (self.adj[i] & contact)) & all & !cells;
                front |= more;
                cells |= more;
            }

            result.push(cells);
            left &= !cells;
        }
        (result, targets)
    }
    // Branch first on coordinates near the enemy. Leave remote
    // ones symbolic as long as possible. Only changes enumeration.
    pub(super) fn split_order(&self, x: &State, owned: u128) -> Path {
        let mut order: Path = bits(owned).collect();
        if order.len() >= 9 {
            let foes = (0..N)
                .filter(|&i| x.b.a[i] * x.side < 0)
                .fold(0, |m, i| m | bit(i));
            order.sort_by_cached_key(|&i| bits(foes).map(|j| self.cost[i][j]).min().unwrap_or(255));
        } else {
            order.reverse();
        }
        order
    }
    pub(super) fn distances(map: &Map, stop: u128) -> Vec<[u8; N]> {
        let mut cost = vec![[255; N]; N];
        // Mobile force is |stack|-power. Disconnecting a stack cannot
        // increase it. A continuing capture must be powered, and entering
        // empty land from a powered source preserves power. Thus a step
        // costs at least one mobile point except when entering water.
        // Leaving water ends the move chain. Never charge for the final
        // edge of an attack. Ignore guards, occupancy and forced stops.
        for i in 0..N {
            let mut dist = [255u8; N];
            dist[i] = 0;
            let mut front = bit(i);
            while front != 0 {
                let k = front.trailing_zeros() as usize;
                front &= !bit(k);
                for &j in &map.adj[k] {
                    cost[i][j] = cost[i][j].min(dist[k]);
                    if stop & bit(j) != 0 || (map.sea & bit(k) != 0 && map.sea & bit(j) == 0) {
                        continue;
                    }
                    let d = dist[k] + (map.sea & bit(k) != 0 || map.land & bit(j) != 0) as u8;
                    if d < dist[j] {
                        dist[j] = d;
                        front |= bit(j);
                    }
                }
            }
        }
        cost
    }

    // Construct a legal reply independent of this turn's purchases.
    // A stack that attacks from water (or any unpowered source) can
    // trade all its points even if the defender reinforces. A powered
    // stack can enter empty water without losing mobile force. Use
    // distinct targets. Each intermediate empties before reuse. A
    // disconnect can reduce a later guard by one. Allow an equal
    // powered guard only on the last hit or for a one-point hit
    // (if that guard vanished, skip it and count the loss already paid).
    pub(super) fn trades(&self, map: &Map, x: &State) -> i64 {
        let b = &x.b;
        let mut used = 0;
        let mut gain = 0;
        let mut last = 0;
        let mut last_route = 0;
        for i in 0..N {
            let f = -b.a[i] * x.side - b.p(i);
            if f <= 0 {
                continue;
            }
            let mut via = if b.p(i) == 0 {
                bit(i)
            } else {
                self.adj[i] & map.sea
            };
            'route: while via != 0 {
                let j = via.trailing_zeros() as usize;
                via &= !bit(j);
                if j != i && (b.a[j] != 0 || map.enemy_base(b, j, -x.side)) {
                    continue;
                }
                for k in bits(self.adj[j] & !used) {
                    let guard = b.a[k] * x.side;
                    if guard <= 0 {
                        continue;
                    }
                    if guard < f || (guard == f && f > 1 && b.p(k) != 0) {
                        if f.min(guard) > last {
                            last = f.min(guard);
                            last_route = bit(k) | bit(i);
                        }
                        continue;
                    }
                    if last_route & (bit(k) | bit(i)) != 0 {
                        last = 0;
                        last_route = 0;
                    }
                    gain += f;
                    used |= bit(k);
                    break 'route;
                }
            }
        }
        (gain + last) as i64
    }
    // Order only. Prefer immediate hits and approaches with a
    // legal follow-up. Keep every quiet and losing continuation.
    pub(super) fn order(&self, map: &Map, x: &State, moves: &mut Path) {
        let enemies = (0..N)
            .filter(|&i| x.b.a[i] * x.side < 0)
            .fold(0, |m, i| m | bit(i));
        let mut rank = [0u8; N];
        for &code in moves.iter() {
            let j = code % N;
            if enemies & bit(j) != 0 {
                rank[j] = 4;
            } else if self.adj[j] & enemies != 0 && !map.enemy_base(&x.b, j, x.side) {
                rank[j] = 3;
            } else if map.sea & bit(j) != 0 {
                rank[j] = 2;
            }
        }
        moves.sort_unstable_by_key(|&m| std::cmp::Reverse(rank[m % N]));
    }
    // A powered guard cannot leave its cell except through a failed
    // attack or a cut. Enemies cannot approach during our action phase.
    // Grow an invariant powered component from these safe anchors.
    pub(super) fn permanent(&self, map: &Map, b: &Board, side: i32) -> u128 {
        let mut fixed = 0;
        for i in bits(b.power) {
            if b.a[i] * side > 0 && !map.adj[i].iter().any(|&j| b.a[j] * side < 0) {
                fixed |= bit(i);
            }
        }
        let mut wall = fixed & map.hubs;
        let mut front = wall;
        while front != 0 {
            let i = front.trailing_zeros() as usize;
            front &= front - 1;
            let more = self.adj[i] & fixed & !wall;
            front |= more;
            wall |= more;
        }
        wall
    }

    // An idle source must retain its guard for the entire turn.
    // Ignore occupancy except the invariant guards. Each possible new
    // land cell must be unable to supply anything outside their direct
    // coverage. Water cannot relay supply. Erasing this stack's whole
    // route then only frees cells and retains (at least) its material.
    pub(super) fn rear(&self, map: &Map, x: &State, foes: u128, sources: u128) -> u128 {
        let b = &x.b;
        let wall = self.permanent(map, b, x.side);
        if wall & sources == 0 {
            return 0;
        }
        let neighbors = |set| bits(set).fold(0, |m, i| m | self.adj[i]);
        let covered = wall | neighbors(wall);
        let sensitive = foes | (map.land & neighbors(map.land & !covered));
        let mut idle = 0;
        'source: for i in bits(wall & sources) {
            let force = b.a[i].abs() - 1;
            let mut seen = wall;
            let mut front = bit(i);
            for n in 0..force {
                let next = neighbors(front) & !seen;
                if next & sensitive != 0 {
                    continue 'source;
                }
                let water = next & map.sea;
                // Entry from land into water costs no mobile point.
                // Subsequent water movement costs at least one, and
                // landing always ends this chain.
                if water != 0 {
                    let mut sea = water;
                    let mut wet = water;
                    for _ in n..force {
                        let coast = neighbors(sea) & !wet & !wall;
                        if coast & sensitive != 0 {
                            continue 'source;
                        }
                        sea = coast & map.sea;
                        if sea == 0 {
                            break;
                        }
                        wet |= sea;
                    }
                }
                front = next & map.land;
                if front == 0 {
                    break;
                }
                seen |= front;
            }
            idle |= bit(i);
        }
        idle
    }

    pub(super) fn costs(&mut self, map: &Map, b: &Board, foes: u128, sources: u128) -> &[[u8; N]] {
        // Every arrival beside a surviving enemy anchor ends that
        // stack's turn. Only stacks already adjacent can attack it.
        // Even if all of them hit, some anchors are guaranteed to stay.
        let mut stop = 0;
        for j in bits(foes & map.hubs) {
            let force = bits(sources & self.adj[j])
                .map(|i| (b.a[i].abs() - b.p(i)) as i64)
                .sum::<i64>();
            if force < b.a[j].abs() as i64 {
                stop |= self.adj[j];
            }
        }
        if stop == 0 || (self.barriers.len() >= 32 && !self.barriers.contains_key(&stop)) {
            &self.cost
        } else {
            self.barriers
                .entry(stop)
                .or_insert_with(|| Self::distances(map, stop))
        }
    }

    // A single legal defense and an upper bound on its strongest
    // reply suffice for a cutoff. A failed probe has no effect.
    pub(super) fn defend(&mut self, map: &Map, x: &State, own: u128) -> State {
        let mut y = *x;
        let side = x.actor();
        for j in bits(map.hubs & own) {
            let force = bits(self.adj[j])
                .map(|i| (-x.side * x.b.a[i] - x.b.p(i)).max(0))
                .sum::<i32>();
            let n = y.funds[side].min((force + 1 - y.b.a[j].abs()).max(0) as usize);
            y.b.a[j] += x.side * n as i32;
            y.funds[side] -= n;
        }
        if let Some(j) = bits(map.hubs & own).next() {
            y.b.a[j] += x.side * y.funds[side] as i32;
            y.funds[side] = 0;
        }
        y.handoff(map);
        y
    }
    // Once an initially powered guard exceeds all possible incoming
    // damage plus any one-time disconnection loss, all further points
    // on it are indistinguishable through the final reply. The guard
    // never disappears, every hit fails, and the only observable effect
    // is on total material. The argument also covers saved points:
    // putting them into any saturated guard weakly dominates saving.
    pub(super) fn purchases(
        &mut self,
        map: &Map,
        x: &State,
        own: u128,
    ) -> (u128, [usize; N], Option<usize>) {
        let b = &x.b;
        let sources = (0..N)
            .filter(|&i| -x.side * b.a[i] > b.p(i))
            .fold(0, |m, i| m | bit(i));
        let adj = &map.adj;
        let costs = self.costs(map, b, own, sources);
        let mut slots = 0;
        let mut caps = [0; N];
        let mut reserve = None;
        let mut safe_hubs = 0;
        for j in bits(map.hubs & own) {
            let force = adj[j]
                .iter()
                .filter(|&&i| sources & bit(i) != 0)
                .map(|&i| b.a[i].abs() - b.p(i))
                .sum::<i32>();
            if force < b.a[j].abs() {
                safe_hubs |= bit(j);
            }
        }
        for j in bits(own) {
            let incoming = bits(sources)
                .map(|i| {
                    let d = costs[i][j];
                    if d == 255 {
                        0
                    } else {
                        (b.a[i].abs() - b.p(i) - d as i32).max(0)
                    }
                })
                .sum::<i32>();
            let can_cut =
                map.hubs & bit(j) == 0 && !adj[j].iter().any(|&i| safe_hubs & bit(i) != 0);
            let cap = incoming + 1 + can_cut as i32 - b.a[j].abs();
            if cap <= 0 {
                reserve = Some(j);
            } else {
                slots |= bit(j);
                caps[j] = cap as usize;
            }
        }
        (slots, caps, reserve)
    }
    // Score in the current actor's orientation. Every actual attack
    // consumes at least the damage it inflicts from its originating
    // stack's mobile budget, except an exhausted counter on capture.
    // Such a capture can keep moving, so do NOT cap total damage by
    // starting force. A stack can attack a given defender only once.
    pub(super) fn ceiling(&mut self, map: &Map, x: &State, estimate: bool, second: bool) -> f64 {
        self.upper::<false>(map, x, estimate, second, 0, 0)
    }
    // Any unplaced point is either saved until the last turn or
    // becomes mobile at exactly one source. Count the money once
    // in total material, relax the source capacities independently.
    pub(super) fn envelope(
        &mut self,
        map: &Map,
        x: &State,
        slots: u128,
        extra: i32,
        second: bool,
    ) -> f64 {
        self.upper::<true>(map, x, true, second, slots, extra)
    }
    fn upper<const SYMBOLIC: bool>(
        &mut self,
        map: &Map,
        x: &State,
        estimate: bool,
        second: bool,
        slots: u128,
        extra: i32,
    ) -> f64 {
        let b = &x.b;
        let mut foes = 0;
        let mut sources = 0;
        let (mut us, mut them) = (x.funds[x.actor()] as i64, 0i64);
        for (i, &v) in b.a.iter().enumerate() {
            let a = v * x.side;
            if a < 0 {
                foes |= bit(i);
                them -= a as i64;
            } else if a > 0 {
                us += a as i64;
                if b.live(i, x.side) {
                    sources |= bit(i);
                }
            }
        }
        let mut relaxed;
        let b = if SYMBOLIC {
            relaxed = *b;
            for i in bits(slots) {
                relaxed.a[i] += x.side * extra;
                sources |= bit(i);
            }
            &relaxed
        } else {
            b
        };
        let costs = self.costs(map, b, foes, sources);
        let mut paid = [0; N];
        let mut dead = 0;
        let mut damage = 0;
        let mut free = 0;
        for j in bits(foes) {
            let mut incoming = 0i64;
            let mut count = 0;
            let mut marginal = 0;
            for i in bits(sources) {
                let cost = costs[i][j];
                if cost == 255 {
                    continue;
                }
                let f = b.a[i].abs() - b.p(i) - cost as i32;
                if f > 0 {
                    // Countering damage spends mobile force. Even if
                    // other hits are free, the total paid by one source
                    // cannot exceed its budget at its first reachable hit.
                    paid[i] = paid[i].max(f);
                    let bonus = if SYMBOLIC && slots & bit(i) != 0 {
                        f.min(extra)
                    } else {
                        0
                    };
                    marginal = marginal.max(bonus);
                    incoming += (f - bonus) as i64;
                    count += 1;
                }
            }
            incoming += marginal as i64;
            let guard = b.a[j].abs() as i64;
            let loss = incoming.min(guard);
            damage += loss;
            if loss == guard {
                dead |= bit(j);
            }
            // The first countering hits cost at least equal material.
            // A later free hit requires every prior hit to have left
            // a survivor and therefore to have cost at least one.
            let counters = if b.spent & bit(j) != 0 {
                0
            } else {
                (if map.hubs & bit(j) != 0 { 6 } else { 1 } - b.counter[j] as i64).max(0)
            };
            if count > counters {
                free += (loss - counters).max(0);
            }
        }
        if foes & map.hubs & !dead == 0 {
            return 1.;
        }
        if !estimate {
            return 0.;
        }
        // Only defenders still linked to an indestructible anchor by
        // indestructible guards are guaranteed to retain power.
        let powered = foes & b.power;
        let mut retained = powered;
        if dead & powered != 0 {
            let mut held = powered & !dead & map.hubs;
            let mut front = held;
            while front != 0 {
                let i = front.trailing_zeros() as usize;
                front &= !bit(i);
                let added = self.adj[i] & powered & !dead & !held;
                held |= added;
                front |= added;
            }
            retained = held;
            let disconnected = bits(powered & !held & !map.hubs)
                .filter(|&i| self.adj[i] & held == 0)
                .count() as i64;
            // Even directly killed cells might first disconnect, letting
            // their remaining guards be removed without another counter.
            free += disconnected;
            damage += disconnected;
        }
        if second {
            // The next actor can stop immediately and buy. Every
            // surviving powered cell yields one additional troop.
            if retained != 0 {
                them += retained.count_ones() as i64 + x.funds[1 - x.actor()] as i64;
            }
        }
        // At least max(0,d-free) friendly casualties for d enemy losses.
        // The ratio is monotone on either side of the breakpoint.
        let ratio = |d: i64| {
            let a = us - (d - free).max(0);
            let b = them - d;
            (a - b) as f64 / (a + b) as f64
        };
        let paid = bits(sources)
            .map(|i| {
                if SYMBOLIC && slots & bit(i) != 0 {
                    (paid[i] - extra).max(0) as i64
                } else {
                    paid[i] as i64
                }
            })
            .sum::<i64>()
            + extra as i64;
        let max = damage.min(them - 1).min(free + (us - 1).min(paid));
        ratio(max).max(ratio(max.min(free)))
    }
}
