// Standard 9x9 roamer projection. No IDs, UI state or network protocol.
use std::collections::{HashMap, HashSet};
const N: usize = 81;
const DEPTH: usize = 24;
const WIN: i32 = 1_000_000_000;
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
#[derive(PartialEq, Eq)]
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
        let mut moves = vec![];
        for i in 0..N {
            if b.live(i, s) {
                for &j in &self.adj[i] {
                    if b.a[j] * s <= 0 {
                        moves.push(i * N + j)
                    }
                }
            }
        }
        moves
    }
    fn swing(&self, b: &Board, s: i32) -> i32 {
        if !self.owns(b, s) {
            return -WIN;
        }
        if !self.owns(b, -s) {
            return WIN;
        }
        let mut d = 0;
        for i in 0..N {
            d += b.a[i] + b.a[i].signum() * b.p(i)
        }
        d * s
    }
}
// Shared graph for broad search and continuations. Full board equality
// resolves hash collisions. Edges are owned by the parent state.
struct Graph<'a> {
    map: &'a Map,
    s: i32,
    states: Vec<Board>,
    index: HashMap<u64, usize>,
    collision: Vec<usize>,
    edges: HashMap<(usize, usize), usize>,
    scores: Vec<i32>,
}
#[derive(Clone)]
struct Line {
    at: usize,
    parent: usize,
    path: Path,
    score: i32,
}
impl<'a> Graph<'a> {
    fn new(map: &'a Map, b: Board, s: i32) -> Self {
        Self {
            map,
            s,
            states: vec![b],
            collision: vec![0],
            index: HashMap::new(),
            edges: HashMap::new(),
            scores: vec![map.swing(&b, s)],
        }
    }
    fn step(&mut self, id: usize, m: usize, nodes: &mut usize) -> usize {
        if let Some(&next) = self.edges.get(&(id, m)) {
            return next;
        }
        *nodes += 1;
        let b = self.map.step(&self.states[id], m);
        // Store a board only once. Index zero terminates each collision chain.
        let mut h = b.spent as u64 ^ (b.spent >> 64) as u64;
        for i in 0..N {
            h = h.wrapping_mul(16777619) ^ (b.a[i] as u64).wrapping_mul(256) ^ b.counter[i] as u64;
        }
        let head = self.index.entry(h).or_default();
        let mut next = *head;
        while next != 0 && self.states[next] != b {
            next = self.collision[next];
        }
        if next == 0 {
            next = self.states.len();
            self.collision.push(*head);
            *head = next;
            self.states.push(b);
            self.scores.push(self.map.swing(&b, self.s));
        }
        self.edges.insert((id, m), next);
        next
    }
    fn beam(
        &mut self,
        start: usize,
        width: usize,
        limit: usize,
        nodes: &mut usize,
        root: Option<&Path>,
    ) -> Vec<Line> {
        let mut active = vec![Line {
            at: start,
            parent: start,
            path: vec![],
            score: self.scores[start],
        }];
        let mut lines = active.clone();
        let mut seen = vec![false; self.states.len()];
        for d in 0..N {
            if active.is_empty() || *nodes >= limit {
                break;
            }
            let mut layer: Vec<Line> = Vec::with_capacity(width + 1);
            for (h, row) in active.iter().enumerate() {
                if *nodes >= limit {
                    break;
                }
                let list = if d == 0 && root.is_some() {
                    root.unwrap().clone()
                } else {
                    self.map.moves(&self.states[row.at], self.s)
                };
                let count = (limit - *nodes).div_ceil(active.len() - h);
                for m in list.into_iter().take(count) {
                    if *nodes >= limit {
                        break;
                    }
                    // Two distinct powered sources expanding into separate empty
                    // plains commute. Reuse the reverse order only if already visited.
                    let next = if let Some(&prev) = row.path.last() {
                        let p = &self.states[row.parent];
                        let (a, b, c, d) = (prev / N, prev % N, m / N, m % N);
                        let dest = bit(b) | bit(d);
                        if a != c
                            && b != d
                            && p.p(a) != 0
                            && p.p(c) != 0
                            && p.a[b] == 0
                            && p.a[d] == 0
                            && dest & (self.map.land & !self.map.hubs) == dest
                            && !self.edges.contains_key(&(row.at, m))
                        {
                            if let Some(&id) = self
                                .edges
                                .get(&(row.parent, m))
                                .and_then(|&i| self.edges.get(&(i, prev)))
                            {
                                *nodes += 1;
                                self.edges.insert((row.at, m), id);
                                id
                            } else {
                                self.step(row.at, m, nodes)
                            }
                        } else {
                            self.step(row.at, m, nodes)
                        }
                    } else {
                        self.step(row.at, m, nodes)
                    };
                    let score = self.scores[next];
                    if next >= seen.len() {
                        seen.resize(next + 1, false)
                    }
                    if std::mem::replace(&mut seen[next], true) || score == -WIN {
                        continue;
                    }
                    // Keep only the stable top k. Inferior siblings need no path.
                    let rank = layer.partition_point(|l| l.score >= score);
                    if rank >= width {
                        continue;
                    }
                    let mut path = row.path.clone();
                    path.push(m);
                    let line = Line {
                        at: next,
                        parent: row.at,
                        path,
                        score,
                    };
                    if score == WIN {
                        return vec![line];
                    }
                    layer.insert(rank, line);
                    layer.truncate(width);
                }
            }

            active = layer;
            lines.extend(active.iter().cloned())
        }
        lines.sort_by_key(|l| -l.score);
        lines
    }
}
// Assault witnesses are legal sequences with at most one approach move.
#[derive(Default)]
struct Assault {
    peak: i32,
    path: Path,
    win: Path,
}
impl Map {
    fn assault(
        &self,
        b: &Board,
        s: i32,
        target: usize,
        nodes: &mut usize,
        limit: usize,
    ) -> Assault {
        let ring = self.adj[target].iter().fold(0, |m, &j| m | bit(j));
        let mut near = ring;
        for i in bits(ring) {
            for &j in &self.adj[i] {
                near |= bit(j)
            }
        }
        let mut stack = Vec::new();
        let mut result = Assault::default();
        self.strike(
            b,
            s,
            target,
            ring,
            near,
            false,
            0,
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
        force: i32,
        stack: &mut Path,
        result: &mut Assault,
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
                let f = force + if walk { 0 } else { b.a[i].abs() - b.p(i) };
                if !walk && f > result.peak {
                    result.peak = f;
                    result.path = stack.clone()
                }
                if self.owns(&t, s) {
                    if !self.owns(&t, -s) {
                        if result.win.is_empty() || result.win.len() > stack.len() {
                            result.win = stack.clone()
                        }
                    } else if t.a[target] * s < 0 {
                        self.strike(
                            &t,
                            s,
                            target,
                            ring,
                            near,
                            moved || walk,
                            f,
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
    // Breadth first movement costs. Walkers stop after sea exits and inside
    // enemy stronghold zones. Keep only the shortest arrival per source.
    fn routes(
        &self,
        b: &Board,
        start: usize,
        s: i32,
        threat: bool,
        mut emit: impl FnMut(usize, i32, i32),
    ) {
        let mut q = [(0usize, 0i32, 0i32); N];
        q[0] = (start, 0, b.p(start));
        let mut seen = bit(start);
        let mut tail = 1;
        let mut head = 0;
        while head < tail {
            let (i, d, p) = q[head];
            head += 1;
            let force = (b.a[start].abs() - d).max(1) - p;
            if threat && force <= 0 {
                continue;
            }
            for &j in &self.adj[i] {
                if seen & bit(j) != 0 || b.a[j] * s > 0 {
                    continue;
                }
                seen |= bit(j);
                if threat {
                    emit(j, force, d)
                } else if b.a[j] != 0 {
                    emit(j, d + p, d)
                }
                if b.a[j] != 0 {
                    continue;
                }
                let connected = self.land & bit(j) != 0
                    && (p != 0
                        || self.hubs & bit(j) != 0
                        || self.adj[j].iter().any(|&k| b.a[k] * s > 0 && b.p(k) > 0));
                if !threat && connected {
                    emit(j, d + 1, d)
                }
                if d >= 4
                    || (threat && b.a[start].abs() <= d + 1)
                    || (self.sea & bit(i) != 0 && self.sea & bit(j) == 0)
                    || self.enemy_base(b, j, s)
                {
                    continue;
                }
                q[tail] = (j, d + 1, connected as i32);
                tail += 1;
            }
        }
    }
    fn purchases(
        &self,
        b: &Board,
        s: i32,
        f: usize,
        k: usize,
        nodes: &mut usize,
        limit: usize,
    ) -> (Vec<Path>, Vec<(usize, Path)>) {
        if f == 0 {
            return (vec![vec![]], vec![]);
        }
        let mut cuts = [0; N];
        let mut danger = [0; N];
        let mut pressure = [0; N];
        for i in bits(b.power) {
            cuts[i] = self.disconnected(b, i, b.a[i].signum()).count_ones() as i32
        }
        for i in 0..N {
            if -s * b.a[i] > b.p(i) {
                self.routes(b, i, -s, true, |j, v, d| {
                    danger[j] = danger[j].max(v);
                    if d == 0 {
                        pressure[j] += v
                    }
                })
            }
        }
        let own: Vec<_> = bits(b.power).filter(|&i| s * b.a[i] > 0).collect();
        let mut targets = Vec::new();
        for &i in &own {
            danger[i] = danger[i].max(pressure[i]);
            if pressure[i] == 0 || (cuts[i] == 0 && self.hubs & bit(i) == 0) {
                continue;
            }
            let active = |j: usize| -s * b.a[j] > b.p(j);
            let first = self.adj[i].iter().copied().find(|&j| active(j)).unwrap();
            if self.adj[i].iter().any(|&j| {
                (j != first && active(j))
                    || (s * b.a[j] <= 0 && self.adj[j].iter().any(|&l| l != first && active(l)))
            }) {
                targets.push(i)
            }
        }
        targets.sort_by_key(|&i| (self.hubs & bit(i) == 0, -cuts[i]));
        let mut replies = vec![];
        for (r, &i) in targets.iter().enumerate() {
            if *nodes >= limit {
                break;
            }
            let mut t = *b;
            t.fresh();
            t.a[i] += s * f as i32;
            let cap = *nodes + 48.min((limit - *nodes).div_ceil(targets.len() - r));
            let a = self.assault(&t, -s, i, nodes, cap);
            if a.peak > danger[i] {
                danger[i] = a.peak;
                replies.push((i, a.path))
            }
        }
        // K-best multiple-choice knapsack. Stable tie order: spend, then rank.
        let stride = (f + 1) * k;
        let mut take = vec![0; stride * own.len()];
        let mut prev = vec![-WIN; stride];
        prev[0] = 0;
        let mut next = prev.clone();
        let mut gain = vec![0; f + 1];
        for (r, &i) in own.iter().enumerate() {
            gain.fill(0);
            self.routes(b, i, s, false, |j, cost, _| {
                let needed = cost + b.a[j].abs() - b.a[i].abs();
                let loss = b.p(j) + 2 * cuts[j];
                if b.a[j] == 0 {
                    let x = (needed + 1).max(0) as usize;
                    if x <= f {
                        gain[x] = gain[x].max(cost)
                    }
                } else {
                    let x = needed.max(0) as usize;
                    if x <= f {
                        gain[x] = gain[x].max(loss)
                    }
                    let y = (needed + 1).max(0) as usize;
                    if y <= f {
                        gain[y] = gain[y].max(loss + (self.land & bit(j) != 0) as i32)
                    }
                }
            });
            let mut best = 0;
            for x in 0..=f {
                best = best.max(gain[x]);
                gain[x] = if b.a[i].abs() + x as i32 > danger[i] {
                    best
                } else {
                    -(1 + 2 * cuts[i])
                }
            }
            next.fill(-WIN);
            for budget in (if r + 1 == own.len() { f } else { 0 })..=f {
                let lo = budget * k;
                let hi = lo + k - 1;
                for x in (if r == 0 { budget } else { 0 })..=budget {
                    let base = (budget - x) * k;
                    for rank in 0..k {
                        let val = prev[base + rank];
                        if val == -WIN || val + gain[x] <= next[hi] {
                            break;
                        }
                        let mut j = hi;
                        while j > lo && next[j - 1] < val + gain[x] {
                            next[j] = next[j - 1];
                            take[r * stride + j] = take[r * stride + j - 1];
                            j -= 1
                        }
                        next[j] = val + gain[x];
                        take[r * stride + j] = base + rank;
                    }
                }
            }
            std::mem::swap(&mut prev, &mut next);
        }
        let mut options = vec![];
        for end in f * k..stride {
            if prev[end] == -WIN {
                break;
            }
            let mut plan = vec![];
            let mut j = end;
            for r in (0..own.len()).rev() {
                let p = take[r * stride + j];
                plan.extend(std::iter::repeat_n(own[r], j / k - p / k));
                j = p
            }
            options.push(plan)
        }
        (options, replies)
    }
}

type Replies = Vec<(usize, Path)>;
#[derive(Clone)]
struct Plan {
    b: Board,
    moves: Path,
    buys: Path,
    winner: i32,
    replies: Replies,
}
impl Plan {
    fn win(b: Board, moves: Path, s: i32) -> Self {
        Self {
            b,
            moves,
            buys: vec![],
            winner: s,
            replies: vec![],
        }
    }
}
#[derive(PartialEq, Eq)]
struct Root {
    action: bool,
    order: Path,
    pass: bool,
}
impl Map {
    fn plans(
        &self,
        b: Board,
        s: i32,
        f: usize,
        nodes: &mut usize,
        limit: usize,
        width: usize,
        capacity: usize,
        root: Option<&Root>,
        replies: &Replies,
    ) -> Vec<Plan> {
        let action = root.is_none_or(|r| r.action);
        let allowed =
            |m: Option<&usize>| root.is_none_or(|r| m.map_or(r.pass, |i| r.order.contains(i)));
        let finish = limit - ((limit - *nodes) / 2).min(f * width * 2);
        if action {
            let mut bases = bits(self.hubs).filter(|&i| b.a[i] * s < 0);
            if let Some(i) = bases.next() {
                if bases.next().is_none() && self.adj[i].iter().any(|&j| b.live(j, s)) {
                    let path = self
                        .assault(&b, s, i, nodes, *nodes + (finish - *nodes) / 5)
                        .win;
                    if !path.is_empty() && allowed(path.first()) {
                        *nodes += path.len();
                        return vec![Plan::win(
                            path.iter().fold(b, |v, &m| self.step(&v, m)),
                            path,
                            s,
                        )];
                    }
                }
            }
        }
        let mut g = Graph::new(self, b, s);
        let mut lines = g.beam(
            0,
            width,
            if action {
                *nodes + (finish - *nodes) * 65 / 100
            } else {
                *nodes
            },
            nodes,
            root.map(|r| &r.order),
        );
        for (target, path) in replies {
            let mut at = 0;
            for (k, &m) in path.iter().enumerate() {
                if *nodes >= finish || !self.moves(&g.states[at], s).contains(&m) {
                    break;
                }
                at = g.step(at, m, nodes);
                if g.states[at].a[*target] * s >= 0 || k + 1 == path.len() {
                    lines.push(Line {
                        at,
                        parent: 0,
                        path: path[..=k].to_vec(),
                        score: g.scores[at],
                    });
                    break;
                }
            }
        }
        if !replies.is_empty() {
            lines.sort_by_key(|l| -l.score)
        }
        let mut selected: Vec<Line> = vec![];
        for l in &lines {
            if action && !allowed(l.path.first()) {
                continue;
            }
            if l.score == WIN {
                return vec![Plan::win(g.states[l.at], l.path.clone(), s)];
            }
            if !selected.iter().any(|v| v.path.first() == l.path.first()) {
                selected.push(l.clone())
            }
            if selected.len() == width {
                break;
            }
        }
        let mut extra = vec![];
        for l in &lines {
            let Some(m) = l.path.first() else { continue };
            if extra.contains(m) {
                continue;
            }
            if let Some(best) = selected.iter().find(|v| v.path.first() == Some(m)) {
                if best.path.get(1) != l.path.get(1) {
                    extra.push(*m);
                    selected.push(l.clone());
                    if extra.len() == 2 {
                        break;
                    }
                }
            }
        }
        let len = selected.len();
        for (i, l) in selected.iter_mut().enumerate() {
            let cap = *nodes + (finish - *nodes) / (len - i);
            if l.path.is_empty() || cap == *nodes {
                continue;
            }
            let tail = g.beam(l.at, 1, cap, nodes, None).remove(0);
            l.at = tail.at;
            l.path.extend(tail.path);
            if tail.score == WIN {
                return vec![Plan::win(g.states[l.at], l.path.clone(), s)];
            }
        }
        let mut seen = HashSet::new();
        selected.retain(|l| seen.insert(g.states[l.at].a));
        seen.clear();
        let size = selected.len().max(1);
        let k = capacity.div_ceil(size);
        let share = ((limit - *nodes) / size).saturating_sub(f);
        let mut sets = vec![];
        let mut plans = vec![];
        for rank in 0..k {
            let mut any = false;
            for (i, l) in selected.iter().enumerate() {
                if plans.len() >= capacity || *nodes >= limit {
                    return plans;
                }
                if limit - *nodes < f {
                    continue;
                }
                let mut t = g.states[l.at];
                if rank == 0 {
                    sets.push(self.purchases(&t, s, f, k, nodes, (*nodes + share).min(limit - f)))
                }
                let Some((options, witness)) = sets.get(i) else {
                    continue;
                };
                let Some(plan) = options.get(rank) else {
                    continue;
                };
                let mut start = 0;
                while start < f {
                    let cell = plan[start];
                    let mut end = start + 1;
                    while end < f && plan[end] == cell {
                        end += 1
                    }
                    if *nodes + end - start > limit {
                        break;
                    }
                    if !options[..rank]
                        .iter()
                        .any(|prev| prev[..end] == plan[..end] && prev.get(end) != Some(&cell))
                    {
                        *nodes += end - start
                    }
                    t.a[cell] += s * (end - start) as i32;
                    start = end
                }
                if start != f {
                    continue;
                }
                any = true;
                let mut buys = plan.clone();
                if !action {
                    let order = &root.unwrap().order;
                    buys.sort_by_key(|i| {
                        order
                            .iter()
                            .position(|m| *m == i * (N + 1))
                            .unwrap_or(usize::MAX)
                    });
                    if !allowed(buys.first().map(|i| i * (N + 1)).as_ref()) {
                        continue;
                    }
                }
                if seen.insert(t.a) {
                    t.fresh();
                    plans.push(Plan {
                        b: t,
                        moves: l.path.clone(),
                        buys,
                        winner: 0,
                        replies: witness.clone(),
                    })
                }
            }
            if !any || f == 0 {
                break;
            }
        }
        plans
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
                let b = map.step(&row.b, m);
                if row.cursor == row.moves.len() {
                    self.queue.pop_front();
                }
                if !map.owns(&b, s) {
                    continue;
                }
                if !map.owns(&b, -s) {
                    return Some(Plan::win(b, path, s));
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
                    replies: vec![],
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
    collision: usize,
    winner: i32,
    b: Board,
    s: i32,
    f: usize,
    reply: bool,
    paths: Replies,
    kids: Vec<Edge>,
    preferred: usize,
    exact: Vec<(usize, ResultLine)>,
    bounds: Vec<Bound>,
    alternatives: Option<Box<Alternatives>>,
    widened: usize,
    added: usize,
}
impl Node {
    fn new(b: Board, s: i32, f: usize, reply: bool, paths: Replies) -> Self {
        Self {
            b,
            s,
            f,
            reply,
            collision: 0,
            winner: 0,
            paths,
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
                        replies: vec![],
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
struct Search {
    map: Map,
    root: Root,
    bank: usize,
    tree: Vec<Box<Node>>,
    index: HashMap<u64, usize>,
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
fn digest(key: &Key) -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut h = DefaultHasher::new();
    key.hash(&mut h);
    h.finish()
}
impl Search {
    fn resume(&mut self, mut old: Search, code: i32) {
        if self.bank != old.bank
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
        self.reused = edges.len();
        self.tree[0].kids = edges;
        self.expand(0);
    }

    fn expand(&mut self, id: usize) {
        let n = &self.tree[id];
        let (b, s, f) = (n.b, n.s, n.f);
        let (budget, width, cap) = if id == 0 {
            (3200, 5, 7)
        } else if n.reply {
            (1600, 5, 3)
        } else {
            (240.max(f * 20), self.width, self.width)
        };
        // A truncated candidate set can bias the backup even if its
        // final batch leaves a few unused nodes. Never publish that iteration.
        if id != 0 && self.nodes + budget > self.budget {
            return;
        }
        let limit = self.budget.min(self.nodes + budget);
        let mut plans = self.map.plans(
            b,
            s,
            f,
            &mut self.nodes,
            limit,
            width,
            cap,
            (id == 0).then_some(&self.root),
            &n.paths,
        );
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
            if (n.b.a, n.s, n.f, n.winner) == key {
                break;
            }
            next = n.collision;
        }
        if next == 0 {
            next = self.tree.len();
            let mut n = Box::new(Node::new(plan.b, -s, funds, id == 0, plan.replies));
            n.collision = *head;
            n.winner = plan.winner;
            *head = next;
            self.tree.push(n);
        } else {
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
            // continuation to a command already in the initial beam.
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
                let Some(p) = stream.next(&self.map, s, f, &mut self.nodes, cap) else {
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
                    self.tree[next].b.ratio()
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
                let mut child = self.visit(next, left - 1, -high, -alpha)?;
                if probe && -child.value > alpha && -child.value < beta {
                    child = self.visit(next, left - 1, -beta, -alpha)?;
                }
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
                                        replies: child.paths.clone(),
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
const SIZE: usize = 8192;
static mut IO: [i32; SIZE] = [0; SIZE];
#[no_mangle]
pub extern "C" fn io() -> *mut i32 {
    std::ptr::addr_of_mut!(IO).cast()
}
#[no_mangle]
pub extern "C" fn search() -> usize {
    let data = unsafe { std::slice::from_raw_parts(io(), SIZE) }.to_vec();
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
    let root = Root {
        action: data[0] != 0,
        pass: data[1] != 0,
        order: data[pos..pos + data[6] as usize]
            .iter()
            .map(|&x| x as usize)
            .collect(),
    };
    let mut engine = Search {
        map,
        root,
        rescue: data[9] & 1 != 0,
        progressive: data[9] & 2 != 0,
        fast: data[9] & 4 != 0,
        added: 0,
        bound_hits: 0,
        bank: data[3] as usize,
        tree: vec![Box::new(Node::new(b, 1, data[2] as usize, false, vec![]))],
        index: HashMap::new(),
        nodes: 0,
        budget: data[4] as usize,
        end: time() + data[5] as f64,
        reuse: data[0] == 2,
        hits: 0,
        cutoffs: 0,
        reused: 0,
        merged: 0,
        width: data[7].clamp(2, 6) as usize,
        max_depth: data[8].clamp(2, DEPTH as i32) as usize,
    };
    if let Some(old) = ACTIVE.with_borrow_mut(Option::take) {
        if data[10] == -4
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
        } else if data[10] >= -1 {
            engine.resume(old, data[10])
        }
    }
    let out = engine.solve();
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
