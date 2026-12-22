import {
  formatHexNotation, formatNotationCell, fromCellId, toCellId, type CellId, type HexCoordinate
} from "@numeral-lord/game-core";
import type { ReplayIntent } from "./replay-tree";
import { formatReplayCell, formatReinforcementVector, type ReplayReinforcementVector } from "./replay-reinforcement-vector";

function notationCoordinate(id?: CellId): HexCoordinate | undefined {
  if (!id) return undefined;
  try {
    const coordinate = fromCellId(id);
    return toCellId(coordinate) === id && Number.isSafeInteger(coordinate.row)
      && Number.isSafeInteger(coordinate.column) ? coordinate : undefined;
  } catch {
    return undefined;
  }
}

export function describeReplayMove(
  intent: ReplayIntent | null, sourceCellId?: CellId, allocation?: ReplayReinforcementVector
): { readonly token: string; readonly text: string; readonly description: string } {
  if (intent?.type === "surrender") return { token: "投降", text: "投降", description: "投降出局" };
  if (!intent) return { token: "开局", text: "开局", description: "初始局面" };

  if (intent.type === "move-unit" || intent.type === "attack-unit") {
    const target = intent.type === "move-unit" ? intent.destinationId : intent.targetId;
    const from = notationCoordinate(sourceCellId);
    const to = notationCoordinate(target);
    const operation = intent.type === "move-unit" ? "移动到" : "攻击";
    const symbol = intent.type === "move-unit" ? "→" : "×";
    const text = from && to && sourceCellId !== target
      ? formatHexNotation({ type: intent.type, from, to })
      : to ? `${symbol}${formatNotationCell(to)}` : symbol;
    const description = `${sourceCellId ? `${formatReplayCell(sourceCellId)} ` : ""}${operation} ${formatReplayCell(target)}`;
    return { token: text, text, description };
  }

  if (intent.type === "reinforce-unit") {
    const entries = allocation ?? (sourceCellId ? [{ cellId: sourceCellId, points: 1 }] : []);
    const total = entries.length ? entries.reduce((sum, entry) => sum + entry.points, 0) : 1;
    const placements = entries.flatMap((entry) => {
      const cell = "cellId" in entry ? notationCoordinate(entry.cellId) : undefined;
      return cell ? [{ cell, points: entry.points }] : [];
    });
    const text = placements.length && placements.length === entries.length
      ? formatHexNotation({ type: "reinforce-unit", allocations: placements })
      : `+${total}`;
    const token = entries.length > 1 ? `+${total}…` : text;
    const description = entries.length ? formatReinforcementVector(entries) : "加 1 点";
    return { token, text, description };
  }

  const text = formatHexNotation(intent);
  return { token: text, text, description: intent.type === "end-action-phase" ? "结束行动" : "结束加点" };
}
