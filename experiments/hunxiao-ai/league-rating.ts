export interface LeagueGame {
  readonly map: string;
  readonly opening: number;
  readonly first: string;
  readonly second: string;
  readonly outcome: "first" | "second" | "draw" | "cutoff";
  readonly actions: number;
  readonly round: number;
}

interface OutcomeCounts {
  readonly wins: number;
  readonly losses: number;
  readonly draws: number;
  readonly cutoffs: number;
}

export interface LeagueRating extends OutcomeCounts {
  readonly id: string;
  readonly elo: number | null;
  readonly ratedGames: number;
  readonly maps: readonly (OutcomeCounts & { readonly map: string })[];
}

export interface LeagueMapRating {
  readonly map: string;
  readonly firstSeatElo: number | null;
  readonly firstWins: number;
  readonly secondWins: number;
  readonly draws: number;
  readonly cutoffs: number;
}

export interface LeagueRatings {
  readonly anchorId: string;
  readonly ratings: readonly LeagueRating[];
  readonly maps: readonly LeagueMapRating[];
}

type Counts = { -readonly [P in keyof OutcomeCounts]: OutcomeCounts[P] };

interface Parameter {
  value: number;
  gradient: number;
  curvature: number;
}

const ANCHOR_ELO = 1500;
const ELO_PER_LOG_ODDS = 400 / Math.log(10);
const REGULARIZATION = 0.5;

function newCounts(): Counts {
  return { wins: 0, losses: 0, draws: 0, cutoffs: 0 };
}

function outcomeScore(game: LeagueGame, player: string): number | null {
  if (game.outcome === "cutoff") return null;
  if (game.outcome === "draw") return 0.5;
  return game[game.outcome] === player ? 1 : 0;
}

function countOutcome(counts: Counts, score: number | null): void {
  if (score === null) counts.cutoffs++;
  else if (score === 0.5) counts.draws++;
  else if (score === 1) counts.wins++;
  else counts.losses++;
}

function newParameter(): Parameter {
  return { value: 0, gradient: 0, curvature: 0 };
}

/** Fit win log-odds from both player ratings and each map's first-seat advantage. */
export function rateLeague(games: readonly LeagueGame[], anchorId: string): LeagueRatings {
  const ids = [...new Set([anchorId, ...games.flatMap(({ first, second }) => [first, second])])].sort();
  const maps = [...new Set(games.map(({ map }) => map))].sort();
  const opponents = new Map(ids.map((id) => [id, new Set<string>()]));
  const settled = games.filter(({ outcome }) => outcome !== "cutoff").sort((left, right) =>
    left.map.localeCompare(right.map) || left.opening - right.opening
      || left.first.localeCompare(right.first) || left.second.localeCompare(right.second)
      || left.outcome.localeCompare(right.outcome));
  for (const { first, second } of settled) {
    opponents.get(first)!.add(second);
    opponents.get(second)!.add(first);
  }

  // Ratings are only comparable along a chain of settled games to the anchor.
  const connected = new Set([anchorId]);
  for (const player of connected) {
    for (const opponent of opponents.get(player)!) connected.add(opponent);
  }
  const players = new Map([...connected].map((id) => [id, newParameter()]));
  const anchor = players.get(anchorId)!;
  const ratedGames = settled.filter(({ first, second }) => connected.has(first) && connected.has(second));
  const mapParameters = new Map([...new Set(ratedGames.map(({ map }) => map))].map((map) => [map, newParameter()]));
  const variableParameters = [...players.values(), ...mapParameters.values()].filter((parameter) => parameter !== anchor);
  const observations = ratedGames.map((game) => ({
    first: players.get(game.first)!,
    second: players.get(game.second)!,
    bias: mapParameters.get(game.map)!,
    score: outcomeScore(game, game.first)!
  }));

  // A zero-centered penalty keeps sparse and undefeated records finite.
  for (let iteration = 0; iteration < 300 && variableParameters.length; iteration++) {
    for (const parameter of variableParameters) {
      parameter.gradient = -REGULARIZATION * parameter.value;
      parameter.curvature = REGULARIZATION;
    }
    for (const { first, second, bias, score } of observations) {
      const expected = 1 / (1 + Math.exp(second.value - first.value - bias.value));
      const residual = score - expected;
      const curvature = expected * (1 - expected);
      bias.gradient += residual;
      bias.curvature += curvature;
      if (first !== second) {
        if (first !== anchor) {
          first.gradient += residual;
          first.curvature += curvature;
        }
        if (second !== anchor) {
          second.gradient -= residual;
          second.curvature += curvature;
        }
      }
    }
    let largestUpdate = 0;
    for (const parameter of variableParameters) {
      const update = Math.max(-1, Math.min(1, parameter.gradient / parameter.curvature)) * 0.4;
      parameter.value += update;
      largestUpdate = Math.max(largestUpdate, Math.abs(update));
    }
    if (largestUpdate < 1e-8) break;
  }

  const totals = new Map(ids.map((id) => [id, newCounts()]));
  const perPlayerMap = new Map(ids.map((id) => [id, new Map<string, Counts>()]));
  const mapTotals = new Map(maps.map((map) => [map, newCounts()]));
  for (const game of games) {
    countOutcome(mapTotals.get(game.map)!, game.outcome === "cutoff" ? null
      : game.outcome === "draw" ? 0.5 : game.outcome === "first" ? 1 : 0);
    // A mirror game informs seat balance without scoring a policy against itself.
    if (game.first === game.second) continue;
    for (const id of [game.first, game.second]) {
      const score = outcomeScore(game, id);
      countOutcome(totals.get(id)!, score);
      const playerMaps = perPlayerMap.get(id)!;
      const counts = playerMaps.get(game.map) ?? newCounts();
      countOutcome(counts, score);
      playerMaps.set(game.map, counts);
    }
  }
  const ratings: LeagueRating[] = ids.map((id) => {
    const parameter = players.get(id);
    const counts = totals.get(id)!;
    return {
      id,
      elo: parameter ? Math.round(ANCHOR_ELO + parameter.value * ELO_PER_LOG_ODDS) : null,
      ratedGames: parameter ? counts.wins + counts.losses + counts.draws : 0,
      ...counts,
      maps: [...perPlayerMap.get(id)!].sort(([left], [right]) => left.localeCompare(right))
        .map(([map, counts]) => ({ map, ...counts }))
    };
  });
  ratings.sort((left, right) => (right.elo ?? -Infinity) - (left.elo ?? -Infinity) || left.id.localeCompare(right.id));
  return {
    anchorId,
    ratings,
    maps: maps.map((map) => {
      const { wins, losses, draws, cutoffs } = mapTotals.get(map)!;
      const bias = mapParameters.get(map);
      return { map, firstSeatElo: bias ? Math.round(bias.value * ELO_PER_LOG_ODDS) : null, firstWins: wins, secondWins: losses, draws, cutoffs };
    })
  };
}

export interface PromotionOptions {
  readonly minPairs?: number;
  readonly minMaps?: number;
  readonly minPairsPerMap?: number;
  readonly minScore?: number;
  readonly maxIncompleteFraction?: number;
  readonly maxP?: number;
}

interface PairAssessment {
  readonly totalPairs: number;
  readonly completePairs: number;
  readonly incompletePairs: number;
  readonly wonPairs: number;
  readonly lostPairs: number;
  readonly tiedPairs: number;
  /** Points per game across complete seat-swapped pairs only. */
  readonly score: number | null;
}

export interface ChallengerComparison extends OutcomeCounts, PairAssessment {
  readonly oneSidedP: number | null;
  readonly promote: boolean;
  readonly maps: readonly (PairAssessment & { readonly map: string })[];
}

interface OpeningPair {
  readonly first: (number | null)[];
  readonly second: (number | null)[];
}

function assessPairs(openings: readonly OpeningPair[]): PairAssessment {
  let completePairs = 0;
  let wonPairs = 0;
  let lostPairs = 0;
  let points = 0;
  for (const { first, second } of openings) {
    const [firstScore] = first;
    const [secondScore] = second;
    if (first.length !== 1 || second.length !== 1 || firstScore == null || secondScore == null) continue;
    const pairScore = firstScore + secondScore;
    completePairs++;
    points += pairScore;
    if (pairScore > 1) wonPairs++;
    else if (pairScore < 1) lostPairs++;
  }
  return {
    totalPairs: openings.length,
    completePairs,
    incompletePairs: openings.length - completePairs,
    wonPairs,
    lostPairs,
    tiedPairs: completePairs - wonPairs - lostPairs,
    score: completePairs ? points / (2 * completePairs) : null
  };
}

/** Scale the binomial masses at their mode to avoid overflow for large samples. */
function signTest(wins: number, losses: number): number {
  const trials = wins + losses;
  const mode = Math.floor(trials / 2);
  let total = 1;
  let tail = mode >= wins ? 1 : 0;
  let mass = 1;
  for (let index = mode; index < trials; index++) {
    mass *= (trials - index) / (index + 1);
    total += mass;
    if (index + 1 >= wins) tail += mass;
  }
  mass = 1;
  for (let index = mode; index > 0; index--) {
    mass *= index / (trials - index + 1);
    total += mass;
    if (index - 1 >= wins) tail += mass;
  }
  return tail / total;
}

/** A promotion requires evidence across complete, independently seeded opening pairs. */
export function compareChallenger(
  games: readonly LeagueGame[], challengerId: string, championId: string, options: PromotionOptions = {}
): ChallengerComparison {
  if (challengerId === championId) throw new Error("Challenger and champion must have different identities.");
  const counts = newCounts();
  const mapPairs = new Map<string, Map<number, OpeningPair>>();
  for (const game of games) {
    const challengerFirst = game.first === challengerId && game.second === championId;
    const challengerSecond = game.second === challengerId && game.first === championId;
    if (!challengerFirst && !challengerSecond) continue;
    const score = outcomeScore(game, challengerId);
    countOutcome(counts, score);
    const openings = mapPairs.get(game.map) ?? new Map<number, OpeningPair>();
    mapPairs.set(game.map, openings);
    const pair = openings.get(game.opening) ?? { first: [], second: [] };
    openings.set(game.opening, pair);
    (challengerFirst ? pair.first : pair.second).push(score);
  }
  const maps = [...mapPairs].sort(([left], [right]) => left.localeCompare(right))
    .map(([map, openings]) => ({ map, ...assessPairs([...openings.values()]) }));
  const paired = assessPairs([...mapPairs.values()].flatMap((openings) => [...openings.values()]));
  const oneSidedP = paired.completePairs ? signTest(paired.wonPairs, paired.lostPairs) : null;
  const promote = paired.completePairs >= (options.minPairs ?? 12)
    && maps.length >= (options.minMaps ?? 3)
    && maps.every((map) => map.completePairs >= (options.minPairsPerMap ?? 2) && (map.score ?? 0) >= 0.5)
    && (paired.score ?? 0) >= (options.minScore ?? 0.6)
    && paired.incompletePairs / paired.totalPairs <= (options.maxIncompleteFraction ?? 0.25)
    && oneSidedP !== null && oneSidedP <= (options.maxP ?? 0.05);
  return { ...counts, ...paired, oneSidedP, promote, maps };
}
