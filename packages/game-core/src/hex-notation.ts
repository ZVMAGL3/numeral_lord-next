import { getHexNeighbour, HEX_DIRECTIONS, toCellId, type HexDirection } from "./hex.js";
import type { HexCoordinate } from "./state.js";

interface HexAllocation {
  readonly cell: HexCoordinate;
  readonly points: number;
}

/** Player-readable notation points to cells. Board rules still interpret the action. */
export type HexNotation =
  | { readonly type: "move-unit" | "attack-unit"; readonly from: HexCoordinate; readonly to: HexCoordinate }
  | { readonly type: "reinforce-unit"; readonly allocations: readonly HexAllocation[] }
  | { readonly type: "end-action-phase" | "end-reinforcement-phase" };

const directionSymbols: Readonly<Record<HexDirection, string>> = {
  northWest: "↖", northEast: "↗", east: "→", southEast: "↘", southWest: "↙", west: "←"
};
const lastOrdinal = BigInt(Number.MAX_SAFE_INTEGER) + 1n;

function isCoordinateIndex(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isCoordinate({ column, row }: HexCoordinate): boolean {
  return isCoordinateIndex(column) && isCoordinateIndex(row);
}

function sameCell(first: HexCoordinate, second: HexCoordinate): boolean {
  return first.column === second.column && first.row === second.row;
}

/** Turns the zero-based board column into A, B, …, Z, AA, … . */
export function formatNotationColumn(column: number): string {
  if (!isCoordinateIndex(column)) throw new RangeError("Invalid notation column.");
  let index = BigInt(column);
  let label = "";
  while (index >= 0n) {
    label = String.fromCharCode(65 + Number(index % 26n)) + label;
    index = index / 26n - 1n;
  }
  return label;
}

export function formatNotationCell({ column, row }: HexCoordinate): string {
  if (!isCoordinateIndex(row)) throw new RangeError("Invalid notation row.");
  return `${formatNotationColumn(column)}${BigInt(row) + 1n}`;
}

function parseNotationCell(text: string): HexCoordinate | null {
  const match = /^([A-Z]+)([1-9][0-9]*)$/u.exec(text);
  if (!match) return null;
  const letters = match[1]!;
  const digits = match[2]!;
  if (digits.length > 16) return null;
  const rowOrdinal = BigInt(digits);
  if (rowOrdinal > lastOrdinal) return null;
  let columnOrdinal = 0n;
  for (const letter of letters) {
    columnOrdinal = columnOrdinal * 26n + BigInt(letter.charCodeAt(0) - 64);
    if (columnOrdinal > lastOrdinal) return null;
  }
  return { column: Number(columnOrdinal - 1n), row: Number(rowOrdinal - 1n) };
}

function normalizeAllocations(allocations: readonly HexAllocation[]): HexAllocation[] | null {
  const byCell = new Map<string, HexAllocation>();
  if (allocations.length === 0) return null;
  for (const { cell, points } of allocations) {
    if (!isCoordinate(cell) || !Number.isSafeInteger(points) || points < 1) return null;
    const key = toCellId(cell);
    const total = (byCell.get(key)?.points ?? 0) + points;
    if (!Number.isSafeInteger(total)) return null;
    byCell.set(key, { cell, points: total });
  }
  return [...byCell.values()].sort((left, right) => left.cell.row - right.cell.row || left.cell.column - right.cell.column);
}

export function formatHexNotation(notation: HexNotation): string {
  switch (notation.type) {
    case "end-action-phase": return "行毕";
    case "end-reinforcement-phase": return "点毕";
    case "reinforce-unit": {
      const allocations = normalizeAllocations(notation.allocations);
      if (!allocations) throw new RangeError("Invalid notation allocation.");
      return allocations.map(({ cell, points }) => `${formatNotationCell(cell)}+${points}`).join("·");
    }
    case "move-unit":
    case "attack-unit": {
      const { from, to } = notation;
      if (!isCoordinate(from) || !isCoordinate(to) || sameCell(from, to)) throw new RangeError("Invalid notation move.");
      const origin = formatNotationCell(from);
      const direction = HEX_DIRECTIONS.find((value) => sameCell(getHexNeighbour(from, value), to));
      const attack = notation.type === "attack-unit";
      if (direction) return `${origin}${attack ? "×" : ""}${directionSymbols[direction]}`;
      return `${origin}${attack ? "×" : "→"}${formatNotationCell(to)}`;
    }
  }
}

function parseAllocations(text: string): HexNotation | null {
  const items: HexAllocation[] = [];
  for (const part of text.split("·")) {
    const match = /^([A-Z]+[1-9][0-9]*)\+([1-9][0-9]*)$/u.exec(part);
    if (!match) return null;
    const cell = parseNotationCell(match[1]!);
    const points = Number(match[2]);
    if (!cell || !Number.isSafeInteger(points)) return null;
    items.push({ cell, points });
  }
  const allocations = normalizeAllocations(items);
  return allocations ? { type: "reinforce-unit", allocations } : null;
}

export function parseHexNotation(text: string): HexNotation | null {
  const code = text.trim();
  if (code === "行毕") return { type: "end-action-phase" };
  if (code === "点毕") return { type: "end-reinforcement-phase" };
  if (code.includes("+")) return parseAllocations(code);

  const adjacent = /^([A-Z]+[1-9][0-9]*)(×?)([↖↗→↘↙←])$/u.exec(code);
  if (adjacent) {
    const from = parseNotationCell(adjacent[1]!);
    const direction = HEX_DIRECTIONS.find((value) => directionSymbols[value] === adjacent[3]);
    if (!from || !direction) return null;
    const to = getHexNeighbour(from, direction);
    return isCoordinate(to) ? { type: adjacent[2] ? "attack-unit" : "move-unit", from, to } : null;
  }

  const explicit = /^([A-Z]+[1-9][0-9]*)([→×])([A-Z]+[1-9][0-9]*)$/u.exec(code);
  if (!explicit) return null;
  const from = parseNotationCell(explicit[1]!);
  const to = parseNotationCell(explicit[3]!);
  if (!from || !to || sameCell(from, to)) return null;
  return { type: explicit[2] === "×" ? "attack-unit" : "move-unit", from, to };
}
