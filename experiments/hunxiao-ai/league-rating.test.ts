import assert from "node:assert/strict";
import { test } from "node:test";
import { compareChallenger, rateLeague, type LeagueGame } from "./league-rating.js";

function game(map: string, opening: number, first: string, second: string, outcome: LeagueGame["outcome"]): LeagueGame {
  return { map, opening, first, second, outcome, actions: 80, round: 5 };
}

function pair(
  map: string, opening: number, challengerFirst: LeagueGame["outcome"], challengerSecond: LeagueGame["outcome"]
): LeagueGame[] {
  return [game(map, opening, "candidate", "champion", challengerFirst), game(map, opening, "champion", "candidate", challengerSecond)];
}

const maps = ["crossroads", "hunxiao", "strait"];

test("identifies first-seat bias without awarding it to either policy", () => {
  const games = maps.flatMap((map) => Array.from({ length: 6 }, (_, opening) => pair(map, opening, "first", "first")).flat());
  const { ratings, maps: seatBias } = rateLeague(games, "champion");
  assert.deepEqual(ratings.map(({ id, elo }) => [id, elo]), [["candidate", 1500], ["champion", 1500]]);
  assert.ok(seatBias.every(({ firstSeatElo }) => firstSeatElo !== null && firstSeatElo > 0));
  const comparison = compareChallenger(games, "candidate", "champion");
  assert.equal(comparison.score, 0.5);
  assert.equal(comparison.oneSidedP, 1);
  assert.equal(comparison.promote, false);
});

test("leaves disconnected and cutoff-only policies unrated", () => {
  const games = [
    ...pair("hunxiao", 0, "first", "second"),
    game("hunxiao", 1, "third", "fourth", "first"),
    game("hunxiao", 2, "candidate", "fifth", "cutoff")
  ];
  const report = rateLeague(games, "champion");
  assert.deepEqual(report, rateLeague(games.toReversed(), "champion"));
  const candidate = report.ratings.find(({ id }) => id === "candidate")!;
  assert.ok(candidate.elo !== null && candidate.elo > 1500);
  assert.equal(candidate.ratedGames, 2);
  assert.equal(candidate.cutoffs, 1);
  assert.deepEqual(report.ratings.filter(({ elo }) => elo === null).map(({ id }) => id), ["fifth", "fourth", "third"]);
});

test("counts cutoff pairs as incomplete and does not reward missing seats", () => {
  const games = maps.flatMap((map) => Array.from({ length: 4 }, (_, opening) => pair(map, opening, "first", "cutoff")).flat());
  const comparison = compareChallenger(games, "candidate", "champion");
  assert.equal(comparison.wins, 12);
  assert.equal(comparison.cutoffs, 12);
  assert.equal(comparison.draws, 0);
  assert.equal(comparison.completePairs, 0);
  assert.equal(comparison.incompletePairs, 12);
  assert.equal(comparison.score, null);
  assert.equal(comparison.promote, false);
});

test("requires a large enough balanced sample before promoting", () => {
  const games = maps.flatMap((map) => Array.from({ length: 4 }, (_, opening) => pair(map, opening, "first", "second")).flat());
  const comparison = compareChallenger(games, "candidate", "champion");
  assert.equal(comparison.completePairs, 12);
  assert.equal(comparison.wonPairs, 12);
  assert.ok(comparison.oneSidedP !== null && Math.abs(comparison.oneSidedP - 1 / 4096) < 1e-12);
  assert.equal(comparison.promote, true);
  assert.equal(compareChallenger(games.slice(0, 18), "candidate", "champion").promote, false);
  assert.equal(compareChallenger(games.flatMap((result) => [result, result]), "candidate", "champion").promote, false);
});

test("rejects consistent regression on one map despite an overall winning score", () => {
  const games = [
    ...maps.slice(0, 2).flatMap((map) => Array.from({ length: 12 }, (_, opening) => pair(map, opening, "first", "second")).flat()),
    ...pair("strait", 0, "second", "first"),
    ...pair("strait", 1, "draw", "draw")
  ];
  const comparison = compareChallenger(games, "candidate", "champion");
  assert.ok(comparison.oneSidedP !== null && comparison.oneSidedP < 0.05);
  assert.equal(comparison.maps.find(({ map }) => map === "strait")?.score, 0.25);
  assert.equal(comparison.promote, false);
});
