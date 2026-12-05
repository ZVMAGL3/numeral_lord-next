import type { CellId } from "@numeral-lord/game-core";

interface BoardCellBadgeContent {
  readonly cellId: CellId;
  readonly text: string;
  readonly color: string;
}

export type BoardCellBadge = BoardCellBadgeContent & (
  | { readonly kind: "trail" }
  | { readonly kind: "mark"; readonly active: boolean }
);
