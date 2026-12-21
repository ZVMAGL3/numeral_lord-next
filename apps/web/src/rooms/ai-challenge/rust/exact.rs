//! Exhaustive standard-rule graph. All IDs are local to one map.
use super::*;
use std::cell::RefCell;
#[path = "bounds.rs"]
mod bounds;
#[path = "cover.rs"]
mod cover;
#[path = "family.rs"]
mod family;
#[path = "matrix.rs"]
mod matrix;
#[path = "sectors.rs"]
mod sectors;
#[path = "sweep.rs"]
mod sweep;

#[derive(Clone, Copy, Eq, PartialEq, Hash)]
struct State {
    b: Board,
    side: i32,
    funds: [usize; 2],
    action: bool,
    winner: i32,
}
impl State {
    fn material(&self, extra: usize) -> f64 {
        let mut diff = extra as i64 * self.side as i64;
        let mut total = extra as i64;
        for &a in &self.b.a {
            diff += a as i64;
            total += (a as i64).abs();
        }
        let bound = 1. - f64::EPSILON;
        (diff as f64 / total.max(1) as f64).clamp(-bound, bound)
    }
    fn cannot_attack(&self, map: &Map) -> bool {
        if !bits(self.b.power & map.hubs).any(|i| self.b.a[i] * self.side > 0) {
            return false;
        }
        // Before the FIRST attack every move enters an empty square,
        // costing one to continue. Leaving water for land stops movement. Ignore blockers
        // and enemy-base stops to obtain a superset of possible targets.
        // Power persists along land while the source retains a guard.
        // For an unpowered source ignore possible new supply (a weaker
        // movement restriction). A powered one-point guard cannot move.
        let mut strength = [[0; N]; 2];
        let mut front = [0u128; 2];
        for i in 0..N {
            if self.b.live(i, self.side) {
                let p = self.b.p(i) as usize;
                strength[p][i] = self.b.a[i] * self.side;
                front[p] |= bit(i);
            }
        }
        for p in [1, 0] {
            while front[p] != 0 {
                let i = front[p].trailing_zeros() as usize;
                front[p] &= !bit(i);
                for &j in &map.adj[i] {
                    if self.b.a[j] * self.side < 0 {
                        return false;
                    }
                    if map.sea & bit(i) != 0 && map.sea & bit(j) == 0 {
                        continue;
                    }
                    let q = if map.land & bit(j) != 0 { p } else { 0 };
                    let v = strength[p][i] - 1;
                    if v > q as i32 && v > strength[q][j] {
                        strength[q][j] = v;
                        front[q] |= bit(j);
                    }
                }
            }
        }
        true
    }
    fn actor(&self) -> usize {
        (self.side < 0) as usize
    }
    fn handoff(&mut self, map: &Map) {
        self.side = -self.side;
        self.b.fresh();
        // The command adapter settles the incoming actor immediately.
        self.action = (0..N).any(|i| {
            self.b.live(i, self.side) && map.adj[i].iter().any(|&j| self.b.a[j] * self.side <= 0)
        });
        self.funds[self.actor()] += bits(self.b.power)
            .filter(|&i| self.b.a[i] * self.side > 0)
            .count();
    }
    fn purchase(&mut self, map: &Map, code: i32) {
        let side = self.actor();
        if code >= 0 {
            self.b.a[code as usize / (N + 1)] += self.side;
            self.funds[side] -= 1;
        }
        if code < 0 || self.funds[side] == 0 {
            self.handoff(map)
        }
    }
    fn terminal(&mut self, map: &Map) {
        for loser in [self.side, -self.side] {
            if map.owns(&self.b, loser) {
                continue;
            }
            for i in 0..N {
                if self.b.a[i] * loser > 0 {
                    self.b.a[i] = 0;
                    self.b.power &= !bit(i);
                    self.b.spent &= !bit(i);
                    self.funds[(loser < 0) as usize] = 0;
                }
            }
            self.winner = -loser;
            return;
        }
    }
}
#[derive(Default)]
struct NodeData {
    preferred: Option<usize>,
    actions: Path,
    edges: Vec<usize>, // indexed by the generator cursor
    cursor: Option<Box<Generator>>,
    complete: bool,
}
enum Generator {
    Action(std::vec::IntoIter<usize>),
    // Weak compositions. Unspent funds are the implicit last bin.
    Buy {
        slots: Path,
        counts: Path,
        remaining: usize,
        first: bool,
        reserve: Option<usize>,
    },
}
impl Generator {
    fn new(map: &Map, x: State) -> Self {
        if x.action {
            let mut moves = map.moves(&x.b, x.side);
            moves.insert(0, usize::MAX);
            Self::Action(moves.into_iter())
        } else {
            let slots: Path = bits(x.b.power).filter(|&i| x.b.a[i] * x.side > 0).collect();
            Self::Buy {
                counts: vec![0; slots.len()],
                slots,
                remaining: x.funds[x.actor()],
                first: true,
                reserve: None,
            }
        }
    }
    fn next(&mut self, map: &Map, mut x: State) -> Option<State> {
        match self {
            Self::Action(moves) => {
                let code = moves.next()?;
                if code == usize::MAX {
                    x.action = false
                } else {
                    let attack = x.b.a[code % N] != 0;
                    x.b = map.step(&x.b, code);
                    if attack {
                        x.terminal(map)
                    }
                    if x.winner == 0
                        && !(0..N).any(|i| {
                            x.b.live(i, x.side)
                                && map.adj[i].iter().any(|&j| x.b.a[j] * x.side <= 0)
                        })
                    {
                        x.action = false
                    }
                }
                if !x.action {
                    x.b.spent = 0
                }
            }
            Self::Buy {
                slots,
                counts,
                remaining,
                first,
                reserve,
            } => {
                if *first {
                    *first = false
                } else {
                    let mut i = 0;
                    while *remaining == 0 {
                        if i == slots.len() {
                            return None;
                        }
                        *remaining += counts[i];
                        counts[i] = 0;
                        i += 1;
                    }
                    if i == slots.len() {
                        return None;
                    }
                    counts[i] += 1;
                    *remaining -= 1;
                }
                for (&i, &v) in slots.iter().zip(counts.iter()) {
                    x.b.a[i] += x.side * v as i32
                }
                if let Some(i) = *reserve {
                    x.b.a[i] += x.side * *remaining as i32;
                    x.funds[x.actor()] = 0;
                } else {
                    x.funds[x.actor()] = *remaining;
                }
                x.handoff(map);
            }
        }
        Some(x)
    }
}
// Sparse, lossless cell records. Empty squares may still carry counters.
struct Packed {
    start: usize,
    side: i32,
    funds: [usize; 2],
    action: bool,
    winner: i32,
}
impl Packed {
    fn new(x: State, pool: &mut Vec<u8>) -> Self {
        let start = pool.len();
        let b = x.b;
        // Index 81 terminates the record. A tagged index carries a counter.
        for i in 0..N {
            let flags = b.p(i) as u64 | (((b.spent >> i) & 1) as u64) << 1;
            if b.a[i] == 0 && flags == 0 && b.counter[i] == 0 {
                continue;
            }
            pool.push(i as u8 | (((b.counter[i] != 0) as u8) << 7));
            if b.counter[i] != 0 {
                pool.push(b.counter[i]);
            }
            let zigzag = ((b.a[i] << 1) ^ (b.a[i] >> 31)) as u32;
            let mut v = (zigzag as u64) << 2 | flags;
            while v >= 128 {
                pool.push(v as u8 | 128);
                v >>= 7;
            }
            pool.push(v as u8);
        }
        pool.push(N as u8);
        Self {
            start,
            side: x.side,
            funds: x.funds,
            action: x.action,
            winner: x.winner,
        }
    }
    fn unpack(&self, pool: &[u8]) -> State {
        let mut b = Board {
            a: [0; N],
            power: 0,
            spent: 0,
            counter: [0; N],
        };
        let mut bytes = pool[self.start..].iter().copied();
        loop {
            let tag = bytes.next().unwrap();
            if tag == N as u8 {
                break;
            }
            let i = (tag & 127) as usize;
            if tag & 128 != 0 {
                b.counter[i] = bytes.next().unwrap();
            }
            let mut v = 0u64;
            for shift in (0..35).step_by(7) {
                let part = bytes.next().unwrap();
                v |= ((part & 127) as u64) << shift;
                if part < 128 {
                    break;
                }
            }
            if v & 1 != 0 {
                b.power |= bit(i);
            }
            if v & 2 != 0 {
                b.spent |= bit(i);
            }
            b.a[i] = (v >> 3) as i32 ^ -((v >> 2 & 1) as i32);
        }
        State {
            b,
            side: self.side,
            funds: self.funds,
            action: self.action,
            winner: self.winner,
        }
    }
}

#[derive(Default, Clone, Copy)]
struct Cursor {
    outer: usize,
    inner: usize,
}
impl Cursor {
    fn advance(&mut self) {
        self.outer += 1;
        self.inner = 0;
    }
}

// The cursor belongs to (state, remaining handoffs), never to a root move.
// Zero means unresolved at the horizon, not a draw or a material estimate.
#[derive(Clone, Copy)]
struct Progress {
    next: Cursor,
    best: f64,
    done: bool,
}
#[derive(Default)]
struct Graph {
    map: Option<Map>,
    reach: bounds::Reach,
    index: Index,
    states: Vec<Packed>,
    pool: Vec<u8>,
    links: Path,
    data: Vec<NodeData>,
    // Training needs intermediate states for every playable command. Each
    // adjacency list is written once, in a single packed arena. A zero end
    // denotes an unopened node. The timed solver retains its lazy macros.
    atomic: bool,
    ranges: Vec<std::ops::Range<usize>>,
    commands: Path,
    material: Vec<f64>,
    values: HashMap<(usize, usize, bool), Progress>,
    generated: usize,
    solved: usize,
    hits: usize,
    cuts: usize,
    diamonds: usize,
    table: HashMap<(usize, usize, bool), (f64, f64)>,
    bound_hits: usize,
    ordered: usize,
    grouped: usize,
    symbolic: usize,
    families: usize,
    deferred: usize,
    four: usize,
    narrowed: usize,
    matrices: usize,
    shared_steps: usize,
    adaptive: usize,
    covered: usize,
    mixed: usize,
    strikes: usize,
    routes: HashMap<u128, Vec<[u8; N]>>,
    reused: usize,
    sectors: usize,
    tables: sectors::Tables,
    local_hits: usize,
    frozen: usize,
    last_defense: Option<State>,
    streamed: usize,
    frontier: Vec<Option<Box<(State, bool, usize, f64, f64)>>>,
    replies: Vec<Option<Box<(State, bool, f64, f64, u128)>>>,
}
impl Graph {
    fn hash(x: &State) -> u64 {
        digest(&(x.b.a, x.side, x.funds[0], x.winner))
            ^ ((x.funds[1] as u64) << 32)
            ^ (x.b.spent as u64 ^ (x.b.spent >> 64) as u64).wrapping_mul(0x9e3779b97f4a7c15)
    }
    fn find(&self, x: &State, hash: u64) -> Option<usize> {
        let mut slot = *self.index.get(&hash)?;
        while slot != 0 {
            if self.states[slot - 1].unpack(&self.pool) == *x {
                return Some(slot - 1);
            }
            slot = self.links[slot - 1];
        }
        None
    }
    fn intern(&mut self, x: State) -> usize {
        let hash = Self::hash(&x);
        let head = self.index.entry(hash).or_default();
        let mut slot = *head;
        while slot != 0 {
            if self.states[slot - 1].unpack(&self.pool) == x {
                return slot - 1;
            }
            slot = self.links[slot - 1];
        }
        let id = self.states.len();
        self.states.push(Packed::new(x, &mut self.pool));
        self.links.push(*head);
        *head = id + 1;
        if self.atomic {
            self.ranges.push(0..0);
            self.material.push(f64::NAN);
        } else {
            self.data.push(NodeData::default());
        }
        id
    }

    // A powered source survives. A move into an empty land square
    // powers just that square if no unpowered ally touches it. Two such
    // moves with disjoint endpoints preserve each other's legality, enemy
    // adjacency and counters. Auto-stop is impossible before the second.
    fn quiet(map: &Map, x: &State, code: usize) -> bool {
        if code >= N * N {
            return false;
        }
        let (i, j) = (code / N, code % N);
        x.b.live(i, x.side)
            && x.b.p(i) > 0
            && x.b.a[j] == 0
            && map.land & bit(j) != 0
            && map.adj[j].contains(&i)
            && !map.adj[j]
                .iter()
                .any(|&k| x.b.a[k] * x.side > 0 && x.b.p(k) == 0)
    }
    fn child(&mut self, id: usize, i: usize) -> Option<usize> {
        self.generate(id, i, None)
    }
    fn generate(&mut self, id: usize, i: usize, alias: Option<usize>) -> Option<usize> {
        let node = &mut self.data[id];
        if i < node.edges.len() {
            return Some(node.edges[i]);
        }
        if node.complete || i != node.edges.len() || self.states[id].winner != 0 {
            return None;
        }
        let x = self.states[id].unpack(&self.pool);
        let map = self.map.as_ref().unwrap();
        let cursor = node
            .cursor
            .get_or_insert_with(|| Box::new(Generator::new(map, x)))
            .as_mut();
        let code = match cursor {
            Generator::Action(it) => it.as_slice().first().copied().unwrap_or(usize::MAX),
            _ => usize::MAX,
        };
        let next = if let Some(alias) = alias {
            if let Some(Generator::Action(it)) = self.data[id].cursor.as_deref_mut() {
                it.next();
            }
            alias
        } else {
            let node = &mut self.data[id];
            let Some(y) = node.cursor.as_mut().unwrap().next(map, x) else {
                node.complete = true;
                node.cursor = None;
                return None;
            };
            self.intern(y)
        };
        if x.action {
            self.data[id].actions.push(code)
        }
        self.data[id].edges.push(next);
        self.generated += 1;
        Some(next)
    }
    // Collapse two consecutive decisions by the same actor. Keep one-step
    // stops and wins. Only discard BA when AB already occurs in this very
    // enumeration, with the same complete state ID. No path-dependent cache.
    fn successor(&mut self, id: usize, pos: &mut Cursor) -> Option<usize> {
        loop {
            let mid = self.child(id, pos.outer)?;
            if !self.states[id].action || !self.states[mid].action || self.states[mid].winner != 0 {
                pos.advance();
                return Some(mid);
            }
            let a = self.data[id].actions[pos.outer];
            let node = &self.data[mid];
            let code =
                node.actions
                    .get(pos.inner)
                    .copied()
                    .or_else(|| match node.cursor.as_deref() {
                        Some(Generator::Action(it)) => it.as_slice().first().copied(),
                        _ => None,
                    });
            // An uninitialized generator starts with the pass, never a swap.
            let reverse = code.filter(|&b| b != usize::MAX).and_then(|b| {
                let earlier = self.data[id].actions[..pos.outer]
                    .iter()
                    .position(|&c| c == b)?;
                let sibling = &self.data[self.data[id].edges[earlier]];
                let j = sibling.actions.iter().position(|&c| c == a)?;
                Some((b, sibling.edges[j]))
            });
            let alias = reverse.and_then(|(b, end)| {
                if pos.inner < self.data[mid].edges.len() {
                    return None;
                }
                let x = self.states[id].unpack(&self.pool);
                let map = self.map.as_ref().unwrap();
                (a / N != b / N
                    && a % N != b % N
                    && Self::quiet(map, &x, a)
                    && Self::quiet(map, &x, b))
                .then_some(end)
            });
            let Some(end) = self.generate(mid, pos.inner, alias) else {
                pos.advance();
                continue;
            };
            pos.inner += 1;
            if reverse.is_some_and(|(_, other)| other == end) {
                self.diamonds += 1;
                continue;
            }
            return Some(end);
        }
    }
    fn codes(&self, x: State) -> Path {
        let mut codes = vec![usize::MAX];
        if x.action {
            codes.extend(self.map.as_ref().unwrap().moves(&x.b, x.side));
        } else if x.funds[x.actor()] > 0 {
            codes.extend(
                bits(x.b.power)
                    .filter(|&i| x.b.a[i] * x.side > 0)
                    .map(|i| i * (N + 1)),
            );
        }
        codes
    }

    fn expand_commands(&mut self, id: usize) {
        if self.ranges[id].end != 0 || self.states[id].winner != 0 {
            return;
        }
        let x = self.states[id].unpack(&self.pool);
        let start = self.commands.len();
        if x.action {
            let mut moves = Generator::new(self.map.as_ref().unwrap(), x);
            while let Some(y) = moves.next(self.map.as_ref().unwrap(), x) {
                let next = self.intern(y);
                self.commands.push(next);
            }
        } else {
            // Each partial allocation is an interned state. AB and BA
            // therefore share all subsequent purchases and the handoff.
            for code in self.codes(x) {
                let mut y = x;
                y.purchase(self.map.as_ref().unwrap(), code as i32);
                let next = self.intern(y);
                self.commands.push(next);
            }
        }
        self.ranges[id] = start..self.commands.len();
        self.generated += self.commands.len() - start;
    }

    fn horizon(&mut self, id: usize) -> f64 {
        if self.atomic && self.material[id].is_finite() {
            return self.material[id];
        }
        let v = self.states[id].unpack(&self.pool).material(0);
        if self.atomic {
            self.material[id] = v;
        }
        v
    }
    // Non-atomic search only. Cache pressure switches to a streaming
    // traversal, never to a shallower horizon or a restricted move list.
    fn caching(&self) -> bool {
        #[cfg(target_arch = "wasm32")]
        {
            std::arch::wasm32::memory_size(0) < 3072
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            true
        }
    }
    // Only one side moves until the horizon. Stopping and buying is
    // always legal. No quiet continuation can improve on that score
    // without eventually attacking, provided we can already buy.
    fn reply(
        &mut self,
        x: &State,
        end: f64,
        estimate: bool,
        alpha: f64,
        beta: f64,
    ) -> Option<(f64, u128)> {
        let buy = bits(x.b.power).any(|i| x.b.a[i] * x.side > 0);
        let pass = if estimate {
            x.material(if buy { x.funds[x.actor()] } else { 0 })
        } else {
            0.
        };
        let cutoff = |v: f64| if x.side > 0 { v >= beta } else { v <= alpha };
        if !x.action || cutoff(pass) {
            return Some((pass, 0));
        }
        // Bounded, replaceable cache for the large last-turn frontier.
        // Collisions are misses unless every field matches.
        if self.replies.is_empty() {
            self.replies.resize_with(1 << 17, || None);
        }
        let slot = Self::hash(x) as usize % self.replies.len();
        if let Some((state, mode, lo, hi, mask)) = self.replies[slot].as_deref() {
            if state == x && *mode == estimate && (lo == hi || *lo >= beta || *hi <= alpha) {
                self.hits += 1;
                if lo != hi {
                    self.bound_hits += 1;
                }
                return Some((if *hi <= alpha { *hi } else { *lo }, *mask));
            }
        }
        let map = self.map.as_ref().unwrap();
        if x.cannot_attack(map) {
            return Some((pass, 0));
        }
        let ceiling = self.reach.ceiling(map, x, estimate, false) * x.side as f64;
        let low = if x.side > 0 {
            alpha.max(pass)
        } else {
            beta.min(pass)
        };
        if (ceiling - low) * x.side as f64 <= 0. {
            self.cuts += 1;
            return Some((ceiling, if ceiling == pass { 0 } else { u128::MAX }));
        }
        if estimate
            && x.b.spent == 0
            && low != pass
            && x.b.power.count_ones() >= 12
            && self.defended(x, low * x.side as f64, end)
        {
            self.cuts += 1;
            return Some((low, if low == pass { 0 } else { u128::MAX }));
        }
        let map = self.map.as_ref().unwrap();
        let mut moves = map.moves(&x.b, x.side);
        self.reach.order(map, x, &mut moves);
        let mut best = pass;
        let mut touched = 0;
        for m in moves {
            if self.streamed & 127 == 0 && time() >= end {
                return None;
            }
            let map = self.map.as_ref().unwrap();
            let mut y = *x;
            y.b = map.step(&x.b, m);
            if x.b.a[m % N] != 0 {
                y.terminal(map);
            }
            self.streamed += 1;
            let (v, mask) = if y.winner != 0 {
                (y.winner as f64, 0)
            } else {
                self.reply(
                    &y,
                    end,
                    estimate,
                    if x.side > 0 { alpha.max(best) } else { alpha },
                    if x.side < 0 { beta.min(best) } else { beta },
                )?
            };
            if (v - best) * x.side as f64 > 0. {
                best = v;
                touched = mask | bit(m % N);
            }
            if cutoff(best) || best == ceiling {
                self.cuts += 1;
                break;
            }
        }
        // A child may have returned a ceiling below the inherited
        // threshold. In that case the line is not a witness. Store
        // only the correct side of the interval, even on exhaustion.
        let failed_low = if x.side > 0 {
            best <= alpha
        } else {
            best >= beta
        };
        if failed_low {
            touched = u128::MAX;
        }
        let interval = if best >= beta {
            (best, 1.)
        } else if best <= alpha {
            (-1., best)
        } else {
            (best, best)
        };
        let entry = (*x, estimate, interval.0, interval.1, touched);
        if let Some(old) = self.replies[slot].as_mut() {
            **old = entry;
        } else {
            self.replies[slot] = Some(Box::new(entry));
        }
        self.solved += 1;
        Some((best, touched))
    }
    // Fix only those purchase coordinates on which an actual reply
    // depends. A move can observe a defending stack only on arrival.
    // Elsewhere even a supply cut costs exactly one point per powered
    // cell, independent of its strength. A cut cell cannot reconnect
    // during the opponent's turn. All destinations (even empty ones)
    // are recorded. Untouched guards can differ without changing this
    // line, and spending less elsewhere cannot improve the final ratio.
    fn allocate(
        &mut self,
        x: &State,
        slots: u128,
        caps: &[usize; N],
        reserve: Option<usize>,
        end: f64,
        estimate: bool,
        mut alpha: f64,
        mut beta: f64,
        upper: f64,
    ) -> Option<f64> {
        if time() >= end {
            return None;
        }
        let funds = x.funds[x.actor()];
        let mut y = *x;
        let map = self.map.as_ref().unwrap();
        let sink = reserve
            .or_else(|| bits(slots & map.hubs).next())
            .or_else(|| bits(slots).next());
        if let Some(i) = sink {
            y.b.a[i] += x.side * funds as i32;
            y.funds[x.actor()] = 0;
        }
        y.handoff(map);
        let projected = self.project(y, 0, 0).unwrap();
        let (mut best, mask) = self.reply(&projected, end, estimate, alpha, beta)?;
        if x.side > 0 {
            alpha = alpha.max(best);
        } else {
            beta = beta.min(best);
        }
        if alpha >= beta || best == upper {
            self.last_defense = Some(y);
        }
        if funds == 0 || alpha >= beta || best == upper {
            return Some(best);
        }
        let Some(j) = bits(slots & mask).next() else {
            return Some(best);
        };
        // Partition the entire simplex, including savings. Saturation
        // allows the residual to go to this guard without changing
        // any further exchanges. No coordinate is fixed by a guess.
        for n in 0..=funds.min(caps[j]) {
            if n == funds && sink == Some(j) {
                continue;
            }
            let mut z = *x;
            z.b.a[j] += z.side * n as i32;
            z.funds[z.actor()] -= n;
            let next = if n == caps[j] { Some(j) } else { reserve };
            let v = self.allocate(
                &z,
                slots & !bit(j),
                caps,
                next,
                end,
                estimate,
                alpha,
                beta,
                upper,
            )?;
            if (v - best) * x.side as f64 > 0. {
                best = v;
            }
            if x.side > 0 {
                alpha = alpha.max(best);
            } else {
                beta = beta.min(best);
            }
            if alpha >= beta || best == upper {
                break;
            }
        }
        Some(best)
    }
    // Replacing an entry cannot change the result: full state,
    // evaluation mode and remaining depth must all match.
    fn cache_frontier(
        &mut self,
        slot: usize,
        x: &State,
        estimate: bool,
        left: usize,
        v: f64,
        (a, b): (f64, f64),
    ) {
        let entry = (
            *x,
            estimate,
            left,
            if v <= a { -1. } else { v },
            if v >= b { 1. } else { v },
        );
        if let Some(e) = &mut self.frontier[slot] {
            **e = entry;
        } else {
            self.frontier[slot] = Some(Box::new(entry));
        }
    }
    fn search(
        &mut self,
        id: Option<usize>,
        x: &State,
        left: usize,
        end: f64,
        limit: usize,
        estimate: bool,
        mut alpha: f64,
        mut beta: f64,
    ) -> Option<f64> {
        if x.winner != 0 {
            return Some(x.winner as f64);
        }
        if left == 0 {
            return Some(if estimate { x.material(0) } else { 0.0 });
        }
        let key = (id.unwrap_or_default(), left, estimate);
        let local = left >= 2 && id.is_none();
        let mut slot = 0;
        let (lo, hi) = if local {
            if self.frontier.is_empty() {
                self.frontier.resize_with(1 << 16, || None);
            }
            slot = Self::hash(x) as usize % self.frontier.len();
            self.frontier[slot]
                .as_deref()
                .filter(|(y, mode, d, _, _)| y == x && *mode == estimate && *d == left)
                .map(|r| (r.3, r.4))
        } else {
            id.and_then(|_| self.table.get(&key).copied())
        }
        .unwrap_or((-1., 1.));
        if lo == hi || lo >= beta || hi <= alpha {
            self.hits += 1;
            if lo != hi {
                self.bound_hits += 1;
            }
            return Some(if hi <= alpha { hi } else { lo });
        }
        if self.states.len() >= limit || time() >= end {
            return None;
        }
        alpha = alpha.max(lo);
        beta = beta.min(hi);
        let window = (alpha, beta);
        let map = self.map.as_ref().unwrap();
        let own = bits(x.b.power)
            .filter(|&i| x.b.a[i] * x.side > 0)
            .fold(0, |m, i| m | bit(i));
        let funds = if own != 0 { x.funds[x.actor()] } else { 0 };
        if left == 1 {
            return self.reply(x, end, estimate, alpha, beta).map(|r| r.0);
        }
        // At two handoffs the opponent can always pass and buy. Its
        // income is independent of our allocation. Even spending all our
        // funds cannot beat that bound against optimal play.
        let mut pass_bound = x.side as f64;
        if estimate && left == 2 && x.action {
            pass_bound = self.reach.ceiling(map, x, estimate, true) * x.side as f64;
            if (x.side > 0 && pass_bound <= alpha) || (x.side < 0 && pass_bound >= beta) {
                self.cuts += 1;
                return Some(pass_bound);
            }
        }
        if left == 2 && !x.action {
            let income = bits(x.b.power).filter(|&i| x.b.a[i] * x.side < 0).count();
            let other = if income == 0 {
                0
            } else {
                income + x.funds[1 - x.actor()]
            };
            let mut after = *x;
            if let Some(i) = bits(own).next() {
                after.b.a[i] += x.side * funds as i32;
            }
            after.side = -x.side;
            pass_bound = if estimate { after.material(other) } else { 0. };
            if estimate && pass_bound * (x.side as f64) < 0. {
                let trades = self.reach.trades(map, x);
                if trades > 0 {
                    let total = x.b.a.iter().map(|&v| v.abs() as i64).sum::<i64>()
                        + funds as i64
                        + other as i64;
                    let diff = x.b.a.iter().map(|&v| v as i64).sum::<i64>()
                        + (funds as i64 - other as i64) * x.side as i64;
                    pass_bound = diff as f64 / (total - 2 * trades) as f64;
                }
            }
            if (x.side > 0 && pass_bound <= alpha) || (x.side < 0 && pass_bound >= beta) {
                self.cuts += 1;
                return Some(pass_bound);
            }
        }
        if estimate
            && left == 2
            && own & map.hubs != 0
            && (if x.side > 0 { beta < 1. } else { alpha > -1. })
        {
            let y = self.reach.defend(map, x, own);
            let bound = self.reach.ceiling(map, &y, estimate, false) * y.side as f64;
            if (x.side > 0 && bound >= beta) || (x.side < 0 && bound <= alpha) {
                self.cuts += 1;
                self.last_defense = Some(y);
                return Some(bound);
            }
        }
        if estimate
            && (left == 3 || left == 4)
            && !x.action
            && funds >= 2
            && own.count_ones() >= 2
            && funds <= 1000000
        {
            let v = match self.matrix(x, left, end) {
                Some(v) => v,
                None => self.sweep(x, own, left, end, limit, alpha, beta)?,
            };
            let interval = if v <= alpha {
                (lo, v)
            } else if v >= beta {
                (v, hi)
            } else {
                (v, v)
            };
            if id.is_some() && self.caching() {
                self.table.insert(key, interval);
            }
            if local {
                self.cache_frontier(slot, x, estimate, left, v, window);
            }
            return Some(v);
        }
        if left == 2 && !x.action && funds > 0 {
            if estimate {
                if let Some(score) = self.separate(x, own, end) {
                    return Some(score);
                }
            }
            let (slots, caps, reserve) = self.reach.purchases(self.map.as_ref().unwrap(), x, own);
            self.grouped += 1;
            let best = self.allocate(
                x, slots, &caps, reserve, end, estimate, alpha, beta, pass_bound,
            )?;
            if local {
                self.cache_frontier(slot, x, estimate, left, best, window);
            }
            return Some(best);
        }
        let mut best = -2. * x.side as f64;
        let mut chosen = None;
        let mut pos = Cursor::default();
        let mut seen = HashSet::new();
        let mut preferred = id.and_then(|i| self.data[i].preferred);
        let mut generator = if id.is_none() || !self.caching() || (estimate && left == 2) {
            Some(Generator::new(map, *x))
        } else {
            None
        };
        let mut probe = None;
        if estimate && x.action {
            // Try a legal capture first. A one-command continuation
            // has the same max/min operator as the action-pair list.
            let moves = map.moves(&x.b, x.side);
            let selected = if left == 2 {
                moves
                    .iter()
                    .enumerate()
                    .filter(|&(_, m)| {
                        x.b.a[m % N] != 0 && x.b.a[m / N].abs() - x.b.p(m / N) >= x.b.a[m % N].abs()
                    })
                    .max_by_key(|&(_, &m)| x.b.p(m % N))
            } else {
                moves
                    .iter()
                    .enumerate()
                    .filter(|&(_, m)| {
                        x.b.a[m % N] == 0 && x.b.p(m / N) > 0 && map.land & bit(m % N) != 0
                    })
                    .max_by_key(|&(_, &m)| {
                        (
                            !map.adj[m % N].iter().any(|&k| x.b.a[k] * x.side < 0),
                            x.b.a[m / N].abs(),
                        )
                    })
            };
            let mut tactical = None;
            if left == 2 && !selected.is_some_and(|(_, m)| x.b.p(m % N) > 0) {
                'outer: for &m in &moves {
                    let j = m % N;
                    if x.b.a[j] != 0
                        || !map.adj[j]
                            .iter()
                            .any(|&k| x.b.a[k] * x.side < 0 && x.b.p(k) > 0)
                    {
                        continue;
                    }
                    let b = map.step(&x.b, m);
                    if !b.live(j, x.side) {
                        continue;
                    }
                    for &k in &map.adj[j] {
                        if b.a[k] * x.side < 0
                            && b.p(k) > 0
                            && b.a[j].abs() - b.p(j) >= b.a[k].abs()
                        {
                            let mut y = *x;
                            y.b = map.step(&b, j * N + k);
                            y.terminal(map);
                            if y.winner == 0 && map.moves(&y.b, y.side).is_empty() {
                                y.action = false;
                                y.b.spent = 0;
                            }
                            tactical = Some(y);
                            break 'outer;
                        }
                    }
                }
            }
            if let Some(y) = tactical {
                probe = Some(y);
            } else if let Some((n, _)) = selected {
                if let Some(Generator::Action(it)) = &mut generator {
                    it.as_mut_slice().swap(0, n + 1);
                } else {
                    let i = id.unwrap();
                    for j in 0..=n + 1 {
                        self.child(i, j);
                    }
                    preferred = Some(self.data[i].edges[n + 1]);
                }
            }
        }
        // A previous depth can order a legal successor, never supply a value.
        // A reduced generator may omit that allocation. It is still legal.

        loop {
            if self.states.len() >= limit || time() >= end {
                return None;
            }
            let (child, y) = if let Some(y) = probe.take() {
                (None, y)
            } else if let Some(c) = preferred.take() {
                self.ordered += 1;
                (Some(c), self.states[c].unpack(&self.pool))
            } else if let Some(it) = generator.as_mut() {
                let Some(y) = it.next(self.map.as_ref().unwrap(), *x) else {
                    break;
                };
                let c = if left == 2 && estimate {
                    None
                } else if self.caching() {
                    Some(self.intern(y))
                } else {
                    self.streamed += 1;
                    self.find(&y, Self::hash(&y))
                };
                (c, y)
            } else {
                if !self.caching() {
                    // The arena filled inside a descendant. Restart locally
                    // with the original window and no more arena allocations.
                    return self.search(None, x, left, end, limit, estimate, window.0, window.1);
                }
                let next = self.successor(id.unwrap(), &mut pos);
                let Some(c) = next else {
                    break;
                };
                (Some(c), self.states[c].unpack(&self.pool))
            };
            if let Some(c) = child {
                if x.action && !seen.insert(c) {
                    self.diamonds += 1;
                    continue;
                }
                if !x.action
                    && chosen.is_some()
                    && Some(c) == id.and_then(|i| self.data[i].preferred)
                {
                    continue;
                }
            }
            let depth = left - (x.side != y.side) as usize;
            // Test whether the opponent can refute this allocation
            // before asking for its exact value. No representable score
            // lies between a float and its immediate neighbour.
            let (a, b) = if left >= 3 && x.side != y.side {
                if x.side > 0 && alpha > -1. {
                    (alpha, beta.min(alpha.next_up()))
                } else if x.side < 0 && beta < 1. {
                    (alpha.max(beta.next_down()), beta)
                } else {
                    (alpha, beta)
                }
            } else {
                (alpha, beta)
            };
            let mut v = self.search(child, &y, depth, end, limit, estimate, a, b)?;
            if (a, b) != (alpha, beta) && v > alpha && v < beta {
                v = self.search(child, &y, depth, end, limit, estimate, alpha, beta)?;
            }
            if (v - best) * x.side as f64 > 0. {
                best = v;
                chosen = child;
            }
            if x.side > 0 {
                alpha = alpha.max(v);
            } else {
                beta = beta.min(v);
            }
            if alpha >= beta || best == pass_bound {
                self.cuts += 1;
                break;
            }
        }
        if local {
            self.cache_frontier(slot, x, estimate, left, best, window);
        }
        if let Some(i) = id {
            self.data[i].preferred = chosen;
            let interval = if best <= window.0 {
                (lo, best)
            } else if best >= window.1 {
                (best, hi)
            } else {
                (best, best)
            };
            if self.caching() {
                self.table.insert(key, interval);
            }
        }
        self.solved += 1;
        Some(best)
    }
    fn solve(
        &mut self,
        id: usize,
        left: usize,
        end: f64,
        limit: usize,
        estimate: bool,
    ) -> Option<f64> {
        if !self.atomic {
            let x = self.states[id].unpack(&self.pool);
            return self.search(Some(id), &x, left, end, limit, estimate, -1., 1.);
        }
        let x = &self.states[id];
        // Buying cannot end the game. If the horizon is the next handoff,
        // every allocation has the same unresolved proof status.
        if x.winner != 0 {
            return Some(x.winner as f64);
        }
        // Estimates never serve as proofs. Keep +/-1 exclusive to proven outcomes.
        if estimate && left == 0 {
            return Some(self.horizon(id));
        }
        if !estimate && (left == 0 || (left == 1 && !x.action)) {
            return Some(0.0);
        }
        let side = x.side;
        let key = (id, left, estimate);
        let mut p = *self.values.entry(key).or_insert(Progress {
            next: Cursor::default(),
            best: -side as f64,
            done: false,
        });
        if p.done {
            self.hits += 1;
            return Some(p.best);
        }
        loop {
            if self.states.len() >= limit || time() >= end {
                return None;
            }
            let child = {
                let range = &self.ranges[id];
                // Read-only fold: statistics owns generation. Do not mistake
                // an unopened state for a completed loss.
                if range.end == 0 {
                    return None;
                }
                let index = range.start + p.next.outer;
                if index == range.end {
                    break;
                }
                p.next.outer += 1;
                self.commands[index]
            };
            let depth = left - (self.states[child].side != side) as usize;
            let score = self.solve(child, depth, end, limit, estimate)?;
            if side > 0 {
                p.best = p.best.max(score)
            } else {
                p.best = p.best.min(score)
            }

            self.values.insert(key, p);
        }
        p.done = true;
        self.values.insert(key, p);
        self.solved += 1;
        Some(p.best)
    }
    fn first(&mut self, id: usize, code: i32) -> usize {
        let mut x = self.states[id].unpack(&self.pool);
        if x.action {
            let mut moves = self.map.as_ref().unwrap().moves(&x.b, x.side);
            moves.insert(0, usize::MAX);
            let i = moves.iter().position(|&m| m == code as usize).unwrap();
            for j in 0..=i {
                self.child(id, j);
            }
            self.data[id].edges[i]
        } else {
            x.purchase(self.map.as_ref().unwrap(), code);
            self.intern(x)
        }
    }
}
thread_local! {static GRAPH:RefCell<Graph>=Default::default();}

#[no_mangle]
pub extern "C" fn position() -> usize {
    let data = unsafe { std::slice::from_raw_parts(io(), SIZE) }.to_vec();
    let (map, b, pos) = decode(&data);
    let x = State {
        b,
        side: data[1],
        funds: [data[2] as usize, data[3] as usize],
        action: data[0] != 0 || data[5] != 0,
        winner: data[5],
    };
    GRAPH.with_borrow_mut(|g| {
        let atomic = data[7] != 0;
        if g.map.as_ref() != Some(&map) || data[4] != 0 || g.atomic != atomic {
            *g = Graph {
                reach: bounds::Reach::new(&map),
                map: Some(map),
                atomic,
                ..Default::default()
            }
        }
        let id = g.intern(x);
        let codes = if atomic && data[6] > 0 {
            g.expand_commands(id);
            g.codes(x)
        } else {
            Vec::new()
        };
        for i in 0..data[6] as usize {
            let next = if atomic {
                let index = codes
                    .iter()
                    .position(|&c| c as i32 == data[pos + i])
                    .unwrap();
                g.commands[g.ranges[id].start + index]
            } else {
                g.first(id, data[pos + i])
            };
            unsafe { *io().add(i) = next as i32 }
        }
        id
    })
}
// Low two bits encode same side, handoff or terminal, respectively.
#[no_mangle]
pub extern "C" fn commands(id: usize, generate: bool) -> usize {
    GRAPH.with_borrow_mut(|g| {
        if generate {
            g.expand_commands(id);
        }
        let children = &g.commands[g.ranges[id].clone()];
        for (i, &next) in children.iter().enumerate() {
            let x = &g.states[next];
            let tag = if x.winner != 0 {
                2
            } else {
                (x.side != g.states[id].side) as usize
            };
            unsafe {
                *io().add(i) = ((next << 2) | tag) as i32;
            }
        }
        children.len()
    })
}

#[no_mangle]
pub extern "C" fn cached_estimate(id: usize, left: usize) -> f64 {
    GRAPH.with_borrow(|g| {
        if g.states[id].winner != 0 {
            return g.states[id].winner as f64;
        }
        if left == 0 {
            return g.material[id];
        }
        g.values
            .get(&(id, left, true))
            .filter(|p| p.done)
            .map_or(f64::NAN, |p| p.best)
    })
}

#[no_mangle]
pub extern "C" fn evaluate(id: usize, left: usize, ms: f64, limit: usize) -> f64 {
    GRAPH.with_borrow_mut(|g| {
        0.0 + g
            .solve(id, left, time() + ms, limit, false)
            .unwrap_or(f64::NAN)
    })
}
#[no_mangle]
pub extern "C" fn estimate(id: usize, left: usize, ms: f64, limit: usize) -> f64 {
    GRAPH.with_borrow_mut(|g| {
        0.0 + g
            .solve(id, left, time() + ms, limit, true)
            .unwrap_or(f64::NAN)
    })
}
#[no_mangle]
pub extern "C" fn edges(id: usize, outer: usize, inner: usize) -> usize {
    GRAPH.with_borrow_mut(|g| {
        let side = g.states[id].side;
        let mut pos = Cursor { outer, inner };
        let mut len = 0;
        while len < 256 {
            let Some(c) = g.successor(id, &mut pos) else {
                break;
            };
            let x = &g.states[c];
            unsafe {
                *io().add(len * 2) = c as i32;
                *io().add(len * 2 + 1) = if x.winner != 0 {
                    2
                } else {
                    (side != x.side) as i32
                };
            }
            len += 1;
        }
        unsafe {
            *io().add(512) = pos.outer as i32;
            *io().add(513) = pos.inner as i32;
        }
        len
    })
}
#[no_mangle]
pub extern "C" fn metrics() {
    GRAPH.with_borrow(|g| {
        for (i, n) in [
            g.states.len(),
            g.generated,
            g.solved,
            g.hits,
            g.cuts,
            g.diamonds,
            g.pool.len(),
            g.bound_hits,
            g.ordered,
            g.grouped,
            g.streamed,
            g.symbolic,
            g.reused,
            g.sectors,
            g.frozen,
            g.local_hits,
            g.families,
            g.deferred,
            g.four,
            g.narrowed,
            g.matrices,
            g.shared_steps,
            g.adaptive,
            g.covered,
            g.mixed,
            g.strikes,
        ]
        .into_iter()
        .enumerate()
        {
            unsafe { *io().add(i) = n as i32 }
        }
    })
}
