import type { CellId, PlayerId, TeamId } from "@numeral-lord/game-core";
import { describe, expect, it } from "vitest";
import { mergeMatchHistoryRecords, type MatchHistoryCommand, type MatchHistoryRecord } from "./match-history.js";

const playerId = "player-1" as PlayerId;

function command(expectedSequence: number, commandId = `command-${expectedSequence}`): MatchHistoryCommand {
  return { type: "end-action-phase", actorId: playerId, commandId, expectedSequence };
}

function match(sequence: number, commands: readonly MatchHistoryCommand[]): MatchHistoryRecord {
  return {
    id: "match-1", version: 1, mode: "pvp", mapName: "测试地图", mapCode: "{}", playerId,
    startedAt: 123, round: 1, initialSequence: 1, sequence, phase: "action", winners: [],
    complete: false, friendlyFire: false, roomModSettings: {}, commands
  };
}

describe("mergeMatchHistoryRecords", () => {
  it("fills gaps from another tab without regressing the round or losing the finish", () => {
    const newest: MatchHistoryRecord = {
      ...match(5, [command(3), command(4)]), round: 2, phase: "finished", winners: ["team-1" as TeamId]
    };
    const earlier = match(4, [command(1), command(2), command(3)]);
    expect(mergeMatchHistoryRecords(newest, earlier)).toMatchObject({
      sequence: 5, round: 2, phase: "finished", winners: newest.winners,
      commands: [command(1), command(2), command(3), command(4)], complete: true
    });
  });

  it("retains richer source-cell information without recording an overlapping command twice", () => {
    const enriched = { ...command(1), sourceCellId: "1,2" as CellId };
    const latest = match(3, [command(1), command(2)]);
    expect(mergeMatchHistoryRecords(match(2, [enriched]), latest).commands).toEqual([enriched, command(2)]);
  });

  it("preserves the preferred branch and excludes competing commands after a divergence", () => {
    const current = match(7, [command(2, "accepted"), command(5), command(6)]);
    const conflicting = match(5, [command(1), command(2, "discarded"), command(3), command(4)]);
    expect(mergeMatchHistoryRecords(conflicting, current)).toMatchObject({
      sequence: 7,
      commands: [command(1), command(2, "accepted"), command(5), command(6)],
      complete: false
    });
  });

  it("does not let duplicate or out-of-range commands fill a gap", () => {
    const record = match(4, [command(0), command(1), command(1), command(3), command(4)]);
    expect(mergeMatchHistoryRecords(undefined, record)).toMatchObject({ commands: [command(1), command(3)], complete: false });
  });

  it("never restores replaced commands from an older relay revision", () => {
    const stale: MatchHistoryRecord = {
      ...match(6, [command(1), command(2), command(3), command(4), command(5)]), historyRevision: 1
    };
    const correction: MatchHistoryRecord = {
      ...match(4, [command(3, "accepted")]), historyRevision: 2, historyReplaceFrom: 2
    };
    const corrected = mergeMatchHistoryRecords(stale, correction);
    expect(corrected).toMatchObject({
      sequence: 4, historyRevision: 2, historyReplaceFrom: 2, commands: [command(1), command(3, "accepted")], complete: false
    });
    expect(mergeMatchHistoryRecords(corrected, stale)).toEqual(corrected);
  });
});
