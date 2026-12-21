//! Exact pointwise minimax. A lane is one simultaneous setting of all
//! previous purchases. The lanes share occupancy, power, counters, side
//! and fatigue, but their stack sizes and savings can differ.
use super::*;

struct Matrix<'a> {
    map: &'a Map,
    end: f64,
    work: usize,
    shared: usize,
    adaptive: usize,
    memo: HashMap<(State, usize), f64>,
}
impl Matrix<'_> {
    fn charge(&mut self, n: usize) -> Option<()> {
        self.work = self.work.checked_sub(n)?;
        if time() >= self.end {
            return None;
        }
        Some(())
    }

    // max/min is taken independently for each parent. In particular
    // the responder can choose a different purchase in every row.
    fn buy(&mut self, rows: &[State], left: usize) -> Option<Vec<f64>> {
        self.charge(rows.len())?;
        let side = rows[0].side;
        let sign = side as f64;
        if left == 1 {
            let can = bits(rows[0].b.power).any(|i| rows[0].b.a[i] * side > 0);
            return Some(
                rows.iter()
                    .map(|x| x.material(if can { x.funds[x.actor()] } else { 0 }))
                    .collect(),
            );
        }
        let mut next = Vec::new();
        let mut ranges = Vec::new();
        let mut unique = HashMap::new();
        let mut refs = Vec::new();
        for &row in rows {
            let mut x = row;
            x.action = false;
            let mut it = Generator::new(self.map, x);
            let start = refs.len();
            while let Some(mut y) = it.next(self.map, x) {
                // Forced stop is the only option when no move is live.
                y.action = true;
                if refs.len() >= 2048 {
                    return None;
                }
                let id = *unique.entry(y).or_insert_with(|| {
                    next.push(y);
                    next.len() - 1
                });
                refs.push(id);
            }
            ranges.push(start..refs.len());
        }
        let scores = self.play(&next, left - 1)?;
        let mut result = Vec::new();
        let mut common = None;
        let mut same_budget = true;
        for (i, range) in ranges.into_iter().enumerate() {
            let best = refs[range.clone()]
                .iter()
                .map(|&j| scores[j] * sign)
                .fold(-1., f64::max);
            result.push(best * sign);
            // Track cases in which no common maximizing coordinate exists.
            same_budget &= rows[i].funds[rows[i].actor()] == rows[0].funds[rows[0].actor()];
            if range.len() <= 128 && same_budget {
                let opts = refs[range]
                    .iter()
                    .enumerate()
                    .filter(|&(_, &j)| scores[j] * sign == best)
                    .fold(0u128, |m, (k, _)| m | bit(k));
                common = Some(common.unwrap_or(u128::MAX) & opts);
            }
        }
        if same_budget && common == Some(0) {
            self.adaptive += 1;
        }
        Some(result)
    }

    fn play(&mut self, rows: &[State], left: usize) -> Option<Vec<f64>> {
        self.charge(rows.len())?;
        let mut values = vec![0.; rows.len()];
        let mut live = Vec::new();
        let mut ids = Vec::new();
        for (i, &x) in rows.iter().enumerate() {
            if let Some(&v) = self.memo.get(&(x, left)) {
                values[i] = v;
            } else {
                live.push(x);
                ids.push(i);
            }
        }
        if live.is_empty() {
            return Some(values);
        }
        let side = live[0].side;
        let mut best = self.buy(&live, left)?;
        let mut union = live[0].b;
        for x in &live[1..] {
            for i in 0..N {
                if x.b.a[i] * side > union.a[i] * side {
                    union.a[i] = x.b.a[i];
                }
            }
        }
        for m in self.map.moves(&union, side) {
            let (i, j) = (m / N, m % N);
            let mut groups: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
            for (k, x) in live.iter().enumerate() {
                if best[k] != side as f64 && x.b.live(i, side) {
                    groups.entry((x.b.a[i], x.b.a[j])).or_default().push(k);
                }
            }
            for group in groups.values() {
                let first = live[group[0]];
                let moved = self.map.step(&first.b, m);
                // All other strengths survive unchanged unless cut.
                // Resolve each cut separately: strength one may vanish.
                let cut = first.b.power & !moved.power & !(bit(i) | bit(j));
                let mut children = Vec::new();
                for &k in group {
                    let mut y = live[k];
                    if cut != 0 {
                        y.b = self.map.step(&y.b, m);
                    } else {
                        let a = y.b.a;
                        y.b = moved;
                        y.b.a = a;
                        y.b.a[i] = moved.a[i];
                        y.b.a[j] = moved.a[j];
                    }
                    if first.b.a[j] != 0 {
                        y.terminal(self.map);
                    }
                    if y.winner != 0 {
                        if y.winner == side {
                            best[k] = side as f64;
                        }
                    } else if cut != 0 {
                        let v = self.play(&[y], left)?[0];
                        if (v - best[k]) * side as f64 > 0. {
                            best[k] = v;
                        }
                    } else {
                        children.push(y);
                    }
                }
                if !children.is_empty() {
                    // Winner depends only on occupied anchors, shared here.
                    debug_assert_eq!(children.len(), group.len());
                    self.shared += children.len() - 1;
                    let scores = self.play(&children, left)?;
                    for (&k, v) in group.iter().zip(scores) {
                        if (v - best[k]) * side as f64 > 0. {
                            best[k] = v;
                        }
                    }
                }
            }
        }
        for ((&i, x), v) in ids.iter().zip(live).zip(best) {
            values[i] = v;
            self.memo.insert((x, left), v);
        }
        Some(values)
    }
}
impl Graph {
    pub(super) fn matrix(&mut self, x: &State, left: usize, end: f64) -> Option<f64> {
        let map = self.map.as_ref().unwrap();
        // Bound the cost of attempting the product, not the game.
        // The scalar path handles large and interrupted products.
        if x.funds[x.actor()] > 4
            || x.b.power.count_ones() > 9
            || map.land.count_ones() + map.sea.count_ones() > 14
        {
            return None;
        }
        let mut solver = Matrix {
            map,
            end,
            work: 24000,
            shared: 0,
            adaptive: 0,
            memo: HashMap::new(),
        };
        let v = solver.buy(&[*x], left)?[0];
        self.matrices += 1;
        self.shared_steps += solver.shared;
        self.adaptive += solver.adaptive;
        Some(v)
    }
}
