import { describe, expect, it } from "vitest";
import { formatHexNotation, formatNotationCell, parseHexNotation, type HexNotation } from "./hex-notation.js";
import { getHexNeighbour, HEX_DIRECTIONS } from "./hex.js";

describe("hex notation", () => {
  it.each([1, 2])("round-trips all six directions from zero-based row %i", (row) => {
    const from = { column: 1, row };
    const symbols = ["↖", "↗", "→", "↘", "↙", "←"];
    for (const [index, direction] of HEX_DIRECTIONS.entries()) {
      const to = getHexNeighbour(from, direction);
      for (const type of ["move-unit", "attack-unit"] as const) {
        const move = { type, from, to } satisfies HexNotation;
        const token = `B${row + 1}${type === "attack-unit" ? "×" : ""}${symbols[index]}`;
        expect(formatHexNotation(move)).toBe(token);
        expect(parseHexNotation(token)).toEqual(move);
      }
    }
  });

  it("uses the exact destination for long moves or attacks and handles multi-letter columns", () => {
    const from = { column: 26, row: 11 };
    const to = { column: 3, row: 4 };
    expect(formatNotationCell(from)).toBe("AA12");
    expect(formatHexNotation({ type: "move-unit", from, to })).toBe("AA12→D5");
    expect(formatHexNotation({ type: "attack-unit", from, to })).toBe("AA12×D5");
    expect(parseHexNotation("AA12→D5")).toEqual({ type: "move-unit", from, to });
    expect(parseHexNotation("AA12×D5")).toEqual({ type: "attack-unit", from, to });
    const largeCell = { column: Number.MAX_SAFE_INTEGER, row: Number.MAX_SAFE_INTEGER };
    const largeMove = { type: "move-unit", from, to: largeCell } as const;
    expect(parseHexNotation(formatHexNotation(largeMove))).toEqual(largeMove);
  });

  it("normalizes allocations and gives each phase ending a distinct token", () => {
    const left = { column: 1, row: 1 };
    const right = { column: 5, row: 2 };
    const expected = { type: "reinforce-unit", allocations: [{ cell: left, points: 2 }, { cell: right, points: 1 }] };
    const repeated = [{ cell: right, points: 1 }, { cell: left, points: 1 }, { cell: left, points: 1 }];
    expect(formatHexNotation({ type: "reinforce-unit", allocations: repeated })).toBe("B2+2·F3+1");
    expect(parseHexNotation("F3+1·B2+1·B2+1")).toEqual(expected);
    expect(parseHexNotation(formatHexNotation({ type: "end-action-phase" }))).toEqual({ type: "end-action-phase" });
    expect(parseHexNotation(formatHexNotation({ type: "end-reinforcement-phase" }))).toEqual({ type: "end-reinforcement-phase" });
    expect(parseHexNotation(" 行毕 ")).toEqual({ type: "end-action-phase" });
    expect(parseHexNotation("点毕")).toEqual({ type: "end-reinforcement-phase" });
  });

  it("rejects malformed, impossible, or unsafe tokens", () => {
    for (const input of ["", "40→", "A1↖", "A1←", "B02↘", "B0→", "B2→B2", "B2×B2", "B2→+1", "B2+0",
      "B2+1·", "B2+9007199254740991·B2+1", "A9007199254740993→B2", "ZZZZZZZZZZZZZZZ1→A1"]) {
      expect(parseHexNotation(input), input).toBeNull();
    }
  });
});
