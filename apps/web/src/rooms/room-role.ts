import type { LobbyRolePayload } from "@numeral-lord/game-core";

/** Only a private, explicit controller role grants a local gameplay identity. */
export function getControlledPlayerId(
  role: Pick<LobbyRolePayload, "canControl" | "playerId"> | null
): string | null {
  return role?.canControl === true ? role.playerId ?? null : null;
}
