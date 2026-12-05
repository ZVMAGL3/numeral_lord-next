import type { CellId, PlayerId, UnitId } from "@numeral-lord/game-core";

export const REPLAY_CELL_MARK_MAX_LENGTH = 4;
const markSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type ReplayCellMarkKind = "focus" | "opportunity" | "risk" | "tag";

export interface ReplayCellMark {
  readonly cellId: CellId;
  readonly text: string;
  readonly kind: ReplayCellMarkKind;
}

export interface ReplayActionMarkTarget {
  readonly fromCellId: CellId;
  readonly toCellId: CellId;
  readonly action: "move-unit" | "attack-unit";
}

export interface ReplayActionMark extends ReplayActionMarkTarget {
  readonly text: string;
  readonly kind: ReplayCellMarkKind;
}

export function replayActionMarkKey({ fromCellId, toCellId, action }: ReplayActionMarkTarget): string {
  return `${fromCellId}:${toCellId}:${action}`;
}

export function isReplayCellMarkKind(value: unknown): value is ReplayCellMarkKind {
  return value === "focus" || value === "opportunity" || value === "risk" || value === "tag";
}

export function normalizeReplayCellMarkText(text: string): string {
  const content = text.trim().normalize("NFC");
  if (content.length > 64 || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(content)
    || [...markSegmenter.segment(content)].length > REPLAY_CELL_MARK_MAX_LENGTH) {
    throw new Error(`棋盘标记最多可用 ${REPLAY_CELL_MARK_MAX_LENGTH} 个字符。`);
  }
  return content;
}

export interface ReplayTrailStep {
  readonly nodeId: string;
  readonly step: number;
  readonly actorId: PlayerId;
  readonly unitId: UnitId;
  readonly from: CellId;
  readonly to: CellId;
  readonly kind: "arrival" | "target";
  readonly arrivalUnitId?: UnitId;
}

export interface ReplayTrailCell extends Pick<ReplayTrailStep, "nodeId" | "step" | "actorId" | "unitId"> {
  readonly cellId: CellId;
  readonly kind: ReplayTrailStep["kind"] | "departure";
}

export function getReplayTrail(
  steps: readonly ReplayTrailStep[], { playerId, unitId }: { playerId?: PlayerId; unitId?: UnitId } = {}
): readonly ReplayTrailCell[] {
  const cells = new Map<CellId, ReplayTrailCell>();
  let tracedUnitId = unitId;
  for (let index = steps.length - 1; index >= 0; index--) {
    const { actorId, unitId: stepUnitId, arrivalUnitId, from, to, nodeId, step, kind } = steps[index]!;
    if (playerId && actorId !== playerId) continue;
    if (tracedUnitId && stepUnitId !== tracedUnitId && arrivalUnitId !== tracedUnitId) continue;
    const info = { nodeId, step, actorId, unitId: stepUnitId };
    // When a unit leaves a garrison behind, that remainder did not arrive at the destination.
    if (!tracedUnitId || tracedUnitId !== stepUnitId || !arrivalUnitId || arrivalUnitId === stepUnitId) {
      if (!cells.has(to)) cells.set(to, { ...info, cellId: to, kind });
    }
    if (!cells.has(from)) cells.set(from, { ...info, cellId: from, kind: "departure" });
    if (tracedUnitId && arrivalUnitId === tracedUnitId) tracedUnitId = stepUnitId;
  }
  return [...cells.values()].reverse();
}
