import type { CellId } from "@numeral-lord/game-core";

export interface BoardCellBadge {
  readonly cellId: CellId;
  readonly text: string;
  readonly color: string;
  readonly corner: "left" | "right";
}
