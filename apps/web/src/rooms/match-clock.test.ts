import { DEFAULT_LOBBY_SETTINGS } from "@numeral-lord/game-core";
import { describe, expect, it } from "vitest";
import { remainingClockTimes, type MatchClockSnapshot } from "./match-clock";

const settings = { ...DEFAULT_LOBBY_SETTINGS, turnTimeSeconds: 10, matchTimeMinutes: 1 };
const clock: MatchClockSnapshot = {
  bankRemainingMsByPlayer: { "player-1": 5_000 },
  activePlayerId: "player-1",
  activeSinceEpochMs: 1_000,
  actionDeadlineEpochMs: 11_000,
  reinforcementDeadlineEpochMs: null,
  overtimeTurn: false
};

describe("match clock display", () => {
  it("caps a ten-second step at the active player's five remaining seconds", () => {
    expect(remainingClockTimes(clock, "action", settings, 1_000)).toEqual({ matchSeconds: 5, stepSeconds: 5, overtimeSeconds: null });
    expect(remainingClockTimes(clock, "action", settings, 5_001)).toMatchObject({ matchSeconds: 1, stepSeconds: 1 });
    expect(remainingClockTimes(clock, "action", settings, 6_000)).toMatchObject({ matchSeconds: 0, stepSeconds: 0 });
  });

  it("caps reinforcement grace and steps with no separate deadline at the remaining match time", () => {
    expect(remainingClockTimes({ ...clock, reinforcementDeadlineEpochMs: 7_000 }, "reinforcement", settings, 5_000))
      .toMatchObject({ matchSeconds: 1, stepSeconds: 1 });
    expect(remainingClockTimes({ ...clock, actionDeadlineEpochMs: null }, "action", { ...settings, turnTimeSeconds: 0 }, 1_000))
      .toMatchObject({ matchSeconds: 5, stepSeconds: 5 });
  });

  it("uses the step deadline with an unlimited match and ignores ticks before the snapshot", () => {
    expect(remainingClockTimes(clock, "action", { ...settings, matchTimeMinutes: 0 }, 990))
      .toMatchObject({ matchSeconds: null, stepSeconds: 10 });
    expect(remainingClockTimes({ ...clock, actionDeadlineEpochMs: null }, "action", { ...settings, matchTimeMinutes: 0, turnTimeSeconds: 0 }, 1_000))
      .toMatchObject({ matchSeconds: null, stepSeconds: null });
  });

  it("shows the existing overtime allowance separately from the exhausted clocks", () => {
    const overtime = { ...clock, bankRemainingMsByPlayer: { "player-1": 0 }, actionDeadlineEpochMs: 3_000, overtimeTurn: true };
    expect(remainingClockTimes(overtime, "action", settings, 1_000)).toEqual({ matchSeconds: 0, stepSeconds: 0, overtimeSeconds: 2 });
  });
});
