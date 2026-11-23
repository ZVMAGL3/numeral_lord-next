import { describe, expect, it } from "vitest";
import { getControlledPlayerId } from "./room-role.js";

describe("current room role", () => {
  it("grants a gameplay identity to the controller with an assigned seat", () => {
    expect(getControlledPlayerId({
      canControl: true,
      playerId: "player-2"
    })).toBe("player-2");
  });

  it("does not grant gameplay identity to another connection for the seated account", () => {
    expect(getControlledPlayerId({
      canControl: false,
      playerId: "player-2"
    })).toBeNull();
  });

  it("waits for the role and seat before granting a gameplay identity", () => {
    expect(getControlledPlayerId(null)).toBeNull();
    expect(getControlledPlayerId({ canControl: true })).toBeNull();
  });
});
