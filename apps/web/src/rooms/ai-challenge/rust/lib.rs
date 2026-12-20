// Standard 9x9 roamer projection. No IDs, UI state or network protocol.
use std::collections::{HashMap, HashSet};
const N: usize = 81;
const DEPTH: usize = 24;

type Cells = [i32; N];
type Path = Vec<usize>;
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Board {
    a: Cells,
    power: u128,
    spent: u128,
    counter: [u8; N],
}
fn bit(i: usize) -> u128 {
    1 << i
}
impl Board {
    fn p(&self, i: usize) -> i32 {
        (self.power & bit(i) != 0) as i32
    }
    fn live(&self, i: usize, s: i32) -> bool {
        self.a[i] * s > self.p(i) && self.spent & bit(i) == 0
    }
    fn fresh(&mut self) {
        self.spent = 0;
        self.counter = [0; N];
    }
    fn ratio(&self) -> f64 {
        let mut d = 0;
        let mut total = 0;
        for v in self.a {
            d += v;
            total += v.abs()
        }
        d as f64 / total.max(1) as f64
    }
}
#[derive(Clone, PartialEq, Eq)]
struct Map {
    adj: [Vec<usize>; N],
    land: u128,
    hubs: u128,
    sea: u128,
}
fn bits(mut set: u128) -> impl Iterator<Item = usize> {
    std::iter::from_fn(move || {
        if set == 0 {
            None
        } else {
            let i = set.trailing_zeros() as usize;
            set &= set - 1;
            Some(i)
        }
    })
}
impl Map {
    fn enemy_base(&self, b: &Board, j: usize, s: i32) -> bool {
        self.adj[j]
            .iter()
            .any(|&k| self.hubs & bit(k) != 0 && b.a[k] * s < 0)
    }
    fn owns(&self, b: &Board, s: i32) -> bool {
        bits(self.hubs).any(|i| b.a[i] * s > 0)
    }
    // Only components adjacent to a removed powered cell can be cut.
    fn disconnected(&self, b: &Board, i: usize, s: i32) -> u128 {
        let mut seen = bit(i);
        let mut lost = 0;
        for &j in &self.adj[i] {
            if (seen & bit(j)) != 0 || b.p(j) == 0 || b.a[j] * s <= 0 {
                continue;
            }
            let mut front = bit(j);
            let mut group = front;
            while front != 0 {
                let k = front.trailing_zeros() as usize;
                front &= front - 1;
                for &l in &self.adj[k] {
                    if (group | seen) & bit(l) == 0 && b.p(l) != 0 && b.a[l] * s > 0 {
                        group |= bit(l);
                        front |= bit(l)
                    }
                }
            }
            seen |= group;
            if group & self.hubs == 0 {
                lost |= group
            }
        }
        lost
    }
    fn step(&self, b: &Board, code: usize) -> Board {
        let (i, j) = (code / N, code % N);
        let mut t = *b;
        let s = b.a[i].signum();
        let v = b.a[i].abs();
        let guard = b.a[j].abs();
        let counter = guard > 0
            && b.spent & bit(j) == 0
            && b.counter[j] < if self.hubs & bit(j) != 0 { 6 } else { 1 };
        if counter {
            t.counter[j] += 1
        }
        let force = v - b.p(i);
        if guard == 0 || force >= guard {
            t.a[i] = s * b.p(i);
            t.a[j] = s * if guard == 0 {
                (v - 1).max(1)
            } else if counter {
                force - guard
            } else {
                force
            };
        } else {
            t.a[j] = -s * (guard - force);
            if counter {
                t.a[i] = 0
            } else {
                t.spent |= bit(i)
            }
        }
        for (k, owner) in [(i, s), (j, -s)] {
            if b.p(k) > 0 && t.a[k] * owner <= 0 {
                let lost = self.disconnected(b, k, owner);
                t.power &= !(lost | bit(k));
                for l in bits(lost) {
                    t.a[l] -= owner;
                    if t.a[l] == 0 {
                        t.spent &= !bit(l)
                    }
                }
            }
        }
        if t.a[j] * s > 0 {
            if self.land & bit(j) != 0
                && (self.hubs & bit(j) != 0
                    || self.adj[j].iter().any(|&k| t.p(k) > 0 && t.a[k] * s > 0))
            {
                let mut front = bit(j);
                t.power |= front;
                while front != 0 {
                    let k = front.trailing_zeros() as usize;
                    front &= front - 1;
                    for &l in &self.adj[k] {
                        if t.p(l) == 0 && self.land & bit(l) != 0 && t.a[l] * s > 0 {
                            front |= bit(l);
                            t.power |= bit(l)
                        }
                    }
                }
            }
            if v <= 1
                || (self.sea & bit(i) != 0 && self.sea & bit(j) == 0)
                || (guard > 0 && t.p(j) == 0)
                || self.enemy_base(&t, j, s)
            {
                t.spent |= bit(j)
            } else {
                t.spent &= !bit(j)
            }
        }
        for k in [i, j] {
            if t.a[k] == 0 {
                t.spent &= !bit(k)
            }
        }
        t
    }
    fn moves(&self, b: &Board, s: i32) -> Path {
        let mut moves = Vec::new();
        self.moves_into(b, s, &mut moves);
        moves
    }
    fn moves_into(&self, b: &Board, s: i32, moves: &mut Path) {
        moves.clear();
        for i in 0..N {
            if b.live(i, s) {
                for &j in &self.adj[i] {
                    if b.a[j] * s <= 0 {
                        moves.push(i * N + j)
                    }
                }
            }
        }
    }
}
// A win requires an executable sequence, never projected damage.
impl Map {
    fn assault(&self, b: &Board, s: i32, target: usize, nodes: &mut usize, limit: usize) -> Path {
        let ring = self.adj[target].iter().fold(0, |m, &j| m | bit(j));
        let mut near = ring;
        for i in bits(ring) {
            for &j in &self.adj[i] {
                near |= bit(j)
            }
        }
        let mut stack = Vec::new();
        let mut result = vec![];
        self.strike(
            b,
            s,
            target,
            ring,
            near,
            false,
            &mut stack,
            &mut result,
            nodes,
            limit,
        );
        result
    }
    fn strike(
        &self,
        b: &Board,
        s: i32,
        target: usize,
        ring: u128,
        near: u128,
        moved: bool,
        stack: &mut Path,
        result: &mut Path,
        nodes: &mut usize,
        limit: usize,
    ) {
        if stack.len() >= 7 || *nodes >= limit {
            return;
        }
        for i in bits(near) {
            if !b.live(i, s) {
                continue;
            }
            for &j in &self.adj[i] {
                if *nodes >= limit {
                    return;
                }
                let walk = b.a[j] == 0;
                if walk {
                    if moved || ring & bit(j) == 0 || stack.len() + 2 > 7 {
                        continue;
                    }
                } else if j != target {
                    continue;
                }
                let code = i * N + j;
                let t = self.step(b, code);
                *nodes += 1;
                stack.push(code);
                if self.owns(&t, s) {
                    if !self.owns(&t, -s) {
                        if result.is_empty() || result.len() > stack.len() {
                            *result = stack.clone()
                        }
                    } else if t.a[target] * s < 0 {
                        self.strike(
                            &t,
                            s,
                            target,
                            ring,
                            near,
                            moved || walk,
                            stack,
                            result,
                            nodes,
                            limit,
                        )
                    }
                }
                stack.pop();
            }
        }
    }
}
#[derive(Clone)]
struct Plan {
    b: Board,
    moves: Path,
    buys: Path,
    winner: i32,
}
impl Plan {
    fn win(b: Board, moves: Path, s: i32) -> Self {
        Self {
            b,
            moves,
            buys: vec![],
            winner: s,
        }
    }
}
#[derive(PartialEq, Eq)]
struct Root {
    action: bool,
    order: Path,
    pass: bool,
}
// The same deterministic traversal is mirrored by point-search.js.
// The seed changes enumeration order only. No action or cell has a value.
fn draw(seed: &mut u32, range: usize) -> usize {
    *seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
    ((*seed as u64 * range as u64) >> 32) as usize
}
impl Map {
    fn plans(
        &self,
        b: Board,
        s: i32,
        f: usize,
        nodes: &mut usize,
        limit: usize,
        cap: usize,
        root: Option<&Root>,
        graph: &mut ActionGraph,
    ) -> Vec<Plan> {
        let action = root.is_none_or(|r| r.action);
        let pass = !action || root.is_none_or(|r| r.pass);
        let start = graph.intern(b);
        // Only a restricted root needs a filtered copy. The small
        // continuation graph can read its cached command list in place.
        if action {
            graph.commands(self, start);
        }
        let restricted = root.map(|r| {
            graph.vertices[start]
                .commands
                .iter()
                .copied()
                .filter(|m| r.order.contains(m))
                .collect::<Path>()
        });
        let first = if !action {
            &[][..]
        } else {
            restricted
                .as_deref()
                .unwrap_or(&graph.vertices[start].commands)
        };
        let first_len = first.len();
        if action {
            let mut bases = bits(self.hubs).filter(|&i| b.a[i] * s < 0);
            if let Some(i) = bases.next() {
                if bases.next().is_none() && self.adj[i].iter().any(|&j| b.live(j, s)) {
                    let path = self.assault(&b, s, i, nodes, *nodes + (limit - *nodes) / 5);
                    if path.first().is_some_and(|m| first.contains(m)) {
                        return vec![Plan::win(
                            path.iter().fold(b, |v, &m| self.step(&v, m)),
                            path,
                            s,
                        )];
                    }
                }
            }
        }
        let count = first_len + pass as usize;
        if count == 0 {
            return vec![];
        }
        let mut frontier =
            (cap > 7 && first_len > 0).then(|| (Frontier::new(start), first.to_vec()));

        let mut out: Vec<Plan> = Vec::with_capacity(cap);
        let mut seed = b.a.iter().fold(1u32, |h, &v| {
            h.wrapping_mul(31).wrapping_add((v * s) as u32)
        });
        let offset = draw(&mut seed, first_len);
        // Stratify the first cycle over legal commands. Subsequent cycles
        // fill gaps and vary the continuation and the allocation.
        let span = first_len.min(cap - pass as usize).max(1);

        for k in 0..cap * 3 {
            if out.len() == cap || *nodes + f >= limit {
                break;
            }
            let mut at = start;
            let mut moves = vec![];
            let rank = k % (span + pass as usize);
            if let Some((queue, commands)) = &mut frontier {
                if k > 0 || !pass {
                    let i =
                        queue.advance(self, graph, commands, offset, nodes, limit - f, &mut seed);
                    if i == 0 && !pass {
                        continue;
                    }
                    at = queue.rows[i].0;
                    moves = queue.witness(i);
                    let t = &graph.vertices[at].board;
                    if !self.owns(t, -s) {
                        return vec![Plan::win(*t, moves, s)];
                    }
                }
            } else if first_len > 0 && rank >= pass as usize {
                let j = rank - pass as usize;
                let slot = j * first_len / span;
                let mut m = restricted
                    .as_deref()
                    .unwrap_or(&graph.vertices[start].commands)[(slot + offset) % first_len];
                let length = match (k - pass as usize) % 3 {
                    0 => N,
                    1 => 1,
                    _ => 2 + draw(&mut seed, first_len),
                };
                loop {
                    at = graph.follow(self, at, m);
                    let t = &graph.vertices[at].board;
                    *nodes += 1;
                    moves.push(m);
                    if !self.owns(t, s) {
                        break;
                    }
                    if !self.owns(t, -s) {
                        return vec![Plan::win(*t, moves, s)];
                    }
                    if moves.len() >= length || *nodes + f >= limit {
                        break;
                    }
                    let row = graph.commands(self, at);
                    if row.is_empty() {
                        break;
                    }
                    m = row[draw(&mut seed, row.len())];
                }
                if !self.owns(&graph.vertices[at].board, s) {
                    continue;
                }
            }
            // The path is a witness only. Identical endpoints use the same
            // legal purchase slots, even if reached by a different ordering.
            let mut t = graph.vertices[at].board;
            let v = &mut graph.vertices[at];
            if !v.stocked {
                v.slots.clear();
                v.slots.extend(bits(t.power).filter(|&i| t.a[i] * s > 0));
                v.stocked = true;
            }
            let slots = &v.slots;
            if f > 0 && slots.is_empty() {
                continue;
            }
            // Draw stars and bars without replacement, no binomial overflow.
            let mut buys = Vec::with_capacity(f);
            let mut index = 0;
            // In wide batches cover the single-stack subspace as well.
            // Its probability under uniform composition sampling is tiny.
            if cap > 7 && f > 0 && k % 2 == 1 {
                let i = slots[(offset + k / 2) % slots.len()];
                t.a[i] += f as i32 * s;
                buys.resize(f, i);
            }
            while buys.len() < f {
                let left = f - buys.len();
                if draw(&mut seed, left + slots.len() - 1 - index) < left {
                    let i = slots[index];
                    buys.push(i);
                    t.a[i] += s;
                } else {
                    index += 1
                }
            }
            *nodes += f;
            if !action
                && root.is_some_and(|r| {
                    !buys
                        .first()
                        .map_or(r.pass, |i| r.order.contains(&(i * (N + 1))))
                })
            {
                continue;
            }
            t.fresh();
            if !out.iter().any(|p| p.b.a == t.a) {
                out.push(Plan {
                    b: t,
                    moves,
                    buys,
                    winner: 0,
                })
            }
            if first_len == 0 && (f == 0 || slots.len() == 1) {
                break;
            }
        }
        out
    }
}
#[link(wasm_import_module = "env")]
extern "C" {
    fn now() -> f64;
}
fn time() -> f64 {
    unsafe { now() }
}
#[derive(Clone)]
struct Edge {
    min_left: usize,
    moves: Path,
    buys: Path,
    winner: i32,
    next: usize,
}
// Enumerate full-spend compositions without purchase permutations. The
// first cycle samples each stack before advancing the lexicographic cursor.
struct Allocation {
    slots: Path,
    digits: Path,
    rank: usize,
}
impl Allocation {
    fn next(&mut self) -> Option<Path> {
        let n = self.slots.len();
        let f = self.digits.len();
        if f == 0 {
            if self.rank != 0 {
                return None;
            }
            self.rank += 1;
            return Some(vec![]);
        }
        if n == 0 {
            return None;
        }
        if self.rank < n {
            let cell = self.slots[self.rank];
            self.rank += 1;
            return Some(vec![cell; f]);
        }
        // Constant vectors were already visited.
        loop {
            let i = self.digits.iter().rposition(|&x| x + 1 < n)?;
            let value = self.digits[i] + 1;
            self.digits[i..].fill(value);
            if self.digits[0] != self.digits[f - 1] {
                return Some(self.digits.iter().map(|&x| self.slots[x]).collect());
            }
        }
    }
}
struct Prefix {
    b: Board,
    path: Path,
    moves: Path,
    cursor: usize,
}
#[derive(Default)]
struct Alternatives {
    queue: std::collections::VecDeque<Prefix>,
    seen: HashSet<Board>,
    stops: HashSet<Cells>,
    purchases: std::collections::VecDeque<(Board, Path, Allocation)>,
    turn: usize,
}
impl Alternatives {
    fn push(&mut self, b: Board, path: Path, s: i32, f: usize, moves: Path, stop: bool) {
        if !self.seen.insert(b) {
            return;
        }
        if stop && self.stops.insert(b.a) {
            let slots = bits(b.power).filter(|&i| b.a[i] * s > 0).collect();
            self.purchases.push_back((
                b,
                path.clone(),
                Allocation {
                    slots,
                    digits: vec![0; f],
                    rank: 0,
                },
            ))
        }
        if !moves.is_empty() {
            self.queue.push_back(Prefix {
                b,
                path,
                moves,
                cursor: 0,
            })
        }
    }
    // Alternate exploration of a new action prefix with another allocation
    // on a previously reached board. Never reopen a duplicate action state.
    fn next(
        &mut self,
        map: &Map,
        s: i32,
        f: usize,
        nodes: &mut usize,
        limit: usize,
        root: bool,
    ) -> Option<Plan> {
        while *nodes < limit {
            self.turn += 1;
            let fresh = self.turn % 2 == 1 || self.purchases.is_empty();
            if fresh && !self.queue.is_empty() && self.seen.len() < 256 {
                let row = self.queue.front_mut().unwrap();
                let m = row.moves[row.cursor];
                row.cursor += 1;
                let mut path = row.path.clone();
                path.push(m);
                *nodes += 1;
                let b = if root {
                    REGISTRY.with_borrow_mut(|g| {
                        let id = g.actions.intern(row.b);
                        let next = g.actions.follow(map, id, m);
                        g.actions.vertices[next].board
                    })
                } else {
                    map.step(&row.b, m)
                };
                if row.cursor == row.moves.len() {
                    self.queue.pop_front();
                }
                if !map.owns(&b, s) {
                    continue;
                }
                if !map.owns(&b, -s) {
                    return Some(Plan::win(b, path, s));
                }
                if self.seen.contains(&b) {
                    continue;
                }
                let moves = map.moves(&b, s);
                let count = self.purchases.len();
                self.push(b, path, s, f, moves, true);
                if count == self.purchases.len() {
                    continue;
                }
                self.purchases.rotate_right(1);
            }
            let Some((mut t, path, mut alloc)) = self.purchases.pop_front() else {
                if self.queue.is_empty() || self.seen.len() >= 256 {
                    return None;
                }
                continue;
            };
            if limit - *nodes < f.max(1) {
                self.purchases.push_front((t, path, alloc));
                return None;
            }
            if let Some(buys) = alloc.next() {
                *nodes += f.max(1);
                self.purchases.push_back((t, path.clone(), alloc));
                for &i in &buys {
                    t.a[i] += s
                }
                t.fresh();
                return Some(Plan {
                    b: t,
                    moves: path,
                    buys,
                    winner: 0,
                });
            }
        }
        None
    }
}
struct Bound {
    left: usize,
    lower: bool,
    value: f64,
}
struct Node {
    points: std::cell::OnceCell<f64>,
    collision: usize,
    winner: i32,
    b: Board,
    s: i32,
    f: usize,
    reply: bool,
    kids: Vec<Edge>,
    preferred: usize,
    exact: Vec<(usize, ResultLine)>,
    bounds: Vec<Bound>,
    alternatives: Option<Box<Alternatives>>,
    widened: usize,
    added: usize,
}
impl Node {
    fn new(b: Board, s: i32, f: usize, reply: bool) -> Self {
        Self {
            b,
            s,
            f,
            reply,
            points: Default::default(),
            collision: 0,
            winner: 0,
            kids: vec![],
            preferred: 0,
            exact: vec![],
            bounds: vec![],
            alternatives: None,
            widened: 0,
            added: 0,
        }
    }
}
#[derive(Clone, Copy)]
struct ResultLine {
    value: f64,
    pv: [usize; DEPTH],
}
type Key = (Cells, i32, usize, i32);
type Memory = HashMap<Key, Vec<Plan>>;
thread_local! {static LAST:std::cell::RefCell<Memory>=Default::default();}
// A loss at depth two only covers the sampled plans. Enumerate alternative
// root actions and full-spend allocations. Accept an escape only after all
// opposing action paths have been exhausted. None denotes incomplete work.
struct Rescue<'a> {
    map: &'a Map,
    root: &'a Root,
    nodes: &'a mut usize,
    limit: usize,
    end: f64,
    tested: HashSet<Cells>,
}
impl Rescue<'_> {
    fn tick(&mut self) -> Option<()> {
        if *self.nodes >= self.limit || (*self.nodes % 128 == 0 && time() >= self.end) {
            return None;
        }
        *self.nodes += 1;
        Some(())
    }
    fn kill(&mut self, b: &Board, visited: &mut HashSet<Board>, depth: usize) -> Option<bool> {
        if depth > 96 || visited.len() >= 8192 {
            return None;
        }
        if !visited.insert(*b) {
            return Some(false);
        }
        let mut moves = self.map.moves(b, -1);
        moves.sort_by_key(|&m| self.map.hubs & bit(m % N) == 0);
        for m in moves {
            self.tick()?;
            let t = self.map.step(b, m);
            if !self.map.owns(&t, -1) {
                continue;
            }
            if !self.map.owns(&t, 1) || self.kill(&t, visited, depth + 1)? {
                return Some(true);
            }
        }
        Some(false)
    }
    fn allocate(&mut self, b: &mut Board, left: usize, buys: &mut Path) -> Option<bool> {
        if left == 0 {
            if self.tested.len() >= 4096 {
                return None;
            }
            if !self.tested.insert(b.a) {
                return Some(false);
            }
            // A single winning witness suffices to reject a defense.
            // Failure to find one under a cap is not a safe handoff.
            return self.kill(b, &mut HashSet::new(), 0).map(|win| !win);
        }
        for i in bits(b.power) {
            if b.a[i] <= 0 || buys.last().is_some_and(|&j| j > i) {
                continue;
            }
            self.tick()?;
            b.a[i] += 1;
            buys.push(i);
            if self.allocate(b, left - 1, buys)? {
                return Some(true);
            }
            buys.pop();
            b.a[i] -= 1;
        }
        Some(false)
    }
    fn find(&mut self, b: Board, f: usize) -> Option<Plan> {
        if f > 32 || !self.root.action {
            return None;
        }
        let mut queue = std::collections::VecDeque::from([(b, vec![])]);
        let mut seen = HashSet::from([b]);
        let mut stops = HashSet::new();
        while let Some((b, path)) = queue.pop_front() {
            if (self.root.pass || !path.is_empty()) && stops.insert(b.a) {
                let mut t = b;
                t.fresh();
                let mut buys = vec![];
                if self.allocate(&mut t, f, &mut buys)? {
                    return Some(Plan {
                        b: t,
                        moves: path,
                        buys,
                        winner: 0,
                    });
                }
            }
            if path.len() >= 81 {
                continue;
            }
            let moves = if path.is_empty() {
                self.root.order.clone()
            } else {
                self.map.moves(&b, 1)
            };
            for m in moves {
                self.tick()?;
                let t = self.map.step(&b, m);
                if !self.map.owns(&t, 1) || !seen.insert(t) {
                    continue;
                }
                if seen.len() > 4096 {
                    return None;
                }
                let mut next = path.clone();
                next.push(m);
                if !self.map.owns(&t, -1) {
                    return Some(Plan::win(t, next, 1));
                }
                queue.push_back((t, next))
            }
        }
        None
    }
}
// Optional per-plan estimates. Reachability is tracked by endpoint, not visits.
#[derive(Default)]
struct EdgeWork {
    depth: usize,
    exact: f64,
}
// Separate physical handoffs from search policy. A shuffled neighbour
// order changes sampled children, never the identity or material of a board.
#[derive(Default)]
struct Registry {
    topology: Option<Map>,
    states: Index,
    records: Vec<(usize, usize, f64)>,
    bytes: Vec<u8>,
    actions: ActionGraph,
    order: Option<Map>,
    lookups: usize,
    resets: usize,
}
thread_local! {static REGISTRY:std::cell::RefCell<Registry>=Default::default();}
impl Registry {
    fn prepare(&mut self, map: &Map, roll: bool) -> bool {
        let mut topology = map.clone();
        for row in &mut topology.adj {
            row.sort_unstable()
        }
        if self.topology.as_ref() != Some(&topology) || (roll && self.records.len() >= 300000) {
            let resets = self.resets + 1;
            *self = Self {
                topology: Some(topology),
                resets,
                ..Default::default()
            };
            return true;
        }
        false
    }
    fn intern(&mut self, b: &Board, side: i32, funds: usize, winner: i32) -> f64 {
        // Encode relative to the player about to move, including the supply mask.
        // Sparse nonzero cells, signed varints. Vec equality resolves hash collisions.
        let start = self.bytes.len();
        self.bytes.extend((funds as u32).to_le_bytes());
        self.bytes.push((winner * side) as u8);
        self.bytes.extend(b.power.to_le_bytes());
        let mut h = funds as u64;
        let mut total = 0;
        let mut diff = 0;
        for (i, &v) in b.a.iter().enumerate() {
            if v == 0 {
                continue;
            }
            let x = v * side;
            total += x.abs();
            diff += x;
            h = (h ^ (((i as u64) << 32) | x as u32 as u64))
                .rotate_left(23)
                .wrapping_mul(0x9e3779b97f4a7c15);
            self.bytes.push(i as u8);
            let mut z = ((x << 1) ^ (x >> 31)) as u32;
            while z >= 128 {
                self.bytes.push(z as u8 | 128);
                z >>= 7
            }
            self.bytes.push(z as u8);
        }
        self.lookups += 1;
        let head = self.states.entry(h ^ (h >> 29)).or_default();
        let mut id = *head;
        while id != 0 {
            let (offset, next, value) = self.records[id - 1];
            let end = self.records.get(id).map_or(start, |r| r.0);
            if self.bytes[offset..end] == self.bytes[start..] {
                self.bytes.truncate(start);
                return value * side as f64;
            }
            id = next;
        }
        let value = diff as f64 / total.max(1) as f64;
        self.records.push((start, *head, value));
        *head = self.records.len();
        value * side as f64
    }
}
// One canonical vertex per action state. The caller fixes map and actor.
// Money never changes inside the action phase. Allocation and legal-root
// restrictions belong to the traversal, never to a canonical vertex.
#[derive(Default)]
struct ActionGraph {
    vertices: Vec<Vertex>,
    used: usize,
    heads: Index,
    side: i32,
    joins: usize,
    hits: usize,
}
struct Vertex {
    board: Board,
    collision: usize,
    commands: Path,
    slots: Path,
    ready: bool,
    stocked: bool,
    edges: Vec<(usize, usize)>,
}
impl ActionGraph {
    fn reset(&mut self, side: i32) {
        self.used = 0;
        self.heads.clear();
        self.side = side;
    }
    fn intern(&mut self, b: Board) -> usize {
        // Only a bucket selector. Verify all stacks, supply, fatigue and counters.
        // Small local graphs avoid hashing 81 stacks for each edge.
        let small = self.used < 16;
        if small {
            if let Some(i) = self.vertices[..self.used]
                .iter()
                .position(|v| v.board.power == b.power && v.board.spent == b.spent && v.board == b)
            {
                return i;
            }
        } else if self.used == 16 && self.heads.is_empty() {
            for (i, v) in self.vertices[..self.used].iter_mut().enumerate() {
                let key = digest(&(v.board.a, self.side, v.board.spent as usize, 0));
                v.collision = self.heads.insert(key, i + 1).unwrap_or(0);
            }
        }
        let mut dummy = 0;
        let head = if small {
            &mut dummy
        } else {
            let hash = digest(&(b.a, self.side, b.spent as usize, 0));
            self.heads.entry(hash).or_default()
        };
        let mut id = *head;
        while id != 0 {
            let v = &self.vertices[id - 1];
            if v.board == b {
                return id - 1;
            }
            id = v.collision;
        }
        let id = self.used;
        self.used += 1;
        if id == self.vertices.len() {
            self.vertices.push(Vertex {
                board: b,
                collision: *head,
                commands: vec![],
                slots: vec![],
                ready: false,
                stocked: false,
                edges: vec![],
            });
        } else {
            let v = &mut self.vertices[id];
            v.board = b;
            v.collision = *head;
            v.ready = false;
            v.stocked = false;
            v.edges.clear();
        }
        *head = id + 1;
        id
    }
    fn commands(&mut self, map: &Map, id: usize) -> &[usize] {
        let v = &mut self.vertices[id];
        if !v.ready {
            map.moves_into(&v.board, self.side, &mut v.commands);
            v.ready = true
        }
        &v.commands
    }
    fn follow(&mut self, map: &Map, id: usize, m: usize) -> usize {
        if let Some(&(_, child)) = self.vertices[id].edges.iter().find(|e| e.0 == m) {
            self.hits += 1;
            return child;
        }
        let b = map.step(&self.vertices[id].board, m);
        let before = self.used;
        let child = self.intern(b);
        if child < before {
            self.joins += 1
        }
        self.vertices[id].edges.push((m, child));
        child
    }
}
// Each expansion owns its cursor. Sharing a vertex between two restricted
// roots must not let the first root consume the second root's moves.
struct Frontier {
    // Vertex, incoming command and parent witness, next command, offset, path length.
    rows: Vec<(usize, usize, usize, usize, usize, usize)>,
    seen: HashSet<usize>,
    pending: std::collections::VecDeque<usize>,
    endpoint: usize,
}
impl Frontier {
    fn new(start: usize) -> Self {
        Self {
            rows: vec![(start, 0, 0, 0, 0, 0)],
            seen: HashSet::from([start]),
            pending: Default::default(),
            endpoint: 0,
        }
    }
    fn witness(&self, mut i: usize) -> Path {
        let mut path = vec![];
        while i != 0 {
            let (_, m, parent, ..) = self.rows[i];
            path.push(m);
            i = parent;
        }
        path.reverse();
        path
    }
    fn advance(
        &mut self,
        map: &Map,
        g: &mut ActionGraph,
        first: &[usize],
        offset: usize,
        nodes: &mut usize,
        limit: usize,
        seed: &mut u32,
    ) -> usize {
        // Alternate deep continuations with breadth. All first commands
        // receive a turn before any continuation is expanded twice.
        let mut current = if self.rows[0].3 < first.len() {
            0
        } else if let Some(i) = self.pending.pop_front() {
            i
        } else {
            self.endpoint = (self.endpoint + 1) % self.rows.len();
            return self.endpoint;
        };
        let length = match self.rows.len() % 3 {
            1 => N,
            2 => 1,
            _ => 2 + draw(seed, first.len()),
        };
        let mut steps = 0;
        while *nodes < limit && steps < length {
            let (at, _, _, cursor, rotation, depth) = self.rows[current];
            let commands = if current == 0 {
                first
            } else {
                g.commands(map, at)
            };
            if cursor >= commands.len() {
                break;
            }
            let m =
                commands[(cursor + if current == 0 { offset } else { rotation }) % commands.len()];
            let more = cursor + 1 < commands.len();
            self.rows[current].3 += 1;
            let child = g.follow(map, at, m);
            *nodes += 1;
            if !self.seen.insert(child) || !map.owns(&g.vertices[child].board, g.side) {
                if more {
                    continue;
                }
                break;
            }
            if more && current != 0 {
                self.pending.push_back(current)
            }
            let size = g.commands(map, child).len();
            let next = self.rows.len();
            self.rows
                .push((child, m, current, 0, draw(seed, size), depth + 1));
            current = next;
            steps += 1;
            if depth + 1 >= N || size == 0 || !map.owns(&g.vertices[child].board, -g.side) {
                return current;
            }
            if steps == length || *nodes >= limit {
                self.pending.push_back(current);
            }
        }
        current
    }
}
struct Search {
    scratch: ActionGraph,
    shared: bool,
    retained: usize,
    shared_hits: usize,
    work: Option<Vec<EdgeWork>>,
    map: Map,
    root: Root,
    bank: usize,
    tree: Vec<Box<Node>>,
    index: Index,
    nodes: usize,
    budget: usize,
    end: f64,
    reuse: bool,
    hits: usize,
    cutoffs: usize,
    reused: usize,
    merged: usize,
    width: usize,
    max_depth: usize,
    rescue: bool,
    progressive: bool,
    fast: bool,
    added: usize,
    bound_hits: usize,
}
// The queue verifies the exact official state before requesting continuation.
// Retain only handoffs reachable through the executed command. A handoff
// has the same remaining horizon after a command within the same turn.
thread_local! {static ACTIVE:std::cell::RefCell<Option<Search>>=const{std::cell::RefCell::new(None)};}
// Local table only. Full equality is always checked after this bucket lookup.
#[derive(Default)]
struct Bucket(u64);
impl std::hash::Hasher for Bucket {
    fn write_u64(&mut self, v: u64) {
        self.0 = v
    }
    fn write(&mut self, _: &[u8]) {
        unreachable!()
    }
    fn finish(&self) -> u64 {
        self.0
    }
}
type Index = HashMap<u64, usize, std::hash::BuildHasherDefault<Bucket>>;
fn digest(key: &Key) -> u64 {
    let mut h =
        (key.2 as u64).wrapping_mul(0x9e3779b97f4a7c15) ^ key.1 as u64 ^ ((key.3 as u64) << 32);
    for (i, &v) in key.0.iter().enumerate() {
        if v != 0 {
            h = (h ^ (((i as u64) << 32) | v as u32 as u64))
                .rotate_left(23)
                .wrapping_mul(0x9e3779b97f4a7c15);
        }
    }
    h ^ (h >> 29)
}
impl Search {
    fn resume(&mut self, mut old: Search, code: i32) {
        if self.bank != old.bank
            || self.shared != old.shared
            || self.map != old.map
            || old.progressive != self.progressive
            || old.fast != self.fast
            || self.width != old.width
        {
            return;
        }
        let mut edges = std::mem::take(&mut old.tree[0].kids);
        let preferred = old.tree[0].preferred;
        if preferred < edges.len() {
            edges.swap(0, preferred)
        }
        edges.retain_mut(|edge| {
            edge.min_left = 0;
            if edge.winner != 0 {
                return false;
            }
            if old.root.action {
                if edge.moves.first().map_or(-1, |&m| m as i32) != code {
                    return false;
                }
                if code >= 0 {
                    edge.moves.remove(0);
                }
            } else {
                let Some(i) = edge.buys.iter().position(|&i| (i * (N + 1)) as i32 == code) else {
                    return false;
                };
                edge.buys.remove(i);
            }
            if edge.buys.len() != self.tree[0].f {
                return false;
            }
            if self.root.action {
                edge.moves
                    .first()
                    .map_or(self.root.pass, |m| self.root.order.contains(m))
            } else {
                edge.moves.is_empty()
                    && edge
                        .buys
                        .first()
                        .map_or(self.root.pass, |i| self.root.order.contains(&(i * (N + 1))))
            }
        });
        if edges.is_empty() {
            return;
        }
        self.reused = edges.len();
        self.compact(old, edges);
        self.expand(0);
    }
    // Restricted roots never share values. Retain a bounded union of
    // complete subgraphs, so every cached PV and bound stays usable.
    fn share_graph(&mut self, mut old: Search) {
        if old.tree.len() > 20000 {
            let mut roots = std::mem::take(&mut old.tree[0].kids);
            let preferred = old.tree[0].preferred;
            if preferred < roots.len() {
                roots.swap(0, preferred)
            }
            let mut seen = vec![false; old.tree.len()];
            let mut count = 0;
            roots.retain(|e| {
                if count >= 12000 {
                    return false;
                }
                let mut ids = vec![e.next];
                let mut j = 0;
                while j < ids.len() && count <= 20000 {
                    let at = ids[j];
                    j += 1;
                    if seen[at] {
                        continue;
                    }
                    seen[at] = true;
                    count += 1;
                    ids.extend(old.tree[at].kids.iter().map(|v| v.next));
                }
                count <= 20000
            });
            self.compact(old, roots);
            self.tree[0].kids.clear();
        } else {
            std::mem::swap(&mut self.tree[0], &mut old.tree[0]);
            self.tree = old.tree;
            self.index = old.index;
        }
        self.retained = self.tree.len() - 1;
    }

    fn compact(&mut self, mut old: Search, mut edges: Vec<Edge>) {
        // Compact the arena without cloning boards or changing local PV indices.
        let mut ids = vec![0usize; old.tree.len()];
        let mut work = vec![];
        let mut mark = |edges: &mut [Edge], work: &mut Path| {
            for edge in edges {
                let slot = &mut ids[edge.next];
                if *slot == 0 {
                    work.push(edge.next);
                    *slot = work.len()
                }
                edge.next = *slot;
            }
        };
        mark(&mut edges, &mut work);
        let mut pos = 0;
        while pos < work.len() {
            mark(&mut old.tree[work[pos]].kids, &mut work);
            pos += 1;
        }
        let mut arena: Vec<_> = old.tree.into_iter().map(Some).collect();
        for id in work {
            let mut n = arena[id].take().unwrap();
            let head = self
                .index
                .entry(digest(&(n.b.a, n.s, n.f, n.winner)))
                .or_default();
            n.collision = *head;
            *head = self.tree.len();
            self.tree.push(n);
        }
        self.tree[0].kids = edges;
    }

    fn expand(&mut self, id: usize) {
        let n = &self.tree[id];
        let (b, s, f) = (n.b, n.s, n.f);
        let (budget, cap) = if id == 0 {
            (3200, if self.progressive { 48 } else { 7 })
        } else if n.reply {
            (1600, if self.progressive { 12 } else { 3 })
        } else {
            (240.max(f * 20), self.width)
        };
        // A truncated candidate set can bias the backup even if its
        // final batch leaves a few unused nodes. Never publish that iteration.
        if id != 0 && self.nodes + budget > self.budget {
            return;
        }
        let limit = self.budget.min(self.nodes + budget);
        let mut generate = |graph: &mut ActionGraph| {
            self.map.plans(
                b,
                s,
                f,
                &mut self.nodes,
                limit,
                cap,
                (id == 0).then_some(&self.root),
                graph,
            )
        };
        let mut plans = if id == 0 {
            REGISTRY.with_borrow_mut(|g| {
                if g.order.as_ref() != Some(&self.map)
                    || g.actions.side != s
                    || g.actions.used >= 8192
                {
                    g.actions.reset(s);
                    g.order = Some(self.map.clone());
                }
                generate(&mut g.actions)
            })
        } else {
            self.scratch.reset(s);
            generate(&mut self.scratch)
        };
        if id == 0 && self.reuse && plans.first().is_none_or(|p| p.winner == 0) {
            if let Some(previous) = LAST.with_borrow_mut(|m| m.remove(&(b.a, s, f, 0))) {
                for p in previous {
                    if p.moves
                        .first()
                        .map_or(self.root.pass, |m| self.root.order.contains(m))
                        && !plans.iter().any(|v| v.b.a == p.b.a)
                    {
                        plans.push(p);
                        self.reused += 1
                    }
                }
            }
        }
        for plan in plans {
            if id == 0
                && self.tree[0]
                    .kids
                    .iter()
                    .any(|e| self.tree[e.next].b.a == plan.b.a && e.winner == plan.winner)
            {
                continue;
            }
            self.attach(id, s, plan)
        }
    }
    fn attach(&mut self, id: usize, s: i32, plan: Plan) {
        let funds = if plan.winner != 0 {
            0
        } else {
            bits(plan.b.power).filter(|&i| plan.b.a[i] * s < 0).count()
                + if id == 0 { self.bank } else { 0 }
        };
        let key = (plan.b.a, -s, funds, plan.winner);
        // Hashes select a chain only. Check every field of the handoff key.
        let head = self.index.entry(digest(&key)).or_default();
        let mut next = *head;
        while next != 0 {
            let n = &self.tree[next];
            if (n.b.a, n.s, n.f, n.winner) == key
                && n.b.power == plan.b.power
                && (!self.shared || n.reply == (id == 0))
            {
                break;
            }
            next = n.collision;
        }
        if next == 0 {
            next = self.tree.len();
            let mut n = Box::new(Node::new(plan.b, -s, funds, id == 0));
            n.collision = *head;
            n.winner = plan.winner;
            if self.shared && self.work.is_some() {
                let value = REGISTRY.with_borrow_mut(|g| g.intern(&n.b, n.s, n.f, n.winner));
                let _ = n.points.set(value);
            }
            *head = next;
            self.tree.push(n);
        } else {
            if next <= self.retained {
                self.shared_hits += 1
            }
            self.merged += 1
        }
        self.tree[id].kids.push(Edge {
            min_left: 0,
            moves: plan.moves,
            buys: plan.buys,
            winner: plan.winner,
            next,
        })
    }
    // Per-horizon prefixes are immutable. A new edge cannot invalidate
    // a cached shallower score or change an existing PV index.
    fn widen(&mut self, id: usize, left: usize) -> Option<()> {
        let n = &self.tree[id];
        if !self.progressive || n.kids.iter().any(|e| e.winner != 0 && e.min_left <= left) {
            return Some(());
        }
        let (b, s, f) = (n.b, n.s, n.f);
        let (start, step) = if id == 0 {
            (4, 2)
        } else if n.reply {
            (5, 1)
        } else {
            (8, 1)
        };
        if left < start || n.widened >= left {
            return Some(());
        }
        let action = id != 0 || self.root.action;
        let mut stream = self.tree[id].alternatives.take().unwrap_or_else(|| {
            let mut stream = Box::<Alternatives>::default();
            let mut moves = if !action {
                vec![]
            } else if id == 0 {
                self.root.order.clone()
            } else {
                self.map.moves(&b, s)
            };
            // Cover unrepresented first commands before giving another
            // continuation to a command already in the initial sample.
            let kids = &self.tree[id].kids;
            moves.sort_by_key(|m| kids.iter().any(|e| e.moves.first() == Some(m)));
            stream.push(b, vec![], s, f, moves, !action || id != 0 || self.root.pass);
            if !action {
                if let Some((_, _, allocation)) = stream.purchases.front_mut() {
                    allocation
                        .slots
                        .sort_by_key(|i| kids.iter().any(|e| e.buys.first() == Some(i)));
                }
            }
            stream
        });
        let mut done = true;
        for horizon in (start..=left).step_by(2) {
            if horizon <= self.tree[id].widened {
                continue;
            }
            let need = (1 + (horizon - start) / 2) * step;
            let cap = self.nodes + (step + 4) * (f + 2);
            if cap > self.budget || time() >= self.end || self.tree.len() + step >= 130000 {
                done = false;
                break;
            }
            while self.tree[id].added < need {
                let Some(p) = stream.next(&self.map, s, f, &mut self.nodes, cap, id == 0) else {
                    break;
                };
                if !action
                    && !p
                        .buys
                        .first()
                        .map_or(self.root.pass, |i| self.root.order.contains(&(i * (N + 1))))
                {
                    continue;
                }
                if self.tree[id]
                    .kids
                    .iter()
                    .any(|e| self.tree[e.next].b.a == p.b.a && e.winner == p.winner)
                {
                    continue;
                }
                let win = p.winner != 0;
                self.attach(id, s, p);
                let n = &mut self.tree[id];
                n.kids.last_mut().unwrap().min_left = horizon;
                n.added += 1;
                self.added += 1;
                if win {
                    break;
                }
            }
            self.tree[id].widened = horizon;
        }
        self.tree[id].alternatives = Some(stream);
        done.then_some(())
    }
    // Negamax changes perspective only at a full turn handoff.
    fn visit(&mut self, id: usize, left: usize, mut alpha: f64, beta: f64) -> Option<ResultLine> {
        if self.nodes >= self.budget || time() >= self.end {
            return None;
        }
        let n = &self.tree[id];
        if let Some((_, v)) = n.exact.iter().find(|x| x.0 == left) {
            self.hits += 1;
            return Some(*v);
        }
        if self.fast {
            if let Some(bound) = n.bounds.iter().find(|v| {
                v.left == left && (v.lower && v.value >= beta || !v.lower && v.value <= alpha)
            }) {
                self.bound_hits += 1;
                return Some(ResultLine {
                    value: bound.value,
                    pv: [0; DEPTH],
                });
            }
        }
        if self.tree[id].kids.is_empty() {
            if self.tree.len() >= 130000 {
                return None;
            }
            self.expand(id);
            if self.nodes >= self.budget || time() >= self.end {
                return None;
            }
        }
        self.widen(id, left)?;
        let n = &self.tree[id];
        let (s, first, len) = (n.s, n.preferred, n.kids.len());
        let lo = alpha;
        let mut best: Option<ResultLine> = None;
        // On the last ply, all full-spend distributions after an identical
        // action path have the same total and signed difference. No future
        // turn may use this equivalence.
        let mut evaluated: Vec<usize> = vec![];
        for i in std::iter::once(first).chain((0..len).filter(|&i| i != first)) {
            let e = self.tree[id].kids.get(i)?;
            if e.min_left > left {
                continue;
            }
            if alpha >= beta {
                self.cutoffs += 1;
                break;
            }
            if left == 1 && self.fast && e.winner == 0 {
                if evaluated
                    .iter()
                    .any(|&j| self.tree[id].kids[j].moves == e.moves)
                {
                    continue;
                }
                evaluated.push(i);
            }
            let next = e.next;
            let mut r = if e.winner != 0 || left == 1 {
                let value = if e.winner != 0 {
                    e.winner as f64
                } else {
                    *self.tree[next]
                        .points
                        .get_or_init(|| self.tree[next].b.ratio())
                };
                ResultLine {
                    value: s as f64 * value,
                    pv: [0; DEPTH],
                }
            } else {
                // Probe the next representable score above alpha. A sibling
                // beating the incumbent inside the window needs a full search.
                let probe = self.fast && best.is_some() && alpha.next_up() < beta;
                let high = if probe { alpha.next_up() } else { beta };
                let result = self.visit(next, left - 1, -high, -alpha).and_then(|child| {
                    if probe && -child.value > alpha && -child.value < beta {
                        self.visit(next, left - 1, -beta, -alpha)
                    } else {
                        Some(child)
                    }
                });
                if id == 0 {
                    if let Some(work) = &mut self.work {
                        if work.len() <= i {
                            work.resize_with(i + 1, EdgeWork::default);
                        }
                        let row = &mut work[i];
                        if let Some(r) = result {
                            // A fail-low or cutoff is not an exact estimate.
                            if -r.value > alpha && -r.value < beta && left >= row.depth {
                                row.depth = left;
                                row.exact = -r.value;
                            }
                        }
                    }
                }
                let mut child = result?;
                child.value = -child.value;
                child
            };
            if best.is_none_or(|x| r.value > x.value) {
                r.pv[left - 1] = i;
                alpha = alpha.max(r.value);
                best = Some(r);
            }
            // Terminal payoff is the largest possible value at any horizon.
            if self.fast && alpha == 1. && r.value == 1. {
                break;
            }
        }
        let result = best?;
        let n = &mut self.tree[id];
        n.preferred = result.pv[left - 1];
        if result.value > lo && result.value < beta {
            n.exact.push((left, result));
        } else if self.fast {
            let lower = result.value >= beta;
            if let Some(old) = n
                .bounds
                .iter_mut()
                .find(|v| v.left == left && v.lower == lower)
            {
                if lower {
                    old.value = old.value.max(result.value)
                } else {
                    old.value = old.value.min(result.value)
                }
            } else {
                n.bounds.push(Bound {
                    left,
                    lower,
                    value: result.value,
                })
            }
        }
        Some(result)
    }
    fn solve(&mut self) -> Vec<i32> {
        let mut depth = 0;
        let mut result = ResultLine {
            value: 0.,
            pv: [0; DEPTH],
        };
        let mut history = vec![];
        let mut rescued = false;
        let mut previous_terminal = 0.;
        let mut settled = false;
        let start = time();
        for d in (2..=self.max_depth).step_by(2) {
            let Some(r) = self.visit(0, d, -2., 2.) else {
                break;
            };
            let mut r = r;
            if self.rescue && d == 2 && r.value == -1. {
                let root = &self.tree[0];
                let limit = self.budget.saturating_sub(3200).min(self.nodes + 100000);
                let mut check = Rescue {
                    map: &self.map,
                    root: &self.root,
                    nodes: &mut self.nodes,
                    limit,
                    end: self.end,
                    tested: root.kids.iter().map(|e| self.tree[e.next].b.a).collect(),
                };
                if let Some(plan) = check.find(root.b, root.f) {
                    self.attach(0, 1, plan);
                    self.tree[0].exact.clear();
                    self.tree[0].bounds.clear();
                    self.tree[0].preferred = self.tree[0].kids.len() - 1;
                    if let Some(updated) = self.visit(0, d, -2., 2.) {
                        r = updated;
                        rescued = true
                    }
                }
            }
            let score = r.value.to_bits();
            history.extend([
                self.nodes as i32,
                (self.tree.len() - 1) as i32,
                (1000. * (time() - start)) as i32,
                r.pv[d - 1] as i32,
                score as i32,
                (score >> 32) as i32,
            ]);
            depth = d;
            result = r;
            // A sampled win/loss can disappear when replies widen. Give
            // the opponent another iteration before stopping on that claim.
            if r.value.abs() == 1.
                && (!self.progressive
                    || r.value == previous_terminal
                    || self.tree[0].kids[r.pv[d - 1]].winner != 0)
            {
                settled = true;
                break;
            }
            previous_terminal = r.value;
        }
        let mut out = vec![
            self.nodes as i32,
            depth as i32,
            (self.tree.len() - 1) as i32,
            self.hits as i32,
            self.cutoffs as i32,
            self.reused as i32,
            self.merged as i32,
        ];
        let bytes = result.value.to_bits();
        out.extend([bytes as i32, (bytes >> 32) as i32]);
        let choices = &self.tree[0].kids;
        let firsts: HashSet<_> = choices
            .iter()
            .filter(|e| e.min_left <= depth)
            .map(|e| {
                if self.root.action {
                    e.moves.first().copied()
                } else {
                    e.buys.first().map(|i| i * (N + 1))
                }
            })
            .collect();
        out.extend([
            rescued as i32,
            self.added as i32,
            self.bound_hits as i32,
            firsts.len() as i32,
            choices.iter().filter(|e| e.min_left <= depth).count() as i32,
        ]);
        out.push((settled || self.tree.len() + 2 >= 130000) as i32);
        out.extend(history);
        let mut id = 0;
        let mut memory = Memory::new();
        for j in (0..depth.max(1)).rev() {
            let Some(e) = self.tree[id].kids.get(result.pv[j]) else {
                break;
            };
            if id == 0 && depth > 0 {
                for reply in &self.tree[e.next].kids {
                    let n = &self.tree[reply.next];
                    if !n.kids.is_empty() {
                        memory.insert(
                            (n.b.a, n.s, n.f, 0),
                            n.kids
                                .iter()
                                .map(|v| {
                                    let child = &self.tree[v.next];
                                    Plan {
                                        b: child.b,
                                        moves: v.moves.clone(),
                                        buys: v.buys.clone(),
                                        winner: v.winner,
                                    }
                                })
                                .collect(),
                        );
                    }
                }
            }
            let p = e;
            out.extend([p.winner, p.moves.len() as i32, p.buys.len() as i32]);
            out.extend(p.moves.iter().chain(&p.buys).map(|&x| x as i32));
            if p.winner != 0 {
                break;
            }
            id = e.next;
        }
        LAST.with_borrow_mut(|m| *m = memory);
        out
    }
}
// One synchronous call per decision. The worker owns the sole instance.
// Both directions use i32 words. No references survive a memory growth.
thread_local! {static TRACE:std::cell::RefCell<Vec<i32>>=Default::default();}
#[no_mangle]
pub extern "C" fn trace() -> usize {
    TRACE.with_borrow(|v| v.as_ptr() as usize)
}
const SIZE: usize = 8192;

static mut IO: [i32; SIZE] = [0; SIZE];
#[no_mangle]
pub extern "C" fn io() -> *mut i32 {
    std::ptr::addr_of_mut!(IO).cast()
}
#[no_mangle]
pub extern "C" fn search() -> usize {
    let data = unsafe { std::slice::from_raw_parts(io(), SIZE) }.to_vec();
    let (map, b, pos) = decode(&data);
    let root = Root {
        action: data[0] != 0,
        pass: data[1] != 0,
        order: data[pos..pos + data[6] as usize]
            .iter()
            .map(|&x| x as usize)
            .collect(),
    };
    let shared = data[9] & 16 != 0;
    let mut engine = Search {
        scratch: Default::default(),
        shared,
        retained: 0,
        shared_hits: 0,
        work: (data[9] & 8 != 0).then(Vec::new),
        map,
        root,
        rescue: data[9] & 1 != 0,
        progressive: data[9] & 2 != 0,
        fast: data[9] & 4 != 0,
        added: 0,
        bound_hits: 0,
        bank: data[3] as usize,
        tree: vec![Box::new(Node::new(b, 1, data[2] as usize, false))],
        index: Index::default(),
        nodes: 0,
        budget: if data[4] == -1 && data[9] & 8 != 0 {
            usize::MAX
        } else {
            data[4] as usize
        },
        end: time() + data[5] as f64,
        reuse: data[0] == 2,
        hits: 0,
        cutoffs: 0,
        reused: 0,
        merged: 0,
        width: data[7].clamp(2, 6) as usize,
        max_depth: data[8].clamp(2, DEPTH as i32) as usize,
    };
    // Initialise the rule cache before resume(), which can expand a root.
    let reset_registry = shared
        && engine.work.is_some()
        && REGISTRY.with_borrow_mut(|g| g.prepare(&engine.map, data[10] != -4));
    if let Some(old) = ACTIVE.with_borrow_mut(Option::take) {
        if data[10] == -4
            && old.shared == engine.shared
            && old.work.is_some() == engine.work.is_some()
            && old.map == engine.map
            && old.root == engine.root
            && old.bank == engine.bank
            && old.tree[0].b == b
            && old.tree[0].f == engine.tree[0].f
            && old.progressive == engine.progressive
            && old.fast == engine.fast
            && old.width == engine.width
            && old.rescue == engine.rescue
        {
            // Analysis on an unchanged position. Keep completed horizons
            // and partial expansions, giving this slice a fresh work budget.
            let mut retained = old;
            retained.end = engine.end;
            retained.budget = retained.nodes.saturating_add(engine.budget);
            retained.max_depth = engine.max_depth;
            engine = retained;
        } else if shared
            && old.shared
            && data[10] == -2
            && old.map == engine.map
            && old.width == engine.width
            && old.fast == engine.fast
            && old.progressive == engine.progressive
        {
            engine.share_graph(old)
        } else if data[10] >= -1 {
            engine.resume(old, data[10])
        }
    }
    if reset_registry {
        REGISTRY.with_borrow_mut(|g| {
            for n in engine.tree.iter().skip(1) {
                g.intern(&n.b, n.s, n.f, n.winner);
            }
        });
    }
    let out = engine.solve();
    if let Some(work) = &engine.work {
        TRACE.with_borrow_mut(|buf| {
            buf.clear();
            buf.push(0);
            REGISTRY.with_borrow(|g| {
                buf.extend([
                    g.records.len() as i32,
                    g.resets as i32,
                    g.actions.hits as i32,
                    (g.lookups - g.records.len()) as i32,
                    engine.shared_hits as i32,
                    engine.retained as i32,
                    g.actions.joins as i32,
                    g.actions.used as i32,
                ])
            });
            for (i, e) in engine.tree[0].kids.iter().enumerate() {
                let empty = EdgeWork::default();
                let row = work.get(i).unwrap_or(&empty);
                // Keep zero-cost slots so indices stay stable across slices.
                let bits = row.exact.to_bits();
                buf.extend([
                    row.depth as i32,
                    bits as i32,
                    (bits >> 32) as i32,
                    e.moves.len() as i32,
                    e.buys.len() as i32,
                ]);
                buf.extend(e.moves.iter().chain(&e.buys).map(|&v| v as i32));
                // Exact handoff identity across independent roots, batches and arenas.
                // Side is always -1 and the map is fixed within a turn.
                let n = &engine.tree[e.next];
                buf.extend([n.winner, n.f as i32]);
                let mut power = n.b.power;
                if n.winner != 0 {
                    for (i, &a) in n.b.a.iter().enumerate() {
                        if a * n.winner < 0 {
                            power &= !bit(i);
                        }
                    }
                }
                for shift in [0, 32, 64] {
                    buf.push((power >> shift) as i32);
                }
                for (cell, &amount) in n.b.a.iter().enumerate() {
                    if amount != 0 && amount * n.winner >= 0 {
                        buf.extend([cell as i32, amount]);
                    }
                }
                buf.push(-1);
            }
            buf[0] = buf.len() as i32;
        });
    }
    // -3 denotes an independent benchmark. -2 starts a new turn.
    if data[10] != -3 {
        ACTIVE.with_borrow_mut(|x| *x = Some(engine));
    }
    if out.len() > SIZE {
        return 0;
    }
    unsafe { std::ptr::copy_nonoverlapping(out.as_ptr(), io(), out.len()) }
    out.len()
}

mod exact;
fn decode(data: &[i32]) -> (Map, Board, usize) {
    let mut b = Board {
        a: [0; N],
        power: 0,
        spent: 0,
        counter: [0; N],
    };
    let mut map = Map {
        adj: std::array::from_fn(|_| vec![]),
        land: 0,
        sea: 0,
        hubs: 0,
    };
    let mut pos = 11;
    for i in 0..N {
        let flags = data[pos + 1];
        b.a[i] = data[pos];
        b.counter[i] = data[pos + 2] as u8;
        for (k, set) in [
            &mut b.power,
            &mut b.spent,
            &mut map.land,
            &mut map.sea,
            &mut map.hubs,
        ]
        .into_iter()
        .enumerate()
        {
            if flags & (1 << k) != 0 {
                *set |= bit(i)
            }
        }
        let len = data[pos + 3] as usize;
        pos += 4;
        map.adj[i] = data[pos..pos + len].iter().map(|&j| j as usize).collect();
        pos += len;
    }
    (map, b, pos)
}
