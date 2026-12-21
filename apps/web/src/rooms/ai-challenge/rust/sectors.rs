//! Exact separation of a purchase phase and the opponent's final turn.
use super::*;
use std::rc::Rc;

// Totals are oriented to the purchasing side. A common trial ratio
// converts the fractional objective into an additive integer one.
#[derive(Clone, Copy, Default)]
struct Pair(i64, i64);
impl Pair {
    fn add(self, b: Self) -> Self {
        Self(self.0 + b.0, self.1 + b.1)
    }
    fn cross(self, b: Self) -> i128 {
        self.0 as i128 * b.1 as i128 - self.1 as i128 * b.0 as i128
    }
    fn count(b: &Board, cells: u128, side: i32) -> Self {
        let mut p = Self::default();
        for i in bits(cells) {
            let v = (b.a[i] * side) as i64;
            if v > 0 {
                p.0 += v;
            } else {
                p.1 -= v;
            }
        }
        p
    }
}

// Sector -> exact spend -> allocation -> possible material outcomes.
type Sector = Vec<Vec<Vec<Pair>>>;

// Only completed local games enter this cache. In particular the
// global income, other territories and their budgets do not enter
// local play. The map is fixed for the lifetime of the graph.
#[derive(Default)]
pub(super) struct Tables {
    entries: HashMap<(u128, Board, i32, usize), Rc<Sector>>,
    rows: usize,
}

fn combine(sectors: &[Rc<Sector>], cash: usize, income: i64, end: f64) -> Option<f64> {
    let mut trial = Pair(1, 1);
    let mut tried = HashSet::new();
    loop {
        if !tried.insert((trial.0, trial.1)) {
            return None;
        }
        if time() >= end {
            return None;
        }
        let mut dp = vec![None; cash + 1];
        dp[0] = Some(Pair(0, income));
        for sector in sectors {
            let mut next: Vec<Option<Pair>> = vec![None; cash + 1];
            for (spent, allocations) in sector.iter().enumerate() {
                let Some(local) = allocations
                    .iter()
                    .map(|line| *line.iter().min_by_key(|p| p.cross(trial)).unwrap())
                    .max_by_key(|p| p.cross(trial))
                else {
                    continue;
                };
                for (i, base) in dp[..=cash - spent].iter().enumerate() {
                    let Some(p) = base else {
                        continue;
                    };
                    let candidate = p.add(local);
                    let slot = &mut next[i + spent];
                    if slot.is_none_or(|old| candidate.cross(trial) > old.cross(trial)) {
                        *slot = Some(candidate);
                    }
                }
            }
            dp = next;
        }
        // Any unspent money remains in the bank. The selected pair
        // suggests a new trial. Accept only an exact zero residual.
        // A repeated trial falls back to ordinary search.
        let p = dp.into_iter().flatten().max_by_key(|p| p.cross(trial))?;
        if p.cross(trial) == 0 {
            return Some((p.0 - p.1) as f64 / (p.0 + p.1) as f64);
        }
        trial = p;
    }
}

struct Local<'a> {
    map: &'a Map,
    cells: u128,
    side: i32,
    end: f64,
    work: &'a mut usize,
    caps: &'a [usize; N],
}
impl Local<'_> {
    fn enumerate(
        &mut self,
        b: &Board,
        seen: &mut HashSet<Board>,
        line: &mut Vec<Pair>,
    ) -> Option<()> {
        if !seen.insert(*b) {
            return Some(());
        }
        // This limits only the cost of trying a factorization. On
        // failure discard all partial data and use ordinary search.
        *self.work = self.work.checked_sub(1)?;
        if *self.work % 64 == 0 && time() >= self.end {
            return None;
        }
        line.push(Pair::count(b, self.cells, self.side));
        for i in bits(self.cells) {
            if !b.live(i, -self.side) {
                continue;
            }
            for &j in &self.map.adj[i] {
                if b.a[j] * self.side < 0 {
                    continue;
                }
                if bit(j) & self.cells == 0 {
                    return None;
                }
                let y = self.map.step(b, i * N + j);
                self.enumerate(&y, seen, line)?;
            }
        }
        Some(())
    }
    fn distribute(
        &mut self,
        b: &mut Board,
        slots: u128,
        spent: usize,
        bank: bool,
        out: &mut Sector,
    ) -> Option<()> {
        if let Some(i) = bits(slots).next() {
            let v = b.a[i];
            for n in 0..=self.caps[i].min(out.len() - spent - 1) {
                b.a[i] = v + self.side * n as i32;
                self.distribute(
                    b,
                    slots & !bit(i),
                    spent + n,
                    bank || n == self.caps[i],
                    out,
                )?;
            }
            b.a[i] = v;
        } else {
            let mut line = Vec::new();
            self.enumerate(b, &mut HashSet::new(), &mut line)?;
            if bank {
                for (n, row) in out.iter_mut().enumerate().skip(spent + 1) {
                    row.push(
                        line.iter()
                            .map(|p| Pair(p.0 + (n - spent) as i64, p.1))
                            .collect(),
                    );
                }
            }
            out[spent].push(line);
        }
        Some(())
    }
}

impl Graph {
    // A whole region with no reachable defender cannot cause combat,
    // change a different region or gain material. With a stationary
    // anchor elsewhere or here, acquiring another anchor there also
    // has no value at this horizon. Stop locally, preserving all troops.
    // Inflate every variable independently for reachability only.
    // If even that overapproximation cannot join a combat region,
    // every feasible allocation projects to the same final position.
    pub(super) fn project(&mut self, mut y: State, variable: u128, extra: i32) -> Option<State> {
        for i in bits(variable) {
            y.b.a[i] += y.side * extra;
        }
        let frozen = self.inactive(&y);
        if frozen & variable != variable {
            return None;
        }
        if frozen != 0 {
            for i in bits(frozen & y.b.power) {
                let fixed = y.b.a[i].abs() - 1 - if variable & bit(i) != 0 { extra } else { 0 };
                y.funds[y.actor()] += fixed as usize;
                y.b.a[i] = y.side;
            }
            y.b.spent |= frozen & !y.b.power;
            self.frozen += 1;
        }
        Some(y)
    }
    fn inactive(&mut self, y: &State) -> u128 {
        let b = &y.b;
        let map = self.map.as_ref().unwrap();
        let mut sources = 0;
        let mut occupied = 0;
        let mut foes = 0;
        for i in 0..N {
            if b.a[i] != 0 {
                occupied |= bit(i);
            }
            if b.a[i] * y.side < 0 {
                foes |= bit(i);
            }
            if b.live(i, y.side) {
                sources |= bit(i);
            }
        }
        if sources.count_ones() < 2 {
            return 0;
        }
        let rear = self.reach.rear(map, y, foes, sources);
        if rear == sources {
            return rear;
        }
        let (regions, targets) = self.reach.regions(map, b, sources, occupied, foes);
        // The only way to lose one's own hub on this turn is a
        // failed attack launched from it. Adjacent enemy stacks can
        // only shrink or disappear. Preserve one guaranteed anchor.
        let stable = bits(map.hubs & b.power).any(|i| {
            b.a[i] * y.side > 0
                && (!b.live(i, y.side) || !map.adj[i].iter().any(|&j| b.a[j] * y.side < 0))
        });
        if !stable {
            return 0;
        }
        regions
            .iter()
            .filter(|&&m| m & targets == 0)
            .fold(rear, |s, m| s | (m & sources))
    }

    pub(super) fn separate(&mut self, x: &State, own: u128, end: f64) -> Option<f64> {
        let map = self.map.as_ref().unwrap();
        let cash = x.funds[x.actor()];
        if cash > 8 || own.count_ones() < 2 {
            return None;
        }
        let mut y = *x;
        y.handoff(map);
        let b = &y.b;
        let sources = (0..N)
            .filter(|&i| b.live(i, y.side))
            .fold(0, |m, i| m | bit(i));
        if sources.count_ones() < 2 {
            return None;
        }
        // The attacker has a stationary powered anchor. At least one
        // defender anchor survives even without extra purchases. Thus
        // neither elimination nor buying capacity can couple the zones.
        if !bits(map.hubs & b.power).any(|i| b.a[i] == y.side)
            || !bits(map.hubs & own).any(|i| {
                map.adj[i]
                    .iter()
                    .filter(|&&j| sources & bit(j) != 0)
                    .map(|&j| b.a[j].abs() - b.p(j))
                    .sum::<i32>()
                    < b.a[i].abs()
            })
        {
            return None;
        }
        let occupied = (0..N).filter(|&i| b.a[i] != 0).fold(0, |m, i| m | bit(i));
        let foes = bits(occupied)
            .filter(|&i| b.a[i] * x.side > 0)
            .fold(0, |m, i| m | bit(i));
        let (regions, targets) = self.reach.regions(map, b, sources, occupied, foes);
        if regions.iter().filter(|&&m| m & targets != 0).count() < 2 {
            return None;
        }
        let (_, caps, _) = self.reach.purchases(map, x, own);
        // When the projected local tables are large a joint alpha-beta
        // search is cheaper. This dispatch never truncates a sector.
        for &cells in &regions {
            if cells & targets == 0 {
                continue;
            }
            let force = bits(cells & sources)
                .map(|i| b.a[i].abs() - b.p(i))
                .sum::<i32>();
            let choices =
                bits(cells & own).fold(1usize, |m, i| m.saturating_mul(caps[i].min(cash) + 1));
            if force > 5 || choices.saturating_mul(3usize.pow(force as u32)) > 110 {
                return None;
            }
        }
        let mut sectors = Vec::new();
        let mut work = 4096;
        for cells in regions {
            let mut sector = vec![Vec::new(); cash + 1];
            if cells & targets == 0 {
                // Without combat a move cannot improve final material.
                let p = Pair::count(b, cells, x.side);
                for (n, row) in sector.iter_mut().enumerate() {
                    if n == 0 || cells & own != 0 {
                        row.push(vec![Pair(p.0 + n as i64, p.1)]);
                    }
                }
            } else {
                let mut initial = *b;
                for i in bits(occupied & !cells) {
                    initial.a[i] = 0;
                }
                initial.power &= cells;
                let key = (cells, initial, x.side, cash);
                if let Some(saved) = self.tables.entries.get(&key) {
                    sectors.push(Rc::clone(saved));
                    self.local_hits += 1;
                    continue;
                }
                let mut local = Local {
                    map,
                    cells,
                    side: x.side,
                    end,
                    work: &mut work,
                    caps: &caps,
                };
                local.distribute(&mut initial, own & cells, 0, false, &mut sector)?;
                let rows = sector.iter().flatten().map(Vec::len).sum::<usize>();
                let table = Rc::new(sector);
                if self.tables.rows + rows > 65536 || self.tables.entries.len() >= 512 {
                    self.tables = Tables::default();
                }
                self.tables.rows += rows;
                self.tables.entries.insert(key, Rc::clone(&table));
                sectors.push(table);
                continue;
            }
            sectors.push(Rc::new(sector));
        }
        let score = combine(&sectors, cash, y.funds[y.actor()] as i64, end)?;
        self.sectors += 1;
        Some(x.side as f64 * score)
    }
}
