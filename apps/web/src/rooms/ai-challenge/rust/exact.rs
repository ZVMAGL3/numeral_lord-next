//! Exhaustive standard-rule graph. All IDs are local to one map.
use super::*;
use std::cell::RefCell;

#[derive(Clone, Copy, Eq, PartialEq, Hash)]
struct State {
    b: Board,
    side: i32,
    funds: [usize; 2],
    action: bool,
    winner: i32,
}
impl State {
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
                x.funds[x.actor()] = *remaining;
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
}
impl Graph {
    fn intern(&mut self, x: State) -> usize {
        let hash = digest(&(x.b.a, x.side, x.funds[0], x.winner))
            ^ ((x.funds[1] as u64) << 32)
            ^ x.b.spent as u64;
        let head = self.index.entry(hash).or_default();
        let mut slot = *head;
        while slot != 0 {
            if self.states[slot - 1].unpack(&self.pool) == x {
                return slot - 1;
            }
            slot = self.links[slot - 1]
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
        let board = self.states[id].unpack(&self.pool).b;
        let (mut diff, mut total) = (0i64, 0i64);
        for a in board.a {
            diff += a as i64;
            total += (a as i64).abs();
        }
        let bound = 1.0 - f64::EPSILON;
        let v = (diff as f64 / total.max(1) as f64).clamp(-bound, bound);
        if self.atomic {
            self.material[id] = v;
        }
        v
    }
    fn solve(
        &mut self,
        id: usize,
        left: usize,
        end: f64,
        limit: usize,
        estimate: bool,
    ) -> Option<f64> {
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
        // At the last handoff material is monotone in one's own purchases.
        // This shortcut affects only the timed comparison, never statistics.
        if !self.atomic && estimate && left == 1 && !x.action {
            if self.states.len() >= limit || time() >= end {
                return None;
            }
            let b = x.unpack(&self.pool).b;
            let extra = if bits(b.power).any(|i| b.a[i] * x.side > 0) {
                x.funds[(x.side < 0) as usize] as i64
            } else {
                0
            };
            let diff = b.a.iter().map(|&v| v as i64).sum::<i64>() + extra * x.side as i64;
            let total = b.a.iter().map(|&v| (v as i64).abs()).sum::<i64>() + extra;
            p.best = diff as f64 / total.max(1) as f64;
            p.done = true;
            self.values.insert(key, p);
            self.solved += 1;
            return Some(p.best);
        }
        loop {
            if self.states.len() >= limit || time() >= end {
                return None;
            }
            let child = if self.atomic {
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
            } else if let Some(next) = self.successor(id, &mut p.next) {
                next
            } else {
                break;
            };
            let depth = left - (self.states[child].side != side) as usize;
            let score = self.solve(child, depth, end, limit, estimate)?;
            if side > 0 {
                p.best = p.best.max(score)
            } else {
                p.best = p.best.min(score)
            }

            if !self.atomic && p.best == side as f64 {
                self.cuts += 1;
                break;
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
        g.solve(id, left, time() + ms, limit, false)
            .unwrap_or(f64::NAN)
    })
}
#[no_mangle]
pub extern "C" fn estimate(id: usize, left: usize, ms: f64, limit: usize) -> f64 {
    GRAPH.with_borrow_mut(|g| {
        g.solve(id, left, time() + ms, limit, true)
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
        ]
        .into_iter()
        .enumerate()
        {
            unsafe { *io().add(i) = n as i32 }
        }
    })
}
