import { CloseCode, Deferred, getMessageBytes, Protocol, type Client, type MessageContext } from "colyseus";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LobbyRolePayload, LobbyRoomState, MatchHistoryChunk, MatchStartPayload } from "@numeral-lord/game-core/node";
import { coreTerrainCatalog, createMatchFromMapCode, serializeMapCode } from "@numeral-lord/core-content";
import { TEST_MAP_CODE, TEST_MAP_DEFINITION } from "../../../packages/core-content/test-fixtures/maps.js";
import { oilFieldMod, oilFieldTerrainCatalog } from "@numeral-lord/oil-field-mod";
import { MAX_CLIENT_MESSAGE_BYTES, PvpRelayRoom, createGameServer, startServer } from "./index.js";

const installedMapCatalogs = {
  terrains: { ...coreTerrainCatalog, ...oilFieldTerrainCatalog },
  terrainModIds: { [oilFieldMod.terrain.id]: oilFieldMod.id },
  mods: { [oilFieldMod.id]: oilFieldMod }
};

describe("服务启动顺序", () => {
  it("先准备工坊存储，再开始接收客户端连接", async () => {
    const events: string[] = [];
    await startServer(0, "127.0.0.1", {
      createGameServer: () => ({ listen: async () => { events.push("listen"); } }),
      isWorkshopEnabled: () => true,
      initializeWorkshopStore: async () => { events.push("workshop-ready"); }
    });
    expect(events).toEqual(["workshop-ready", "listen"]);
  });

  it("工坊准备失败时不接流量，让服务启动失败而不是让首次访问报离线", async () => {
    const listen = vi.fn(async () => undefined);
    await expect(startServer(0, "127.0.0.1", {
      createGameServer: () => ({ listen }),
      isWorkshopEnabled: () => true,
      initializeWorkshopStore: async () => { throw new Error("数据库初始化失败"); }
    })).rejects.toThrow("数据库初始化失败");
    expect(listen).not.toHaveBeenCalled();
  });
});

interface SentMessage {
  readonly type: string | number;
  readonly payload: unknown;
}

interface BroadcastMessage extends SentMessage {
  readonly exceptSessionIds: readonly string[];
}

interface FakeClient extends Client {
  readonly sent: SentMessage[];
  readonly leave: (code?: number, data?: string) => void;
}

type MessageHandler = (client: Client, payload: Record<string, unknown>, context: MessageContext) => unknown;

/**
 * Exercises the real room lifecycle and registered message callbacks without
 * opening sockets. Only the Colyseus transport boundary is replaced.
 */
class TestPvpRelayRoom extends PvpRelayRoom {
  readonly broadcasts: BroadcastMessage[] = [];
  readonly handlers = new Map<string | number, MessageHandler>();
  unavailableModsToSimulate: readonly string[] = [];
  metadataSnapshot: unknown;
  privateSnapshot = false;

  override onMessage<T = unknown>(
    type: string | number | "*",
    schemaOrHandler: unknown,
    maybeHandler?: unknown
  ): () => void {
    const handler = (typeof maybeHandler === "function" ? maybeHandler : schemaOrHandler) as MessageHandler;
    this.handlers.set(type, handler);
    return () => this.handlers.delete(type);
  }

  override broadcast(type: string | number, payload?: unknown, options?: { except?: Client | Client[] }): void {
    const except = options?.except === undefined
      ? []
      : Array.isArray(options.except) ? options.except : [options.except];
    this.broadcasts.push({
      type,
      payload,
      exceptSessionIds: except.map((client: Client) => client.sessionId)
    });
    for (const client of this.clients as unknown as FakeClient[]) {
      if (!except.includes(client)) client.send(type, payload);
    }
  }

  override async setMetadata(metadata: unknown): Promise<void> {
    this.metadataSnapshot = metadata;
  }

  override async setPrivate(isPrivate = true): Promise<void> {
    this.privateSnapshot = isPrivate;
  }

  protected override getUnavailableServerTerrainModIds(): readonly string[] {
    return this.unavailableModsToSimulate;
  }

  receive(type: string, client: FakeClient, payload: Record<string, unknown> = {}): void {
    const handler = this.handlers.get(type);
    if (!handler) throw new Error(`No handler registered for ${type}`);
    handler(client, payload, {
      id: undefined,
      reject: () => undefined as never,
      resolve: () => undefined as never
    });
  }
}

function fakeClient(sessionId: string): FakeClient {
  const sent: SentMessage[] = [];
  return {
    sessionId,
    sent,
    send(type: string | number, payload?: unknown) {
      sent.push({ type, payload });
    },
    leave: vi.fn<(code?: number, data?: string) => void>()
  } as unknown as FakeClient;
}

function createRoom(mapPlayerCount: number): TestPvpRelayRoom {
  const room = new TestPvpRelayRoom();
  room.onCreate({ mapCode: mapCodeForSeats(mapPlayerCount) });
  return room;
}

function mapCodeForSeats(seats: number): string {
  if (seats === TEST_MAP_DEFINITION.players) return TEST_MAP_CODE;
  return serializeMapCode({
    ...TEST_MAP_DEFINITION,
    id: `test-${seats}`,
    name: `测试地图 ${seats} 人`,
    players: seats,
    teams: Array.from({ length: seats }, (_, index) => index + 1)
  }, installedMapCatalogs);
}

function join(
  room: TestPvpRelayRoom,
  sessionId: string,
  name = sessionId,
  accountId = `account-${sessionId}`,
  reconnectKey?: string
): FakeClient {
  const client = fakeClient(sessionId);
  room.clients.push(client);
  room.onJoin(client, { reconnectKey }, { userId: accountId, displayName: name });
  return client;
}

function dropSocket(room: TestPvpRelayRoom, client: FakeClient): void {
  const index = room.clients.indexOf(client);
  if (index !== -1) room.clients.splice(index, 1);
}

async function leave(room: TestPvpRelayRoom, client: FakeClient): Promise<void> {
  dropSocket(room, client);
  await room.onLeave(client, CloseCode.CONSENTED);
}

function lastBroadcast<T>(room: TestPvpRelayRoom, type: string): T {
  const event = room.broadcasts.findLast((candidate) => candidate.type === type);
  if (!event) throw new Error(`No ${type} broadcast was emitted`);
  return event.payload as T;
}

function lastSent<T>(client: FakeClient, type: string): T {
  const event = client.sent.findLast((candidate) => candidate.type === type);
  if (!event) throw new Error(`No ${type} message was sent to ${client.sessionId}`);
  return event.payload as T;
}

function acknowledgeHandoff(room: TestPvpRelayRoom, client: FakeClient): void {
  const handoff = lastSent<{ handoffId: number; sequence: number }>(client, "room-control-handoff");
  room.receive("room-control-ready", client, handoff);
}

it("accepts an initial host snapshot beyond Colyseus' 4 KiB transport default", () => {
  const state = createMatchFromMapCode(TEST_MAP_CODE, installedMapCatalogs);
  const frame = getMessageBytes.raw(Protocol.ROOM_DATA, "host-snapshot", {
    state,
    clock: {},
    hostSentAtEpochMs: Date.now()
  });
  expect(frame.byteLength).toBeGreaterThan(4 * 1024);

  const server = createGameServer();
  const transport = server.transport as unknown as { wss: { options: { maxPayload: number } } };
  expect(transport.wss.options.maxPayload).toBe(MAX_CLIENT_MESSAGE_BYTES);
  expect(transport.wss.options.maxPayload).toBeGreaterThan(frame.byteLength);
});

describe("PvpRelayRoom lobby contract", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("requires the room creator to select a map instead of silently choosing a demo", () => {
    expect(() => new TestPvpRelayRoom().onCreate({} as never)).toThrow("创建房间必须明确提供地图码。");
  });

  it("relays accepted history from the authoritative host, including another player's timed turn", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    const { startedAtEpochMs } = lastBroadcast<MatchStartPayload>(room, "match-start");
    const append = {
      startedAtEpochMs,
      parentCommandId: null,
      command: { type: "move-unit", commandId: "first", expectedSequence: 0, actorId: "player-1", unitId: "unit", destinationId: "1,1" },
      sourceCellId: "0,0"
    };
    room.receive("match-history-append", peer, append);
    room.receive("match-history-append", host, { ...append, startedAtEpochMs: startedAtEpochMs - 1 });
    room.receive("match-history-append", host, { ...append, command: { ...append.command, actorId: "player-3" } });
    expect(room.broadcasts.some(({ type }) => type === "match-history-chunk")).toBe(false);

    room.receive("match-history-append", host, append);
    room.receive("match-history-append", host, append);
    expect(room.broadcasts.filter(({ type }) => type === "match-history-chunk")).toHaveLength(1);
    expect(lastSent<MatchHistoryChunk>(peer, "match-history-chunk")).toEqual({
      startedAtEpochMs, revision: 0, commands: [{ ...append.command, sourceCellId: "0,0" }]
    });

    const timeout = { type: "end-action-phase", commandId: "timeout", expectedSequence: 1, actorId: "player-2" };
    room.receive("match-history-append", host, { startedAtEpochMs, parentCommandId: "first", command: timeout });
    const late = join(room, "late");
    room.receive("match-history-request", late, { startedAtEpochMs, fromSequence: 0 });
    expect(lastSent<MatchHistoryChunk>(late, "match-history-chunk")).toEqual({
      startedAtEpochMs, revision: 0, commands: [{ ...append.command, sourceCellId: "0,0" }, timeout]
    });

    room.receive("match-return-to-lobby", host);
    late.sent.length = 0;
    room.receive("match-history-request", late, { startedAtEpochMs, fromSequence: 0 });
    expect(late.sent).toHaveLength(0);
  });

  it("pages match history and reports authoritative replacements to returning peers", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    room.receive("lobby-ready", host, { ready: true });
    const { startedAtEpochMs } = lastBroadcast<MatchStartPayload>(room, "match-start");
    const append = (expectedSequence: number, commandId: string, parentCommandId: string | null) =>
      room.receive("match-history-append", host, {
        startedAtEpochMs, parentCommandId,
        command: { type: "end-action-phase", commandId, expectedSequence, actorId: "player-1" }
      });
    for (let sequence = 1; sequence <= 66; sequence += 1) {
      append(sequence, `command-${sequence}`, sequence === 1 ? null : `command-${sequence - 1}`);
    }
    const late = join(room, "late");
    room.receive("match-history-request", late, { startedAtEpochMs, fromSequence: 1 });
    const first = lastSent<MatchHistoryChunk>(late, "match-history-chunk");
    expect(first.commands).toHaveLength(64);
    expect(first.nextFrom).toBe(65);
    room.receive("match-history-request", late, { startedAtEpochMs, fromSequence: first.nextFrom, revision: first.revision });
    expect(lastSent<MatchHistoryChunk>(late, "match-history-chunk").commands.map(({ expectedSequence }) => expectedSequence))
      .toEqual([65, 66]);

    append(65, "corrected", "command-64");
    expect(lastSent<MatchHistoryChunk>(late, "match-history-chunk")).toMatchObject({ revision: 1, replaceFrom: 65 });
    room.receive("match-history-request", late, { startedAtEpochMs, fromSequence: 67, revision: 0 });
    expect(lastSent<MatchHistoryChunk>(late, "match-history-chunk")).toEqual({
      startedAtEpochMs, revision: 1, replaceFrom: 65,
      commands: [{ type: "end-action-phase", commandId: "corrected", expectedSequence: 65, actorId: "player-1" }]
    });
  });

  it("sorts participants first by fixed seat, then spectators by join order", () => {
    const room = createRoom(3);
    const alice = join(room, "alice");
    const bob = join(room, "bob");
    const cara = join(room, "cara");
    join(room, "dan");

    room.receive("lobby-seat", bob, { seat: null });
    room.receive("lobby-assign", alice, { accountId: "account-cara", seat: 1 });

    const state = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(state.members.map((member) => [member.sessionId, member.seat, member.participating])).toEqual([
      ["cara", 1, true],
      ["alice", 3, true],
      ["bob", null, false],
      ["dan", null, false]
    ]);
  });

  it("publishes public room metadata for the live battle lobby", () => {
    const room = createRoom(3);
    expect(room.metadataSnapshot).toMatchObject({
      visibility: "public",
      phase: "lobby",
      mapName: "测试地图 3 人",
      mapPlayerCount: 3,
      playerCount: 0,
      openSeats: 3
    });

    join(room, "alice", "Alice");
    expect(room.metadataSnapshot).toMatchObject({
      visibility: "public",
      phase: "lobby",
      playerCount: 1,
      openSeats: 2,
      hostName: "Alice"
    });
    join(room, "bob", "Bob");
    expect(room.metadataSnapshot).toMatchObject({ playerCount: 2, openSeats: 1 });
  });

  it("hides an empty match from public listings and republishes it when a player reclaims a seat", async () => {
    const room = createRoom(2);
    const host = join(room, "host", "房主", "stable-host");
    const peer = join(room, "peer", "棋手", "stable-peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("playing");

    await leave(room, host);
    expect(room.metadataSnapshot).toMatchObject({ visibility: "public" });

    await leave(room, peer);
    expect(room.metadataSnapshot).toMatchObject({ visibility: "private", phase: "playing" });
    expect(room.autoDispose).toBe(false);
    expect(room.privateSnapshot).toBe(true);

    const resumedHost = join(room, "host-return", "房主", "stable-host");
    expect(room.metadataSnapshot).toMatchObject({ visibility: "public", phase: "playing" });
    expect(room.privateSnapshot).toBe(false);
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").members.find(
      (member) => member.accountId === "stable-host"
    )).toMatchObject({ sessionId: "host-return", seat: 1, participating: true });
    room.receive("room-sync", resumedHost);
    expect(lastSent<LobbyRolePayload>(resumedHost, "room-role").canControl).toBe(false);
    acknowledgeHandoff(room, resumedHost);
    expect(lastSent<Record<string, unknown>>(resumedHost, "room-role"))
      .toMatchObject({ seat: 1, participating: true, playerId: "player-1" });
  });

  it("cancels idle disposal on return and gives the next outage a fresh five minutes", async () => {
    vi.useFakeTimers();
    const room = createRoom(2);
    const disconnect = vi.spyOn(room, "disconnect").mockResolvedValue(undefined);
    try {
      const host = join(room, "host", "房主", "stable-host");
      room.receive("lobby-ready", host, { ready: true });
      await leave(room, host);
      vi.advanceTimersByTime(299_000);
      const back = join(room, "back", "房主", "stable-host");
      vi.advanceTimersByTime(2_000);
      expect(disconnect).not.toHaveBeenCalled();
      await leave(room, back);
      vi.advanceTimersByTime(300_000);
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      await room.onDispose();
      vi.useRealTimers();
    }
  });

  it("keeps one ready seat and gives the later device a private read-only role", () => {
    const room = createRoom(2);
    const desktop = join(room, "desktop", "ZVMAGL3", "shared-account");
    const peer = join(room, "peer", "对手", "peer-account");
    room.receive("lobby-ready", desktop, { ready: true });

    const phone = join(room, "phone", "ZVMAGL3", "shared-account");

    expect(desktop.leave).not.toHaveBeenCalled();
    expect(lastSent<LobbyRolePayload>(desktop, "room-role")).toMatchObject({
      canControl: true, isHost: true, playerId: "player-1"
    });
    expect(lastSent<LobbyRolePayload>(phone, "room-role")).toMatchObject({
      accountId: "shared-account", sessionId: "phone", canControl: false, isHost: false, seat: 1
    });
    expect(lastSent<LobbyRolePayload>(phone, "room-role")).not.toHaveProperty("playerId");
    expect(room.metadataSnapshot).toMatchObject({ playerCount: 2, openSeats: 0 });

    room.receive("lobby-seat", phone, { seat: null });
    room.receive("lobby-ready", phone, { ready: false });
    room.receive("lobby-settings", phone, { friendlyFire: true });
    const state = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(state.members.filter((member) => member.accountId === "shared-account")).toEqual([
      expect.objectContaining({ sessionId: "desktop", seat: 1, participating: true, ready: true })
    ]);
    expect(state.settings.friendlyFire).toBe(false);
    room.receive("lobby-ready", peer, { ready: true });
    expect(lastBroadcast<MatchStartPayload>(room, "match-start").assignments.map(({ accountId }) => accountId))
      .toEqual(["shared-account", "peer-account"]);
  });

  it("starts a fixed-position map with only the occupied seats assigned", () => {
    const room = createRoom(4);
    const host = join(room, "host", "房主名字");

    room.receive("lobby-seat", host, { seat: 3 });
    room.receive("lobby-ready", host, { ready: true });

    const start = lastBroadcast<MatchStartPayload>(room, "match-start");
    expect(start.assignments).toEqual([
      { accountId: "account-host", seat: 3, playerId: "player-3", displayName: "房主名字", playerColorId: "legacy-1" }
    ]);
    expect(start.mapCode).toBe(mapCodeForSeats(4));
    expect(start.assignments).toHaveLength(1);
    expect(new Set(start.assignments.map((assignment) => assignment.seat))).toEqual(new Set([3]));
    expect(lastBroadcast<LobbyRoomState>(room, "room-state")).toMatchObject({
      phase: "playing",
      mapPlayerCount: 4
    });
  });

  it("offers only participate/spectate in random mode and leaves unused random seats empty", () => {
    const room = createRoom(4);
    const host = join(room, "host");
    const second = join(room, "second");
    const spectator = join(room, "spectator");

    room.receive("lobby-settings", host, { randomizePositions: true });
    room.receive("lobby-participation", spectator, { participating: false });

    room.receive("lobby-seat", second, { seat: 4 });
    expect(lastSent<{ message: string }>(second, "lobby-error").message).toContain("只能选择参战或观战");
    const beforeStart = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(beforeStart.members.filter((member) => member.participating).every((member) => member.seat === null)).toBe(true);
    expect(beforeStart.members.at(-1)).toMatchObject({
      sessionId: "spectator",
      participating: false,
      seat: null
    });

    vi.spyOn(Math, "random").mockReturnValue(0);
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", second, { ready: true });

    const start = lastBroadcast<MatchStartPayload>(room, "match-start");
    const assignedSeats = start.assignments.map((assignment) => assignment.seat);
    expect(start.assignments.map((assignment) => assignment.accountId).sort()).toEqual(["account-host", "account-second"]);
    expect(new Set(assignedSeats).size).toBe(2);
    expect(assignedSeats.every((seat) => seat >= 1 && seat <= 4)).toBe(true);
    expect([1, 2, 3, 4].filter((seat) => !assignedSeats.includes(seat))).toHaveLength(2);

    const playing = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(playing.members.find((member) => member.sessionId === "spectator")).toMatchObject({
      participating: false,
      seat: null
    });
  });

  it("lets each participant select a unique legacy color and releases it when they spectate", () => {
    const room = createRoom(3);
    const host = join(room, "host");
    const second = join(room, "second");
    const third = join(room, "third");

    room.receive("lobby-color", host, { playerColorId: "legacy-2" });
    expect(lastSent<{ message: string }>(host, "lobby-error").message).toContain("已经被其他参战玩家选了");
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").members[0]?.playerColorId).toBe("legacy-1");

    room.receive("lobby-color", host, { playerColorId: "legacy-9" });
    room.receive("lobby-seat", second, { seat: null });
    room.receive("lobby-color", third, { playerColorId: "legacy-2" });
    const members = lastBroadcast<LobbyRoomState>(room, "room-state").members;
    const colors = members.filter((member) => member.participating).map((member) => member.playerColorId);
    expect(colors).toEqual(["legacy-9", "legacy-2"]);
    expect(new Set(colors).size).toBe(colors.length);
    expect(members.find((member) => member.sessionId === "second")?.playerColorId).toBeNull();

    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", third, { ready: true });
    expect(lastBroadcast<MatchStartPayload>(room, "match-start").assignments.map((assignment) => assignment.playerColorId))
      .toEqual(["legacy-9", "legacy-2"]);
  });

  it("admits a late room-code join as a spectator and syncs the active match", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("host-snapshot", host, { state: { sequence: 1 }, stepStartedAtEpochMs: 1 });

    const late = join(room, "late", "晚到观众");
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").members.find(
      (member) => member.sessionId === "late"
    )).toMatchObject({
      displayName: "晚到观众",
      participating: false,
      seat: null,
      ready: false
    });
    expect(room.broadcasts.some((event) => event.type === "snapshot-request")).toBe(false);

    late.sent.length = 0;
    room.broadcasts.length = 0;
    room.receive("room-sync", late);

    expect(late.sent.map((event) => event.type)).toEqual(["room-role", "room-state", "room-host", "host-snapshot"]);
    expect(lastSent<LobbyRoomState>(late, "room-state").phase).toBe("playing");
    expect(lastSent<LobbyRoomState>(late, "room-state").mapCode).toBe(TEST_MAP_CODE);
    expect(lastSent<Record<string, unknown>>(late, "room-role")).toMatchObject({
      sessionId: "late",
      participating: false,
      seat: null
    });
    expect(lastSent<{ sessionId: string }>(late, "room-host")).toEqual({ sessionId: "host" });
    expect(lastSent<{ state: { sequence: number } }>(late, "host-snapshot").state.sequence).toBe(1);
    expect(room.broadcasts.some((event) => event.type === "snapshot-request")).toBe(false);
  });

  it("orders surrender through the host using only the sender's seat and current match", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    const observer = join(room, "other", "peer", "account-peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    const { startedAtEpochMs } = lastSent<MatchStartPayload>(host, "match-start");
    const command = { type: "surrender", commandId: "quit", expectedSequence: 0, actorId: "player-1" };
    room.receive("player-intent", observer, { command, startedAtEpochMs });
    room.receive("player-intent", peer, { command, startedAtEpochMs: startedAtEpochMs - 1 });
    expect(host.sent.some(msg => msg.type === "player-intent")).toBe(false);
    room.receive("player-intent", peer, { command, startedAtEpochMs });
    expect(lastSent(host, "player-intent")).toMatchObject({ command: { type: "surrender", actorId: "player-2" } });
    expect(observer.sent.some(msg => msg.type === "player-intent")).toBe(false);
  });

  it("relays local-first commands and keeps ordinary host snapshots as cache-only", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    room.broadcasts.length = 0;
    host.sent.length = 0;
    peer.sent.length = 0;

    room.receive("host-snapshot", host, {
      state: { sequence: 0 }, commandHeadId: null, cacheOnly: true, hostSentAtEpochMs: Date.now()
    });
    expect(room.broadcasts.some((message) => message.type === "host-snapshot")).toBe(false);

    room.receive("player-intent", peer, {
      parentCommandId: null,
      ignoredClientField: "drop-me",
      command: { type: "end-action-phase", commandId: "local-command", actorId: "spoofed", expectedSequence: 0, ignored: true }
    });
    const relayed = lastBroadcast<Record<string, unknown>>(room, "player-intent");
    expect(relayed).toEqual({
      parentCommandId: null,
      playerId: "player-2",
      command: { type: "end-action-phase", commandId: "local-command", actorId: "player-2", expectedSequence: 0 }
    });
    expect(relayed).not.toHaveProperty("ignoredClientField");
    expect(host.sent.some((message) => message.type === "player-intent")).toBe(true);
    expect(peer.sent.some((message) => message.type === "player-intent")).toBe(false);

    room.receive("player-intent", peer, {
      command: { type: "end-action-phase", commandId: "x".repeat(129), actorId: "spoofed", expectedSequence: 0 }
    });
    expect(lastSent<{ reason: string }>(peer, "intent-rejected").reason).toBe("invalid-command-payload");

    room.receive("command-conflict", peer, { sequence: 4, commandHeadId: "different-history" });
    expect(lastSent<{ sessionId: string; sequence: number }>(host, "command-conflict"))
      .toMatchObject({ sessionId: "peer", sequence: 4 });
  });

  it("catches up a newly synced spectator when the next debounced snapshot reaches the relay", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    room.receive("host-snapshot", host, { state: { sequence: 1 }, cacheOnly: true });

    const watcher = join(room, "watcher");
    room.receive("room-sync", watcher);
    expect(lastSent(watcher, "host-snapshot")).toMatchObject({ state: { sequence: 1 } });
    watcher.sent.length = 0;
    peer.sent.length = 0;

    room.receive("host-snapshot", host, { state: { sequence: 2 }, cacheOnly: true });
    expect(lastSent(watcher, "host-snapshot")).toMatchObject({ state: { sequence: 2 } });
    expect(peer.sent.some(({ type }) => type === "host-snapshot")).toBe(false);
    expect(room.broadcasts.some(({ type }) => type === "host-snapshot")).toBe(false);
  });

  it("rebases host clocks to server time and stamps cached deliveries at send time", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    const room = createRoom(2);
    const host = join(room, "host");
    room.receive("lobby-ready", host, { ready: true });
    const spectator = join(room, "spectator");

    room.receive("host-snapshot", host, {
      state: { sequence: 7 },
      hostSentAtEpochMs: 10_000,
      clock: {
        bankRemainingMsByPlayer: { "player-1": 60_000 },
        activePlayerId: "player-1",
        activeSinceEpochMs: 9_000,
        actionDeadlineEpochMs: 70_000,
        reinforcementDeadlineEpochMs: null,
        overtimeTurn: false
      }
    });
    expect(lastSent<Record<string, unknown>>(spectator, "host-snapshot")).toMatchObject({
      state: { sequence: 7 },
      serverSentAtEpochMs: 100_000,
      clock: {
        bankRemainingMsByPlayer: { "player-1": 60_000 },
        activeSinceEpochMs: 99_000,
        actionDeadlineEpochMs: 160_000,
        reinforcementDeadlineEpochMs: null
      }
    });

    now.mockReturnValue(105_000);
    const later = join(room, "later");
    room.receive("room-sync", later);
    expect(lastSent<Record<string, unknown>>(later, "host-snapshot")).toMatchObject({
      serverSentAtEpochMs: 105_000,
      clock: { activeSinceEpochMs: 99_000, actionDeadlineEpochMs: 160_000 }
    });
  });

  it("sends the cached board only when a client's sequence check shows it is behind", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("host-snapshot", host, { state: { sequence: 8 } });
    const player = join(room, "player");
    player.sent.length = 0;

    room.receive("snapshot-check", player, { sequence: 8 });
    expect(player.sent.some((event) => event.type === "host-snapshot")).toBe(false);

    room.receive("snapshot-check", player, { sequence: 7 });
    expect(lastSent<{ state: { sequence: number } }>(player, "host-snapshot").state.sequence).toBe(8);
  });

  it("keeps attacker selection local instead of relaying private previews through the room", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    join(room, "peer");
    room.receive("lobby-ready", host, { ready: true });
    expect(room.handlers.has("board-selection")).toBe(false);
  });

  it("requests a missing initial host snapshot without replaying match-start", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    room.receive("lobby-ready", host, { ready: true });
    const player = join(room, "player");
    player.sent.length = 0;
    host.sent.length = 0;

    room.receive("snapshot-check", player, { sequence: 0 });

    expect(player.sent.some((event) => event.type === "match-start")).toBe(false);
    expect(host.sent.some((event) => event.type === "snapshot-request")).toBe(true);
  });

  it("promotes the oldest remaining device in the lobby and preserves its account's readiness", async () => {
    const room = createRoom(2);
    const original = join(room, "original", "棋手", "stable-account");
    join(room, "peer");
    room.receive("lobby-ready", original, { ready: true });
    const backup = join(room, "backup", "棋手", "stable-account");
    const third = join(room, "third", "棋手", "stable-account");
    await leave(room, original);

    room.receive("lobby-seat", original, { seat: null });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").members).toMatchObject([
      { accountId: "stable-account", sessionId: "backup", seat: 1, ready: true, isHost: true },
      { sessionId: "peer", seat: 2 }
    ]);
    expect(lastSent<LobbyRolePayload>(backup, "room-role")).toMatchObject({
      canControl: true, seat: 1, isHost: true, playerId: "player-1"
    });
    expect(lastSent<LobbyRolePayload>(third, "room-role")).toMatchObject({ canControl: false, isHost: false });
  });

  it("restores a live non-host participant only after the replacement catches up", async () => {
    const room = createRoom(2);
    const host = join(room, "host", "房主");
    const player = join(room, "player-old", "棋手", "stable-account");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", player, { ready: true });
    room.receive("host-snapshot", host, { state: { sequence: 5 } });

    const replacement = join(room, "player-new", "棋手", "stable-account");
    await leave(room, player);

    const firstHandoff = lastSent<{ handoffId: number; sequence: number }>(replacement, "room-control-handoff");
    expect(firstHandoff.sequence).toBe(5);
    room.receive("host-snapshot", host, { state: { sequence: 6 } });
    room.receive("room-control-ready", replacement, firstHandoff);
    const currentHandoff = lastSent<{ handoffId: number; sequence: number }>(replacement, "room-control-handoff");
    expect(currentHandoff).toMatchObject({ sequence: 6 });
    expect(currentHandoff.handoffId).not.toBe(firstHandoff.handoffId);

    room.receive("room-control-ready", replacement, { ...firstHandoff, sequence: 6 });
    expect(lastSent<LobbyRolePayload>(replacement, "room-role").canControl).toBe(false);
    const command = { type: "end-action-phase", commandId: "new-device", expectedSequence: 6 };
    room.receive("player-intent", replacement, { command });
    expect(lastSent(replacement, "intent-rejected")).toMatchObject({ commandId: "new-device" });

    acknowledgeHandoff(room, replacement);
    expect(lastSent<LobbyRolePayload>(replacement, "room-role")).toMatchObject({
      sessionId: "player-new", seat: 2, participating: true, canControl: true, playerId: "player-2"
    });
    room.receive("player-intent", replacement, { command });
    expect(lastSent(host, "player-intent")).toMatchObject({ command: { commandId: "new-device", actorId: "player-2" } });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").members.filter(
      (member) => member.accountId === "stable-account"
    )).toHaveLength(1);
  });

  it("retains the account assignment when another device bootstraps a match before the first snapshot", async () => {
    const room = createRoom(2);
    const host = join(room, "host-old", "房主", "stable-host-account");
    const player = join(room, "player", "棋手", "stable-player-account");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", player, { ready: true });

    await leave(room, host);
    acknowledgeHandoff(room, player);
    const refreshedHost = join(room, "host-new", "房主", "stable-host-account");
    refreshedHost.sent.length = 0;
    room.receive("room-sync", refreshedHost);

    expect(lastSent<MatchStartPayload>(refreshedHost, "match-start").assignments).toEqual(
      lastBroadcast<MatchStartPayload>(room, "match-start").assignments
    );
    expect(lastSent<MatchStartPayload>(refreshedHost, "match-start").assignments[0]).toMatchObject({
      accountId: "stable-host-account", seat: 1, playerId: "player-1"
    });
    acknowledgeHandoff(room, refreshedHost);
    expect(lastSent<LobbyRolePayload>(refreshedHost, "room-role")).toMatchObject({
      sessionId: "host-new", seat: 1, participating: true, canControl: true, playerId: "player-1", isHost: false
    });
    expect(lastSent<LobbyRolePayload>(player, "room-role").isHost).toBe(true);
  });

  it("keeps the same account's membership and control independent across simultaneous rooms", async () => {
    const firstRoom = createRoom(2);
    const secondRoom = createRoom(2);
    const first = join(firstRoom, "first", "棋手", "shared-account");
    const watcher = join(firstRoom, "watcher", "棋手", "shared-account");
    const second = join(secondRoom, "second", "棋手", "shared-account");

    expect(lastSent<LobbyRolePayload>(first, "room-role").canControl).toBe(true);
    expect(lastSent<LobbyRolePayload>(watcher, "room-role").canControl).toBe(false);
    expect(lastSent<LobbyRolePayload>(second, "room-role").canControl).toBe(true);

    await leave(firstRoom, first);
    expect(lastSent<LobbyRolePayload>(watcher, "room-role")).toMatchObject({ canControl: true, seat: 1 });
    secondRoom.receive("lobby-ready", second, { ready: true });
    expect(lastBroadcast<LobbyRoomState>(firstRoom, "room-state").phase).toBe("lobby");
    expect(lastBroadcast<LobbyRoomState>(secondRoom, "room-state").phase).toBe("playing");
  });

  it("room-sync returns authoritative lobby context without requesting a game snapshot", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    host.sent.length = 0;
    room.broadcasts.length = 0;

    room.receive("room-sync", host);

    expect(host.sent.map((event) => event.type)).toEqual(["room-role", "room-state", "room-host"]);
    expect(lastSent<LobbyRoomState>(host, "room-state").phase).toBe("lobby");
    expect(lastSent<Record<string, unknown>>(host, "room-role")).toMatchObject({
      sessionId: "host",
      isHost: true,
      participating: true,
      seat: 1
    });
    expect(room.broadcasts.some((event) => event.type === "snapshot-request")).toBe(false);
  });

  it("bootstraps a refreshing spectator before the first host snapshot is cached", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    room.receive("lobby-ready", host, { ready: true });
    const late = join(room, "late");
    late.sent.length = 0;

    room.receive("room-sync", late);

    expect(late.sent.map((message) => message.type)).toEqual([
      "room-role", "room-state", "room-host", "match-start"
    ]);
    expect(lastSent<LobbyRoomState>(late, "room-state").phase).toBe("playing");
    expect(lastSent<MatchStartPayload>(late, "match-start").mapCode).toBe(TEST_MAP_CODE);
    expect(host.sent.some((message) => message.type === "snapshot-request")).toBe(true);
  });

  it("lets only the host select a validated map and frees seats outside its range", () => {
    const room = createRoom(4);
    const host = join(room, "host");
    const other = join(room, "other");
    const third = join(room, "third");
    const fourth = join(room, "fourth");

    room.receive("lobby-map", other, { mapCode: TEST_MAP_CODE });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").mapPlayerCount).toBe(4);

    room.receive("lobby-map", host, { mapCode: "not a map" });
    expect(lastSent<{ message: string }>(host, "lobby-error").message).toContain("地图码");
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").mapPlayerCount).toBe(4);

    room.receive("lobby-map", host, { mapCode: TEST_MAP_CODE });
    const state = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(state).toMatchObject({ mapCode: TEST_MAP_CODE, mapName: "Mod依赖测试地图", mapPlayerCount: 2 });
    expect(state.members.map((member) => [member.sessionId, member.seat, member.participating])).toEqual([
      ["host", 1, true],
      ["other", 2, true],
      ["third", null, false],
      ["fourth", null, false]
    ]);
    expect(third.sent.findLast((message) => message.type === "room-state")?.payload).toMatchObject({
      mapCode: TEST_MAP_CODE
    });
  });

  it("resets readiness when the host changes maps", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    join(room, "other");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-map", host, { mapCode: mapCodeForSeats(3) });

    const state = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(state.mapPlayerCount).toBe(3);
    expect(state.members.every((member) => member.ready === false)).toBe(true);
    expect(room.broadcasts.some((message) => message.type === "match-start")).toBe(false);
  });

  it("does not gate readiness on local Mod installation when the server has the map dependency", () => {
    const room = createRoom(2);
    const host = join(room, "host", "未安装者", "account-host");
    expect(lastBroadcast<LobbyRoomState>(room, "room-state")).toMatchObject({
      requiredTerrainModIds: [oilFieldMod.id],
      members: [{ sessionId: "host", displayName: "未安装者" }]
    });

    room.receive("lobby-ready", host, { ready: true });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("playing");
  });

  it("blocks match start only when the server database lacks a required Mod", () => {
    const room = createRoom(2);
    room.unavailableModsToSimulate = [oilFieldMod.id];
    const host = join(room, "host", "房主", "account-host");
    room.receive("lobby-ready", host, { ready: true });
    expect(lastSent<{ message: string }>(host, "lobby-error").message).toContain(oilFieldMod.id);
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("lobby");
  });

  it("does not require browser-local Mod fingerprints for a server-loaded definition", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("playing");
  });

  it("starts with one current server definition instead of comparing client content hashes", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("playing");
  });

  it("ignores legacy map version locks and reports no per-client release selection", () => {
    const oldMapCode = JSON.stringify({
      ...TEST_MAP_DEFINITION,
      requiredTerrainModLocks: [{ id: oilFieldMod.id, version: "0.0.1", contentHash: `sha256:${"0".repeat(64)}` }]
    });
    const room = new TestPvpRelayRoom();
    room.onCreate({ mapCode: oldMapCode });
    const host = join(room, "host", "房主", "account-host");
    const peer = join(room, "peer", "对手", "account-peer");

    const state = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(state.mapCode).not.toContain("requiredTerrainModLocks");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("playing");
  });

  it("does not gate on a client's locally installed version", () => {
    const room = createRoom(2);
    const host = join(room, "host", "新客户端", "account-host");
    const peer = join(room, "peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("playing");
  });

  it("relays safe host Mod overrides for declared Mods and preserves them across rematch", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    room.receive("lobby-mod-settings", peer, { modSettings: { [oilFieldMod.id]: { incomePerTurn: 9 } } });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").roomModSettings).toEqual({});

    room.receive("lobby-mod-settings", host, { modSettings: { [oilFieldMod.id]: { incomePerTurn: 7 } } });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").roomModSettings[oilFieldMod.id]?.incomePerTurn).toBe(7);
    // The relay deliberately has no bundled Mod schema; client installations
    // validate the value against the selected release before starting play.
    room.receive("lobby-mod-settings", host, { modSettings: { [oilFieldMod.id]: { incomePerTurn: Number.NaN } } });
    expect(lastSent<{ message: string }>(host, "lobby-error").message).toContain("Mod 参数值无效");
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").roomModSettings[oilFieldMod.id]?.incomePerTurn).toBe(7);
    room.receive("lobby-mod-settings", host, { modSettings: { "mod-undeclared": { incomePerTurn: 4 } } });
    expect(lastSent<{ message: string }>(host, "lobby-error").message).toContain("配置无效");

    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    expect(lastBroadcast<MatchStartPayload>(room, "match-start").roomModSettings[oilFieldMod.id]?.incomePerTurn).toBe(7);
    room.receive("match-return-to-lobby", host);
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").roomModSettings[oilFieldMod.id]?.incomePerTurn).toBe(7);
  });

  it("clears Mod overrides and dependency gating when the host switches maps", () => {
    const room = createRoom(2);
    const host = join(room, "host", "无 Mod 玩家", "account-host");
    room.receive("lobby-mod-settings", host, { modSettings: { [oilFieldMod.id]: { incomePerTurn: 8 } } });
    const plainCode = serializeMapCode({
      ...TEST_MAP_DEFINITION,
      id: "plain-room-map",
      terrain: TEST_MAP_DEFINITION.terrain.replaceAll("X", "M"),
      requiredTerrainModIds: []
    }, { terrains: coreTerrainCatalog });
    room.receive("lobby-map", host, { mapCode: plainCode });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state")).toMatchObject({
      requiredTerrainModIds: [],
      roomModSettings: {},
      members: [{ sessionId: "host", displayName: "无 Mod 玩家" }]
    });
    room.receive("lobby-ready", host, { ready: true });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("playing");
  });

  it("returns every player to the same ready room and discards the old match snapshot", () => {
    const room = createRoom(2);
    const host = join(room, "host", "房主");
    const peer = join(room, "peer", "对手");
    room.receive("lobby-settings", host, { friendlyFire: true, turnTimeSeconds: 45 });
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    room.receive("host-snapshot", host, { state: { sequence: 8 } });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("playing");

    room.receive("match-return-to-lobby", host);

    const readyRoom = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(readyRoom).toMatchObject({
      phase: "lobby",
      mapCode: TEST_MAP_CODE,
      settings: { friendlyFire: true, turnTimeSeconds: 45 }
    });
    expect(readyRoom).not.toHaveProperty("startedAtEpochMs");
    expect(readyRoom.members.map((member) => [member.sessionId, member.seat, member.ready]))
      .toEqual([["host", 1, false], ["peer", 2, false]]);
    expect(lastSent<LobbyRoomState>(peer, "room-state").phase).toBe("lobby");

    // A delayed upload from the old match may not bring its board back.
    room.receive("host-snapshot", host, { state: { sequence: 9 } });
    const late = join(room, "late");
    late.sent.length = 0;
    room.receive("room-sync", late);
    expect(lastSent<LobbyRoomState>(late, "room-state").phase).toBe("lobby");
    expect(late.sent.some((message) => message.type === "host-snapshot" || message.type === "match-start"
      || message.type === "snapshot-request")).toBe(false);

    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("playing");
    expect(lastBroadcast<MatchStartPayload>(room, "match-start").assignments).toHaveLength(2);
  });

  it("rejects a non-host request to return the match to the lobby", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    const broadcastsBefore = room.broadcasts.length;

    room.receive("match-return-to-lobby", peer);

    expect(lastSent<{ message: string }>(peer, "lobby-error").message).toContain("只有房主");
    expect(room.broadcasts).toHaveLength(broadcastsBefore);
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").phase).toBe("playing");
  });

  it("clears randomized seats before preparing the next match", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    room.receive("lobby-settings", host, { randomizePositions: true });
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").members.every((member) => member.seat !== null)).toBe(true);

    room.receive("match-return-to-lobby", host);

    const readyRoom = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(readyRoom.phase).toBe("lobby");
    expect(readyRoom.settings.randomizePositions).toBe(true);
    expect(readyRoom.members.every((member) => member.participating && member.seat === null && !member.ready)).toBe(true);
  });

  it("keeps the earliest participants when a random-position map shrinks", () => {
    const room = createRoom(4);
    const host = join(room, "host");
    join(room, "second");
    join(room, "third");
    join(room, "fourth");

    room.receive("lobby-settings", host, { randomizePositions: true });
    room.receive("lobby-map", host, { mapCode: TEST_MAP_CODE });

    const state = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(state.members.map((member) => [member.sessionId, member.participating, member.seat])).toEqual([
      ["host", true, null],
      ["second", true, null],
      ["third", false, null],
      ["fourth", false, null]
    ]);
  });

  it("rejects a step timer longer than the match timer without changing other settings or readiness", () => {
    const room = createRoom(2);
    const host = join(room, "host");
    join(room, "other");
    room.receive("lobby-settings", host, { turnTimeSeconds: 120 });
    room.receive("lobby-ready", host, { ready: true });
    const broadcastsBefore = room.broadcasts.length;

    room.receive("lobby-settings", host, { matchTimeMinutes: 1, randomizePositions: true });
    expect(lastSent<{ message: string }>(host, "lobby-error").message).toContain("步时不能大于局时");
    expect(room.broadcasts).toHaveLength(broadcastsBefore);
    let state = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(state.settings).toMatchObject({ turnTimeSeconds: 120, matchTimeMinutes: 30, randomizePositions: false });
    expect(state.members.find((member) => member.sessionId === "host")).toMatchObject({ ready: true, seat: 1 });

    room.receive("lobby-settings", host, { matchTimeMinutes: 1, turnTimeSeconds: 60 });
    state = lastBroadcast<LobbyRoomState>(room, "room-state");
    expect(state.settings).toMatchObject({ turnTimeSeconds: 60, matchTimeMinutes: 1 });
    expect(state.members.find((member) => member.sessionId === "host")?.ready).toBe(false);

    const broadcastsAfterValid = room.broadcasts.length;
    room.receive("lobby-settings", host, { turnTimeSeconds: 120, friendlyFire: true });
    expect(lastSent<{ message: string }>(host, "lobby-error").message).toContain("步时不能大于局时");
    expect(room.broadcasts).toHaveLength(broadcastsAfterValid);
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").settings.friendlyFire).toBe(false);

    room.receive("lobby-settings", host, { matchTimeMinutes: 0, turnTimeSeconds: 120, randomizePositions: true });
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").settings).toMatchObject({
      matchTimeMinutes: 0,
      turnTimeSeconds: 120,
      randomizePositions: true
    });
  });

  it("hands the cached board to a connected player before announcing the new host", async () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    room.receive("host-snapshot", host, { state: { sequence: 7 } });
    peer.sent.length = 0;

    await leave(room, host);

    expect(lastBroadcast<LobbyRoomState>(room, "room-state").members.find((member) => member.accountId === "account-host"))
      .toMatchObject({ sessionId: "", connected: false, seat: 1 });

    const snapshotIndex = peer.sent.findIndex((message) => message.type === "host-snapshot"
      && (message.payload as { handoff?: boolean }).handoff === true);
    const handoffIndex = peer.sent.findIndex((message) => message.type === "room-control-handoff");
    expect(snapshotIndex).toBeGreaterThanOrEqual(0);
    expect(handoffIndex).toBeGreaterThan(snapshotIndex);
    expect(lastSent<LobbyRolePayload>(peer, "room-role")).toMatchObject({ canControl: false, isHost: false });
    acknowledgeHandoff(room, peer);
    const hostIndex = peer.sent.findIndex((message) => message.type === "room-host"
      && (message.payload as { sessionId?: string }).sessionId === "peer");
    expect(hostIndex).toBeGreaterThan(handoffIndex);
    expect(lastSent<{ sessionId: string }>(peer, "room-host").sessionId).toBe("peer");

    room.receive("host-snapshot", peer, { state: { sequence: 8 } });
    const late = join(room, "late");
    room.receive("room-sync", late);
    expect(lastSent<{ state: { sequence: number }; handoff?: boolean }>(late, "host-snapshot"))
      .toMatchObject({ state: { sequence: 8 } });
    expect(lastSent<{ handoff?: boolean }>(late, "host-snapshot").handoff).not.toBe(true);
  });

  it("recovers when the first host drops before sending any board snapshot", async () => {
    const room = createRoom(2);
    const host = join(room, "host");
    const peer = join(room, "peer");
    room.receive("lobby-ready", host, { ready: true });
    room.receive("lobby-ready", peer, { ready: true });
    peer.sent.length = 0;

    await leave(room, host);

    const startIndex = peer.sent.findIndex((message) => message.type === "match-start");
    const handoffIndex = peer.sent.findIndex((message) => message.type === "room-control-handoff");
    expect(startIndex).toBeGreaterThanOrEqual(0);
    expect(handoffIndex).toBeGreaterThan(startIndex);
    acknowledgeHandoff(room, peer);
    room.receive("room-sync", peer);
    expect(lastSent<{ sessionId: string }>(peer, "room-host").sessionId).toBe("peer");
    expect(peer.sent.some((message) => message.type === "snapshot-request")).toBe(true);

    room.receive("host-snapshot", peer, { state: { sequence: 0 } });
    const late = join(room, "late");
    room.receive("room-sync", late);
    expect(lastSent<{ state: { sequence: number } }>(late, "host-snapshot").state.sequence).toBe(0);
  });

  it("lets a departed player reclaim their seat and bootstrap an empty-cache room", async () => {
    const room = createRoom(2);
    const host = join(room, "old", "棋手", "stable-account");
    room.receive("lobby-ready", host, { ready: true });

    await leave(room, host);
    const replacement = join(room, "new", "棋手", "stable-account");
    replacement.sent.length = 0;
    room.receive("room-sync", replacement);

    expect(replacement.sent.map((message) => message.type))
      .toEqual(["room-role", "room-state", "room-host", "match-start", "room-control-handoff"]);
    acknowledgeHandoff(room, replacement);
    expect(lastSent<Record<string, unknown>>(replacement, "room-role"))
      .toMatchObject({ seat: 1, participating: true, isHost: true, playerId: "player-1" });
    room.receive("host-snapshot", replacement, { state: { sequence: 0 } });
    const spectator = join(room, "spectator");
    room.receive("room-sync", spectator);
    expect(lastSent<{ state: { sequence: number } }>(spectator, "host-snapshot").state.sequence).toBe(0);
  });

  it("lets a refreshing tab reclaim control during the grace window without a late leave revoking it", async () => {
    const room = createRoom(2);
    const reconnectKey = "stable-original-tab";
    const original = join(room, "old", "棋手", "stable-account", reconnectKey);
    const backup = join(room, "backup", "棋手", "stable-account");
    room.receive("lobby-ready", original, { ready: true });
    room.allowReconnectionTime = 30;
    const pendingReconnection = new Deferred<Client>();
    vi.spyOn(room, "allowReconnection").mockReturnValue(pendingReconnection);

    dropSocket(room, original);
    const leaving = room.onLeave(original, 1006);
    expect(lastSent<LobbyRolePayload>(backup, "room-role").canControl).toBe(false);
    const replacement = join(room, "new", "棋手", "stable-account", reconnectKey);
    room.receive("room-sync", replacement);
    acknowledgeHandoff(room, replacement);
    room.receive("host-snapshot", replacement, { state: { sequence: 1 } });
    pendingReconnection.reject(new Error("old socket expired"));
    await leaving;

    expect(lastSent<{ sessionId: string }>(replacement, "room-host").sessionId).toBe("new");
    const late = join(room, "late");
    room.receive("room-sync", late);
    expect(lastSent<{ state: { sequence: number } }>(late, "host-snapshot").state.sequence).toBe(1);
    expect(lastBroadcast<LobbyRoomState>(room, "room-state").members.filter(
      (member) => member.accountId === "stable-account"
    )).toHaveLength(1);
  });

  it("hands control to a same-tab refresh before the old socket leaves", async () => {
    const room = createRoom(2);
    room.allowReconnectionTime = 30;
    const reconnectKey = "same-desktop-tab";
    const original = join(room, "original", "棋手", "shared-account", reconnectKey);
    const phone = join(room, "phone", "棋手", "shared-account", "another-mobile-tab");
    room.receive("lobby-ready", original, { ready: true });
    room.receive("host-snapshot", original, { state: { sequence: 4 } });

    const refreshed = join(room, "refreshed", "棋手", "shared-account", reconnectKey);
    expect(lastSent<LobbyRolePayload>(original, "room-role").canControl).toBe(false);
    expect(lastSent<LobbyRolePayload>(refreshed, "room-role").canControl).toBe(false);
    expect(lastSent(refreshed, "room-control-handoff")).toMatchObject({ sequence: 4 });
    acknowledgeHandoff(room, refreshed);
    expect(lastSent<LobbyRolePayload>(refreshed, "room-role")).toMatchObject({ canControl: true, seat: 1, isHost: true });
    expect(lastSent<LobbyRolePayload>(phone, "room-role")).toMatchObject({ canControl: false, isHost: false });
    room.receive("host-snapshot", original, { state: { sequence: 5 } });
    room.receive("room-sync", phone);
    expect(lastSent(phone, "host-snapshot")).toMatchObject({ state: { sequence: 4 } });

    const pendingReconnection = new Deferred<Client>();
    vi.spyOn(room, "allowReconnection").mockReturnValue(pendingReconnection);
    dropSocket(room, original);
    const departure = room.onLeave(original, 1006);
    room.clients.push(original);
    pendingReconnection.resolve(original);
    await departure;

    expect(lastSent<LobbyRolePayload>(original, "room-role").canControl).toBe(false);
    expect(lastSent<LobbyRolePayload>(refreshed, "room-role")).toMatchObject({ canControl: true, seat: 1, isHost: true });
  });

  it("transfers control after reconnect grace and leaves a late native reconnection read-only", async () => {
    const room = createRoom(2);
    room.allowReconnectionTime = 30;
    vi.useFakeTimers();
    try {
      const original = join(room, "original", "棋手", "shared-account", "reconnect-desktop");
      const backup = join(room, "backup", "棋手", "shared-account", "reconnect-mobile-");
      room.receive("lobby-ready", original, { ready: true });
      const nativeReconnection = new Deferred<Client>();
      vi.spyOn(room, "allowReconnection").mockReturnValue(nativeReconnection);

      dropSocket(room, original);
      const departure = room.onLeave(original, 1006);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(backup.sent.some(({ type }) => type === "room-control-handoff")).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      acknowledgeHandoff(room, backup);
      expect(lastSent<LobbyRolePayload>(backup, "room-role")).toMatchObject({ canControl: true, isHost: true });

      room.clients.push(original);
      nativeReconnection.resolve(original);
      await departure;
      expect(lastSent<LobbyRolePayload>(original, "room-role")).toMatchObject({ canControl: false, isHost: false });
      expect(lastSent<LobbyRolePayload>(backup, "room-role")).toMatchObject({ canControl: true, isHost: true });
    } finally {
      room.onDispose();
      vi.useRealTimers();
    }
  });

  it("replays a trusted handoff to a new host without accepting old commands or stale snapshots", async () => {
    const room = createRoom(2);
    const original = join(room, "old", "棋手", "stable-account");
    room.receive("lobby-ready", original, { ready: true });
    room.receive("host-snapshot", original, { state: { sequence: 5 } });

    const replacement = join(room, "new", "棋手", "stable-account");
    await leave(room, original);
    replacement.sent.length = 0;
    room.receive("host-snapshot", original, { state: { sequence: 6 } });
    room.receive("player-intent", original, { command: { type: "end-action-phase", commandId: "old-device", expectedSequence: 5 } });
    expect(lastSent(original, "intent-rejected")).toMatchObject({ commandId: "old-device" });
    room.receive("room-sync", replacement);
    expect(replacement.sent.map((message) => message.type))
      .toEqual(["room-role", "room-state", "room-host", "host-snapshot", "room-control-handoff"]);
    expect(lastSent<{ handoff?: boolean; state: { sequence: number } }>(replacement, "host-snapshot"))
      .toMatchObject({ handoff: true, state: { sequence: 5 } });
    expect(lastSent<LobbyRolePayload>(replacement, "room-role").canControl).toBe(false);
    room.receive("host-snapshot", replacement, { state: { sequence: 6 } });
    expect(lastSent(replacement, "snapshot-rejected")).toMatchObject({ reason: "host-not-authoritative" });

    acknowledgeHandoff(room, replacement);
    room.receive("host-snapshot", replacement, { state: { sequence: 4 } });
    const late = join(room, "late");
    room.receive("room-sync", late);
    expect(lastSent<{ state: { sequence: number } }>(late, "host-snapshot").state.sequence).toBe(5);
    room.receive("host-snapshot", replacement, { state: { sequence: 6 } });
    expect(lastSent<{ state: { sequence: number } }>(late, "host-snapshot").state.sequence).toBe(6);
  });
});
