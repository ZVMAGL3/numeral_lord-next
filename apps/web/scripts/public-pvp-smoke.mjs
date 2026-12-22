import assert from "node:assert/strict";
import { Client } from "@colyseus/sdk";

const endpoint = process.env.PVP_SMOKE_ENDPOINT ?? "ws://39.107.250.161/numeral-lord-stage";
const checkReturnToLobby = process.env.PVP_SMOKE_CHECK_RESET === "1";
const checkMatchHistory = process.env.PVP_SMOKE_CHECK_HISTORY === "1";
const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const mapCode = JSON.stringify({
  version: 1,
  id: `public-smoke-${unique}`,
  name: "公网 PvP 冒烟测试",
  columns: 2,
  terrain: "PPPPPP",
  terrainLegend: { P: "core/plain" },
  requiredTerrainModIds: [],
  players: 2,
  soldiers: [[0, 1, 1], [5, 2, 1]],
  teams: [1, 2],
  matchConditionIds: ["core/last-team-standing"]
});
const accountName = `SmokeA-${unique.slice(-8)}`;
const alternateName = `  ${accountName.toLowerCase()}  `;
const desktop = { name: accountName, reconnectKey: `desktop-${unique}` };
const phone = { name: alternateName, reconnectKey: `phone-${unique}` };
const rooms = new Set();

function nextMessage(room, type, predicate = () => true, timeoutMs = 12_000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Timed out waiting for ${type} in room ${room.roomId}`));
    }, timeoutMs);
    const unsubscribe = room.onMessage(type, (payload) => {
      if (!predicate(payload)) return;
      clearTimeout(timeout);
      unsubscribe();
      resolve(payload);
    });
  });
}

function track(room) {
  rooms.add(room);
  room.onMessage("*", () => {});
  room.onLeave(() => { rooms.delete(room); });
  return room;
}

function synchronize(room) {
  const sync = Promise.all([nextMessage(room, "room-role"), nextMessage(room, "room-state")]);
  room.send("room-sync", {});
  return sync;
}

function phaseIntent(commandId) {
  return {
    parentCommandId: null,
    command: { type: "end-action-phase", commandId, expectedSequence: 1 }
  };
}

try {
  const host = track(await new Client(endpoint).create("pvp", { ...desktop, mapCode }));
  const [hostRole] = await synchronize(host);
  assert.equal(hostRole.canControl, true);
  assert.equal(hostRole.playerId, "player-1");

  const observer = track(await new Client(endpoint).joinById(host.roomId, phone));
  const [observerRole, observerState] = await synchronize(observer);
  assert.equal(observerRole.sessionId, observer.sessionId);
  assert.equal(observerRole.accountId, hostRole.accountId);
  assert.equal(observerRole.canControl, false);
  assert.equal(observerRole.playerId, undefined);
  assert.deepEqual(observerState.members.map(({ accountId, seat }) => [accountId, seat]), [[hostRole.accountId, 1]]);
  assert.equal(observerState.members[0].displayName, accountName);
  console.log(`PUBLIC_PVP_ONE_ACCOUNT_ONE_SEAT_OK room=${host.roomId}`);

  const otherRoom = track(await new Client(endpoint).create("pvp", { ...phone, mapCode }));
  const [otherRoomRole] = await synchronize(otherRoom);
  assert.equal(otherRoomRole.accountId, hostRole.accountId);
  assert.equal(otherRoomRole.canControl, true);
  await otherRoom.leave();
  console.log(`PUBLIC_PVP_INDEPENDENT_ROOM_CONTROL_OK room=${host.roomId}`);

  const guest = track(await new Client(endpoint).joinById(host.roomId, {
    name: `SmokeB-${unique.slice(-8)}`, reconnectKey: `guest-${unique}`
  }));
  const [guestRole, guestState] = await synchronize(guest);
  assert.notEqual(guestRole.accountId, hostRole.accountId);
  assert.equal(guestRole.canControl, true);
  assert.equal(guestRole.playerId, "player-2");
  assert.equal(guestState.members.length, 2);

  const started = Promise.all([host, observer, guest].map((room) => nextMessage(room, "match-start")));
  host.send("lobby-ready", { ready: true });
  guest.send("lobby-ready", { ready: true });
  const matches = await started;
  for (const match of matches) {
    assert.equal(match.assignments.length, 2, "Each client should receive exactly two player assignments");
  }
  console.log(`PUBLIC_PVP_START_OK room=${host.roomId} no local Mod install/version handshake`);

  const snapshot = {
    state: { sequence: 1, smokePayload: "x".repeat(6_000) },
    clock: {},
    hostSentAtEpochMs: Date.now()
  };
  const payloadBytes = Buffer.byteLength(JSON.stringify(snapshot));
  assert.ok(payloadBytes > 4 * 1024, "Smoke payload must exceed the old 4 KiB limit");
  const snapshots = Promise.all([guest, observer].map((room) =>
    nextMessage(room, "host-snapshot", (payload) => payload?.state?.sequence === 1)));
  host.send("host-snapshot", snapshot);
  await snapshots;
  console.log(`PUBLIC_PVP_SNAPSHOT_OK room=${host.roomId} bytes=${payloadBytes}`);

  const readOnlyCommand = `${unique}-read-only`;
  const rejected = nextMessage(observer, "intent-rejected", (payload) => payload?.commandId === readOnlyCommand);
  observer.send("player-intent", phaseIntent(readOnlyCommand));
  await rejected;

  const [board, handoff] = await Promise.all([
    nextMessage(observer, "host-snapshot", (payload) => payload?.handoff === true && payload?.state?.sequence === 1),
    nextMessage(observer, "room-control-handoff"),
    host.leave()
  ]);
  assert.equal(handoff.sequence, board.state.sequence);
  const waitingCommand = `${unique}-waiting-for-sync`;
  const waitingRejected = nextMessage(observer, "intent-rejected", (payload) => payload?.commandId === waitingCommand);
  observer.send("player-intent", phaseIntent(waitingCommand));
  await waitingRejected;
  const controlGranted = Promise.all([
    nextMessage(observer, "room-role", (payload) => payload?.canControl === true),
    nextMessage(observer, "room-host", (payload) => payload?.sessionId === observer.sessionId)
  ]);
  observer.send("room-control-ready", { handoffId: handoff.handoffId, sequence: handoff.sequence });
  const [promotedRole] = await controlGranted;
  assert.equal(promotedRole.accountId, hostRole.accountId);
  assert.equal(promotedRole.playerId, "player-1");

  const promotedCommand = `${unique}-controller`;
  const relayed = nextMessage(guest, "player-intent", (payload) => payload?.command?.commandId === promotedCommand);
  observer.send("player-intent", phaseIntent(promotedCommand));
  const accepted = await relayed;
  assert.equal(accepted.command.actorId, "player-1");
  const startedAtEpochMs = matches[0].startedAtEpochMs;
  if (checkMatchHistory) {
    const liveHistory = nextMessage(guest, "match-history-chunk", (payload) => payload.commands?.[0]?.commandId === promotedCommand);
    observer.send("match-history-append", { startedAtEpochMs, parentCommandId: accepted.parentCommandId, command: accepted.command });
    assert.equal((await liveHistory).commands[0].type, "end-action-phase");
  }

  const originalReturns = track(await new Client(endpoint).joinById(host.roomId, desktop));
  const rejoinSnapshot = nextMessage(originalReturns, "host-snapshot", (payload) => payload?.state?.sequence === 1);
  const [[returnedRole, returnedState]] = await Promise.all([synchronize(originalReturns), rejoinSnapshot]);
  assert.equal(returnedRole.accountId, hostRole.accountId);
  assert.equal(returnedRole.canControl, false);
  assert.equal(returnedRole.playerId, undefined);
  assert.equal(returnedState.members.length, 2);
  console.log(`PUBLIC_PVP_CONTROL_HANDOFF_OK room=${host.roomId}`);

  if (checkMatchHistory) {
    const replay = nextMessage(originalReturns, "match-history-chunk", (payload) => payload.startedAtEpochMs === startedAtEpochMs);
    originalReturns.send("match-history-request", { startedAtEpochMs, fromSequence: 1 });
    assert.equal((await replay).commands[0].commandId, promotedCommand);
    console.log(`PUBLIC_PVP_MATCH_HISTORY_OK room=${host.roomId}`);
  }

  if (checkReturnToLobby) {
    // Simulate a refresh before the server has detected the previous socket closing.
    const revoked = nextMessage(guest, "room-role", role => !role.canControl);
    const refreshed = track(await new Client(endpoint).joinById(host.roomId, {
      name: `SmokeB-${unique.slice(-8)}`, reconnectKey: `guest-${unique}`
    }));
    const handoff = nextMessage(refreshed, "room-control-handoff");
    const board = nextMessage(refreshed, "host-snapshot", snapshot => snapshot.handoff);
    refreshed.send("room-sync", {});
    const [offer, saved] = await Promise.all([handoff, board, revoked]);
    assert.equal(saved.state.sequence, offer.sequence);
    const granted = nextMessage(refreshed, "room-role", role => role.canControl);
    refreshed.send("room-control-ready", offer);
    assert.equal((await granted).playerId, guestRole.playerId);
    await guest.leave();
    console.log(`PUBLIC_PVP_OVERLAPPING_REFRESH_OK room=${host.roomId}`);

    const states = Promise.all([observer, refreshed, originalReturns].map((room) =>
      nextMessage(room, "room-state", (payload) => payload?.phase === "lobby")));
    observer.send("match-return-to-lobby", {});
    for (const state of await states) {
      assert.equal(state.members.length, 2, "Returning to the lobby should preserve both members");
      assert.ok(state.members.every((member) => !member.ready), "Returning to the lobby should clear readiness");
    }
    console.log(`PUBLIC_PVP_RETURN_TO_LOBBY_OK room=${host.roomId}`);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await Promise.allSettled([...rooms].map((room) => room.leave()));
}
