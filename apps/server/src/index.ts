import {
  DEFAULT_LOBBY_SETTINGS,
  MAX_ROOM_CAPACITY,
  PLAYER_COLOR_OPTIONS,
  applyIntent,
  getLegalIntents
} from "@numeral-lord/game-core/node";
import { coreTerrainCatalog, parseMapCode, serializeMapCode, validateModSettings } from "@numeral-lord/core-content";
import type {
  CellId,
  GameCommand,
  GameIntent,
  GameState,
  LobbyMember,
  LobbyModSettings,
  LobbyRoomState,
  LobbySettings,
  MatchHistoryChunk,
  MatchHistoryCommand,
  MatchStartPayload,
  MatchConditionCatalog,
  PlayerId,
  TerrainCatalog,
  UnitId,
  UnitCatalog
} from "@numeral-lord/game-core/node";
import { CloseCode, Room, Server, WebSocketTransport, matchMaker, type Client } from "colyseus";
import { ROOM_RETENTION_MS, RestoredMatch, RoomCheckpoint, restoreMatches } from "./room-recovery.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SafeLobbyRoom } from "./lobby-room.js";
import {
  initializeWorkshopStore,
  isWorkshopEnabled,
  resolvePlayerIdentity,
  saveUploadedTerrainAsset,
  startWorkshopAssetCleanupScheduler,
  WorkshopInputError,
  WorkshopRoom,
  unavailableTerrainModIds,
  type WorkshopUserIdentity
} from "./workshop.js";
import { defaultWorkshopDataDirectory, getTerrainAssetContentType, workshopTerrainAssetDirectory } from "./workshop-assets.js";

/** The relay validates map structure but never bundles or executes terrain Mods. */
const relayMapCatalogs = {
  terrains: coreTerrainCatalog,
  // Unknown Mod IDs/settings may be transported safely; clients that actually
  // start a match load current definitions directly from the Workshop DB.
  allowUnknownTerrainMods: true
};

export { getLegalIntents };

/**
 * Colyseus' ws transport defaults to only 4 KiB for messages sent by clients.
 * Even the built-in 81-cell board takes about 6.5 KiB as a host-snapshot, so
 * that default closes the host socket with WebSocket code 1009 on the first
 * sync. Keep an explicit bounded limit for larger user maps and workshop
 * uploads rather than disabling the receiver's size protection.
 */
export const MAX_CLIENT_MESSAGE_BYTES = 1024 * 1024;
const MAX_TERRAIN_ASSET_BYTES = 128 * 1024;
const CONTROLLER_RECONNECT_GRACE_MS = 4_000;

interface MutableLobbyMember {
  readonly accountId: string;
  readonly displayName: string;
  controllerSessionId: string | null;
  recovery?: ControllerRecovery;
  seat: number | null;
  participating: boolean;
  playerColorId: string | null;
  ready: boolean;
  joinOrder: number;
}

interface RoomConnection {
  readonly member: MutableLobbyMember;
  readonly reconnectKey: string | undefined;
}

interface ControllerRecovery {
  readonly sessionId: string;
  readonly reconnectKey: string | undefined;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ControlHandoff {
  readonly handoffId: number;
  readonly sequence: number;
}

interface CachedHostSnapshot {
  readonly payload: Record<string, unknown>;
  readonly sequence: number;
}

interface RoomCreateOptions {
  restore?: unknown;
  allowReconnectionTime?: number;
  mapCode?: string;
  maxClients?: number;
  metadata?: unknown;
}

/** Relay metadata used by the browser to keep player ownership deterministic. */
export class PvpRelayRoom extends Room {
  private static readonly ROOM_SYNC_COOLDOWN_MS = 750;
  private static readonly MATCH_HISTORY_CHUNK_SIZE = 64;

  private hostAccountId: string | undefined;
  private authoritativeHostSessionId: string | undefined;
  private readonly members = new Map<string, MutableLobbyMember>();
  private readonly connections = new Map<string, RoomConnection>();
  private readonly controlHandoffs = new Map<string, ControlHandoff>();
  private readonly freshSnapshotReceivers = new Map<string, number>();
  private nextHandoffId = 0;
  allowReconnectionTime = 0;
  private readonly lastRoomSyncAtBySession = new Map<string, number>();
  private phase: LobbyRoomState["phase"] = "lobby";
  private mapPlayerCount = 0;
  private mapCode = "";
  private mapName = "";
  private requiredTerrainModIds: readonly string[] = [];
  private roomModSettings: LobbyModSettings = {};
  private settings: LobbySettings = DEFAULT_LOBBY_SETTINGS;
  private matchStartedAtEpochMs: number | null = null;
  private startingMatch = false;
  private nextJoinOrder = 0;
  private lastLobbyListingSignature = "";
  private roomCreationMetadata: Record<string, unknown> = {};
  private latestHostSnapshot: CachedHostSnapshot | undefined;
  /** Re-sendable initial state seed if the first host disappears before its first snapshot. */
  private matchStartPayload: MatchStartPayload | undefined;
  private readonly matchHistory: MatchHistoryCommand[] = [];
  private matchHistoryRevision = 0;
  private matchHistoryReplaceFrom: number | undefined;
  private checkpoint: RoomCheckpoint | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private idleDeadline: number | undefined;
  private stopping = false;

  private get hostSessionId(): string | undefined {
    return this.hostAccountId ? this.members.get(this.hostAccountId)?.controllerSessionId ?? undefined : undefined;
  }

  override async onAuth(_client: Client, options: Record<string, unknown>): Promise<WorkshopUserIdentity> {
    return resolvePlayerIdentity(options.name);
  }

  override onCreate(options: RoomCreateOptions): void {
    if (typeof options.mapCode !== "string" || options.mapCode.trim() === "") {
      throw new Error("创建房间必须明确提供地图码。");
    }
    const initialMap = parseMapCode(options.mapCode, relayMapCatalogs);
    this.roomCreationMetadata = isRecord(options.metadata) ? options.metadata : {};
    this.mapCode = serializeMapCode(initialMap, relayMapCatalogs);
    this.mapName = initialMap.name;
    this.mapPlayerCount = initialMap.players;
    this.requiredTerrainModIds = initialMap.requiredTerrainModIds;
    this.roomModSettings = {};
    this.settings = { ...DEFAULT_LOBBY_SETTINGS };
    this.maxClients = MAX_ROOM_CAPACITY;
    if (options.allowReconnectionTime) {
      this.allowReconnectionTime = Math.min(options.allowReconnectionTime, 40);
    }
    this.setMetadata({
      ...this.roomCreationMetadata,
      visibility: "public",
      phase: this.phase,
      mapName: this.mapName,
      mapPlayerCount: this.mapPlayerCount,
      requiredTerrainModIds: this.requiredTerrainModIds,
      playerCount: 0,
      openSeats: this.mapPlayerCount,
      hostName: ""
    });

    if (options.restore instanceof RestoredMatch) {
      const saved = options.restore.data;
      this.roomId = saved.roomId;
      this.phase = "playing";
      this.matchStartPayload = saved.start;
      this.matchStartedAtEpochMs = saved.start.startedAtEpochMs;
      this.settings = saved.start.settings;
      this.roomModSettings = saved.start.roomModSettings ?? {};
      this.latestHostSnapshot = saved.snapshot;
      this.matchHistoryRevision = saved.revision;
      this.matchHistoryReplaceFrom = saved.replaceFrom;
      for (const command of saved.history) this.matchHistory.push(command);
      for (const player of saved.start.assignments) {
        this.members.set(player.accountId, {
          accountId: player.accountId, displayName: player.displayName ?? player.playerId, seat: player.seat,
          playerColorId: player.playerColorId ?? null, participating: true, ready: true,
          controllerSessionId: null, joinOrder: ++this.nextJoinOrder
        });
      }
      this.idleDeadline = saved.expiresAt;
      this.broadcastRoomState();
    }

    // The server owns room membership and setup, while game-core remains the
    // authority for board rules in the host client.
    this.onMessage("player-intent", (client, rawPayload: unknown = {}) => {
      const payload = isRecord(rawPayload) ? rawPayload : {};
      const member = this.controllingMember(client.sessionId);
      if (this.phase !== "playing" || !this.authoritativeHostSessionId
        || !member?.participating || member.seat === null) {
        const commandId = isRecord(payload.command) && typeof payload.command.commandId === "string"
          ? payload.command.commandId
          : undefined;
        console.warn("PvP intent rejected by relay", {
          roomId: this.roomId,
          sessionId: client.sessionId,
          phase: this.phase,
          hasAuthoritativeHost: this.authoritativeHostSessionId !== undefined,
          participating: member?.participating ?? false,
          seat: member?.seat ?? null,
          commandId
        });
        client.send("intent-rejected", { commandId, reason: "room-not-ready-or-player-ineligible" });
        return;
      }
      const playerId = playerIdForSeat(member.seat);
      const command = sanitizeRelayedCommand(payload.command, playerId);
      const parentCommandId = payload.parentCommandId === undefined || payload.parentCommandId === null
        ? null
        : typeof payload.parentCommandId === "string" && payload.parentCommandId.length <= 128
          ? payload.parentCommandId
          : undefined;
      if (!command || parentCommandId === undefined) {
        client.send("intent-rejected", {
          commandId: isRecord(payload.command) && typeof payload.command.commandId === "string"
            ? payload.command.commandId.slice(0, 128)
            : undefined,
          reason: "invalid-command-payload"
        });
        return;
      }
      console.info("PvP intent relayed", {
        roomId: this.roomId,
        sessionId: client.sessionId,
        seat: member.seat,
        playerId,
        commandType: isRecord(command) ? command.type : typeof command,
        commandId: isRecord(command) ? command.commandId : undefined,
        expectedSequence: isRecord(command) ? command.expectedSequence : undefined,
        hostSessionId: this.hostSessionId
      });
      // Concessions can arrive during another player's move. Only the authority
      // orders them against its latest board and publishes the settled snapshot.
      if (command.type === "surrender") {
        const host = this.clients.find(peer => peer.sessionId === this.authoritativeHostSessionId);
        if (!host || payload.startedAtEpochMs !== this.matchStartedAtEpochMs) {
          client.send("intent-rejected", { commandId: command.commandId, reason: "match-changed" });
          return;
        }
        host.send("player-intent", { parentCommandId, command, playerId });
        return;
      }
      this.broadcast("player-intent", { parentCommandId, command, playerId }, { except: client });
    });
    this.onMessage("match-history-append", (client, payload: unknown) => {
      this.appendMatchHistory(client, payload);
    });
    this.onMessage("match-history-request", (client, payload: unknown) => {
      this.sendMatchHistory(client, payload);
    });
    this.onMessage("host-snapshot", (client, payload: Record<string, unknown> = {}) => {
      if (this.phase !== "playing" || client.sessionId !== this.hostSessionId) return;
      if (client.sessionId !== this.authoritativeHostSessionId) {
        console.warn("PvP host snapshot rejected: host is not authoritative", {
          roomId: this.roomId,
          sessionId: client.sessionId,
          authoritativeHostSessionId: this.authoritativeHostSessionId
        });
        client.send("snapshot-rejected", { reason: "host-not-authoritative" });
        return;
      }
      const receivedAtEpochMs = Date.now();
      const snapshot = this.validateSnapshot(payload, receivedAtEpochMs);
      if (!snapshot) {
        console.warn("PvP host snapshot ignored", {
          roomId: this.roomId,
          sessionId: client.sessionId,
          receivedSequence: isRecord(payload.state) ? payload.state.sequence : undefined,
          cachedSequence: this.latestHostSnapshot?.sequence,
          reason: "invalid-or-stale"
        });
        return;
      }
      const previousSequence = this.latestHostSnapshot?.sequence;
      this.latestHostSnapshot = snapshot;
      this.checkpoint?.schedule();
      if (previousSequence !== snapshot.sequence || typeof payload.resolvedCommandId === "string") {
        console.info("PvP host snapshot accepted", {
          roomId: this.roomId,
          sessionId: client.sessionId,
          previousSequence: previousSequence ?? null,
          sequence: snapshot.sequence,
          resolvedCommandId: typeof payload.resolvedCommandId === "string" ? payload.resolvedCommandId : undefined
        });
      }
      // Local-first command replication keeps snapshots out of the normal
      // action path. Only initial join, handoff, or explicit conflict repair
      // fans a full board out to the room.
      const outgoing = { ...snapshot.payload, serverSentAtEpochMs: receivedAtEpochMs };
      if (payload.cacheOnly !== true || payload.reconcile === true) {
        this.broadcast("host-snapshot", outgoing, { except: client });
        this.freshSnapshotReceivers.clear();
      } else {
        for (const receiver of this.clients) {
          const syncedSequence = this.freshSnapshotReceivers.get(receiver.sessionId);
          if (syncedSequence !== undefined && syncedSequence < snapshot.sequence) {
            if (receiver !== client) receiver.send("host-snapshot", outgoing);
            this.freshSnapshotReceivers.delete(receiver.sessionId);
          }
        }
      }
    });
    this.onMessage("command-conflict", (client, payload: Record<string, unknown> = {}) => {
      if (this.phase !== "playing" || !this.connections.has(client.sessionId)) return;
      const host = this.clients.find((candidate) => candidate.sessionId === this.authoritativeHostSessionId);
      if (!host) return;
      host.send("command-conflict", {
        sessionId: client.sessionId,
        sequence: payload.sequence,
        commandHeadId: typeof payload.commandHeadId === "string" ? payload.commandHeadId : null
      });
    });
    this.onMessage("snapshot-check", (client, payload: Record<string, unknown> = {}) => {
      if (this.phase !== "playing" || !this.connections.has(client.sessionId)
        || client.sessionId === this.hostSessionId) return;
      const clientSequence = payload.sequence;
      if (typeof clientSequence !== "number" || !Number.isSafeInteger(clientSequence) || clientSequence < 0) return;
      if (!this.latestHostSnapshot) {
        // The client already received match-start to enter play. Replaying it
        // on every check resets its local board and can make the match
        // impossible to advance while the host's first snapshot is missing.
        this.requestHostSnapshot(client.sessionId);
      } else if (clientSequence < this.latestHostSnapshot.sequence) {
        this.sendCachedSnapshot(client);
      } else if (clientSequence > this.latestHostSnapshot.sequence) {
        // The cached relay copy can lag only during host handoff or a missed
        // publication. Ask the authority to refresh it; never roll the client back.
        this.requestHostSnapshot(client.sessionId);
      }
    });
    this.onMessage("lobby-ready", (client, payload: Record<string, unknown> = {}) => {
      const member = this.controllingMember(client.sessionId);
      if (this.phase !== "lobby" || !member?.participating) return;
      member.ready = payload.ready === true;
      this.broadcastRoomState();
      this.startWhenReady();
    });
    this.onMessage("lobby-settings", (client, payload: Record<string, unknown> = {}) => {
      if (this.phase !== "lobby" || !this.canManageRoom(client.sessionId)) return;
      this.updateSettings(client, payload);
    });
    this.onMessage("lobby-map", (client, payload: Record<string, unknown> = {}) => {
      if (this.phase !== "lobby" || !this.canManageRoom(client.sessionId)) return;
      this.selectMap(client, payload.mapCode);
    });
    this.onMessage("lobby-mod-settings", (client, payload: Record<string, unknown> = {}) => {
      if (this.phase !== "lobby" || !this.canManageRoom(client.sessionId)) return;
      this.updateModSettings(client, payload.modSettings);
    });
    this.onMessage("lobby-seat", (client, payload: Record<string, unknown> = {}) => {
      if (this.phase !== "lobby") return;
      const member = this.controllingMember(client.sessionId);
      if (!member) return;
      this.chooseSeat(client, member, payload.seat);
    });
    this.onMessage("lobby-color", (client, payload: Record<string, unknown> = {}) => {
      if (this.phase !== "lobby") return;
      const member = this.controllingMember(client.sessionId);
      if (!member?.participating) return;
      const colorId = typeof payload.playerColorId === "string" ? payload.playerColorId : "";
      if (!PLAYER_COLOR_OPTIONS.some((color) => color.id === colorId)) {
        this.sendError(client, "这个棋子花色不存在。");
        return;
      }
      if ([...this.members.values()].some((candidate) => candidate !== member
        && candidate.participating && candidate.playerColorId === colorId)) {
        this.sendError(client, "这个棋子花色已经被其他参战玩家选了。");
        return;
      }
      member.playerColorId = colorId;
      member.ready = false;
      this.broadcastRoomState();
    });
    this.onMessage("lobby-participation", (client, payload: Record<string, unknown> = {}) => {
      if (this.phase !== "lobby") return;
      const member = this.controllingMember(client.sessionId);
      if (!member) return;
      this.chooseParticipation(client, member, payload.participating === true);
    });
    this.onMessage("lobby-assign", (client, payload: Record<string, unknown> = {}) => {
      if (this.phase !== "lobby" || !this.canManageRoom(client.sessionId)) return;
      this.assignMember(client, payload);
    });
    this.onMessage("match-return-to-lobby", (client) => {
      if (this.phase !== "playing") return;
      if (!this.canManageRoom(client.sessionId)) {
        this.sendError(client, "只有房主可以结束对局并返回准备房间。");
        return;
      }
      this.returnToLobby();
    });
    this.onMessage("room-control-ready", (client, payload: unknown) => {
      this.completeControlHandoff(client, payload);
    });
    this.onMessage("room-sync", (client) => {
      if (!this.connections.has(client.sessionId)) return;
      const now = Date.now();
      const lastSyncAt = this.lastRoomSyncAtBySession.get(client.sessionId);
      if (lastSyncAt !== undefined && now - lastSyncAt < PvpRelayRoom.ROOM_SYNC_COOLDOWN_MS) return;
      this.lastRoomSyncAtBySession.set(client.sessionId, now);

      this.sendClientContext(client);
      if (this.phase !== "playing") return;
      // A new connection may have missed an intent whose board has yet to
      // reach the cache. Deliver the next newer snapshot to that socket once.
      if (lastSyncAt === undefined && client.sessionId !== this.authoritativeHostSessionId) {
        this.freshSnapshotReceivers.set(client.sessionId, this.latestHostSnapshot?.sequence ?? -1);
      }
      if (this.controlHandoffs.has(client.sessionId)) {
        this.offerControlHandoff(client);
      } else if (client.sessionId === this.authoritativeHostSessionId) {
        if (!this.latestHostSnapshot) client.send("snapshot-request", { sessionId: client.sessionId });
      } else if (!this.sendCachedSnapshot(client)) {
        this.sendMatchStart(client);
        this.requestHostSnapshot(client.sessionId);
      }
    });
  }

  private appendMatchHistory(client: Client, input: unknown): void {
    const match = this.matchStartPayload;
    if (!match || this.phase !== "playing" || client.sessionId !== this.authoritativeHostSessionId
      || client.sessionId !== this.hostSessionId
      || !isRecord(input) || input.startedAtEpochMs !== match.startedAtEpochMs
      || !isRecord(input.command)
      || (input.parentCommandId !== null && (typeof input.parentCommandId !== "string" || input.parentCommandId.length > 128))) return;
    const rawCommand = input.command;
    const actorId = match.assignments.find(({ playerId }) => playerId === rawCommand.actorId)?.playerId;
    if (!actorId) return;
    const command = sanitizeRelayedCommand(rawCommand, actorId as PlayerId);
    if (!command) return;

    let index = this.matchHistoryIndex(command.expectedSequence);
    if (this.matchHistory[index]?.commandId === command.commandId) return;
    let replaceFrom = index < this.matchHistory.length ? command.expectedSequence : undefined;
    const previous = this.matchHistory[index - 1];
    if (previous && previous.expectedSequence === command.expectedSequence - 1
      && previous.commandId !== input.parentCommandId) {
      // A handed-off host can have a different predecessor. Its missing
      // authoritative branch cannot be reconstructed from the old prefix.
      index = 0;
      replaceFrom = 0;
    }
    if (replaceFrom !== undefined) {
      this.matchHistory.length = index;
      this.matchHistoryRevision += 1;
      this.matchHistoryReplaceFrom = Math.min(this.matchHistoryReplaceFrom ?? replaceFrom, replaceFrom);
    }

    const sourceCellId = typeof input.sourceCellId === "string" && input.sourceCellId.length <= 80
      ? input.sourceCellId as CellId : undefined;
    const accepted: MatchHistoryCommand = { ...command, ...(sourceCellId ? { sourceCellId } : {}) };
    this.matchHistory.push(accepted);
    this.checkpoint?.schedule();
    const chunk: MatchHistoryChunk = {
      startedAtEpochMs: match.startedAtEpochMs,
      revision: this.matchHistoryRevision,
      commands: [accepted],
      ...(replaceFrom === undefined ? {} : { replaceFrom })
    };
    this.broadcast("match-history-chunk", chunk);
  }

  private sendMatchHistory(client: Client, input: unknown): void {
    const match = this.matchStartPayload;
    if (!match || this.phase !== "playing" || !this.connections.has(client.sessionId) || !isRecord(input)
      || input.startedAtEpochMs !== match.startedAtEpochMs
      || typeof input.fromSequence !== "number" || !Number.isSafeInteger(input.fromSequence) || input.fromSequence < 0) return;
    const replaceFrom = (input.revision ?? 0) === this.matchHistoryRevision ? undefined : this.matchHistoryReplaceFrom;
    const fromSequence = Math.min(input.fromSequence, replaceFrom ?? input.fromSequence);
    const index = this.matchHistoryIndex(fromSequence);
    const next = index + PvpRelayRoom.MATCH_HISTORY_CHUNK_SIZE;
    const nextFrom = this.matchHistory[next]?.expectedSequence;
    const chunk: MatchHistoryChunk = {
      startedAtEpochMs: match.startedAtEpochMs,
      revision: this.matchHistoryRevision,
      commands: this.matchHistory.slice(index, next),
      ...(replaceFrom === undefined ? {} : { replaceFrom }),
      ...(nextFrom === undefined ? {} : { nextFrom })
    };
    client.send("match-history-chunk", chunk);
  }

  private matchHistoryIndex(sequence: number): number {
    let low = 0;
    let high = this.matchHistory.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.matchHistory[middle]!.expectedSequence < sequence) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private validateSnapshot(payload: Record<string, unknown>, receivedAtEpochMs: number): CachedHostSnapshot | undefined {
    const state = payload.state;
    const sequence = isRecord(state) ? state.sequence : undefined;
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0) return;
    if (this.latestHostSnapshot && sequence < this.latestHostSnapshot.sequence) return;
    const hostSentAtEpochMs = payload.hostSentAtEpochMs;
    const offset = typeof hostSentAtEpochMs === "number" && Number.isFinite(hostSentAtEpochMs)
      ? receivedAtEpochMs - hostSentAtEpochMs
      : 0;
    const clock = isRecord(payload.clock) ? payload.clock : undefined;
    // `handoff` is a server-only delivery marker, never supplied by the host.
    const { handoff: _ignoredHandoff, ...cleanPayload } = payload;
    return {
      payload: clock ? { ...cleanPayload, clock: rebaseClockEpochs(clock, offset) } : cleanPayload,
      sequence
    };
  }

  private sendCachedSnapshot(client: Client, handoff = false): boolean {
    if (!this.latestHostSnapshot) return false;
    client.send("host-snapshot", {
      ...this.latestHostSnapshot.payload,
      ...(handoff ? { handoff: true } : {}),
      serverSentAtEpochMs: Date.now()
    });
    return true;
  }

  private sendMatchStart(client: Client): boolean {
    if (!this.matchStartPayload) return false;
    client.send("match-start", this.matchStartPayload);
    return true;
  }

  private requestHostSnapshot(sessionId: string): void {
    const host = this.clients.find((candidate) => candidate.sessionId === this.authoritativeHostSessionId);
    if (host) host.send("snapshot-request", { sessionId });
  }

  private controllingMember(sessionId: string): MutableLobbyMember | undefined {
    const member = this.connections.get(sessionId)?.member;
    return member?.controllerSessionId === sessionId && !this.controlHandoffs.has(sessionId) ? member : undefined;
  }

  private canManageRoom(sessionId: string): boolean {
    const member = this.controllingMember(sessionId);
    return member !== undefined && member.accountId === this.hostAccountId;
  }

  private hasActiveConnection(member: MutableLobbyMember): boolean {
    return [...this.connections.values()].some((connection) => connection.member === member);
  }

  private offerControlHandoff(client: Client): void {
    const sequence = this.latestHostSnapshot?.sequence ?? 0;
    const previous = this.controlHandoffs.get(client.sessionId);
    const handoff = previous?.sequence === sequence ? previous : { handoffId: ++this.nextHandoffId, sequence };
    this.controlHandoffs.set(client.sessionId, handoff);
    if (this.sendCachedSnapshot(client, true) || this.sendMatchStart(client)) {
      client.send("room-control-handoff", handoff);
    }
  }

  private completeControlHandoff(client: Client, payload: unknown): void {
    const sessionId = client.sessionId;
    const handoff = this.controlHandoffs.get(sessionId);
    if (!handoff || this.phase !== "playing" || !isRecord(payload)
      || this.connections.get(sessionId)?.member.controllerSessionId !== sessionId
      || payload.handoffId !== handoff.handoffId || typeof payload.sequence !== "number"
      || !Number.isSafeInteger(payload.sequence) || payload.sequence < handoff.sequence) return;
    if (payload.sequence < (this.latestHostSnapshot?.sequence ?? 0)) {
      this.offerControlHandoff(client);
      return;
    }
    this.controlHandoffs.delete(sessionId);
    if (sessionId === this.hostSessionId) {
      this.authoritativeHostSessionId = sessionId;
      this.broadcast("room-host", { sessionId });
    }
    this.broadcastRoomState();
  }

  private roomState(): LobbyRoomState {
    const members = [...this.members.values()]
      .sort((left, right) => {
        if (left.participating !== right.participating) return left.participating ? -1 : 1;
        if (left.participating && !this.settings.randomizePositions && left.seat !== right.seat) {
          return (left.seat ?? Number.MAX_SAFE_INTEGER) - (right.seat ?? Number.MAX_SAFE_INTEGER);
        }
        return left.joinOrder - right.joinOrder;
      })
      .map((member) => this.publicMember(member));
    return {
      phase: this.phase,
      mapCode: this.mapCode,
      mapName: this.mapName,
      mapPlayerCount: this.mapPlayerCount,
      requiredTerrainModIds: this.requiredTerrainModIds,
      roomModSettings: this.roomModSettings,
      settings: this.settings,
      members,
      ...(this.matchStartedAtEpochMs === null ? {} : { startedAtEpochMs: this.matchStartedAtEpochMs })
    };
  }

  private updateRetention(): void {
    if (this.stopping) return;
    const playing = this.phase === "playing";
    this.autoDispose = !playing;
    if (!playing || this.connections.size > 0) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
      this.idleDeadline = undefined;
    } else if (!this.idleTimer) {
      this.idleDeadline ??= Date.now() + ROOM_RETENTION_MS;
      this.idleTimer = setTimeout(() => {
        if (!this.connections.size && this.phase === "playing") void this.disconnect();
      }, this.idleDeadline - Date.now()).unref();
    }
    if (!playing) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      return;
    }
    if (!process.env.PVP_RECOVERY_DIRECTORY) return;
    if (!this.checkpoint) {
      this.checkpoint = new RoomCheckpoint(process.env.PVP_RECOVERY_DIRECTORY, this.roomId, () => ({
        version: 1, roomId: this.roomId, expiresAt: this.idleDeadline ?? Date.now() + ROOM_RETENTION_MS,
        start: this.matchStartPayload!, snapshot: this.latestHostSnapshot, history: this.matchHistory,
        revision: this.matchHistoryRevision, replaceFrom: this.matchHistoryReplaceFrom
      }));
    }
    this.heartbeat ??= setInterval(() => {
      if (this.connections.size) this.checkpoint?.schedule();
    }, 60_000).unref();
    this.checkpoint.schedule();
  }

  private broadcastRoomState(): void {
    this.updateRetention();
    this.updateLobbyListingMetadata();
    for (const client of this.clients) {
      this.sendClientRole(client);
    }
    this.broadcast("room-state", this.roomState());
  }

  private sendClientContext(client: Client): void {
    this.sendClientRole(client);
    client.send("room-state", this.roomState());
    client.send("room-host", { sessionId: this.authoritativeHostSessionId });
  }

  private sendClientRole(client: Client): void {
    const member = this.connections.get(client.sessionId)?.member;
    if (!member) return;
    const canControl = this.controllingMember(client.sessionId) !== undefined;
    client.send("room-role", {
      ...this.publicMember(member),
      sessionId: client.sessionId,
      canControl,
      isHost: canControl && member.accountId === this.hostAccountId,
      ...(canControl && member.participating && member.seat !== null ? { playerId: playerIdForSeat(member.seat) } : {})
    });
  }

  private publicMember(member: MutableLobbyMember): LobbyMember {
    return {
      sessionId: member.controllerSessionId ?? "",
      accountId: member.accountId,
      displayName: member.displayName,
      connected: this.hasActiveConnection(member),
      isHost: member.accountId === this.hostAccountId,
      seat: member.seat,
      participating: member.participating,
      playerColorId: member.playerColorId,
      ready: member.ready
    };
  }

  private updateLobbyListingMetadata(): void {
    const noConnectedClients = this.connections.size === 0;
    const metadata = {
      // Keep a running room discoverable while anyone is connected. If every
      // socket drops, hide it during Colyseus' reconnect grace period: the
      // room can still be resumed by its id, but it is no longer a ghost in
      // the public lobby. A returning member makes it public again below.
      visibility: noConnectedClients ? "private" : "public",
      phase: this.phase,
      mapName: this.mapName,
      mapPlayerCount: this.mapPlayerCount,
      requiredTerrainModIds: this.requiredTerrainModIds,
      playerCount: this.participantCount(),
      openSeats: Math.max(0, this.mapPlayerCount - this.participantCount()),
      hostName: this.hostAccountId ? this.members.get(this.hostAccountId)?.displayName ?? "" : ""
    };
    const signature = JSON.stringify(metadata);
    if (signature === this.lastLobbyListingSignature) return;
    this.lastLobbyListingSignature = signature;
    void this.setMetadata({ ...this.roomCreationMetadata, protocol: "host-authoritative-relay", version: "0.2.0", ...metadata });
    // LobbyRoom removes rooms from already-connected clients when Colyseus'
    // actual private flag changes; metadata filtering alone only affects the
    // next room-list snapshot.
    void this.setPrivate(noConnectedClients);
  }

  override onJoin(client: Client, options: Record<string, unknown> = {}, identity?: WorkshopUserIdentity): void {
    if (!identity) throw new Error("玩家账号尚未就绪。");
    const reconnectKey = typeof options.reconnectKey === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(options.reconnectKey)
      ? options.reconnectKey
      : undefined;
    this.attachConnection(client, identity, reconnectKey, true);
  }

  override async onLeave(client: Client, code: number): Promise<void> {
    const connection = this.connections.get(client.sessionId);
    if (!connection) return;
    const { member, reconnectKey } = connection;
    this.connections.delete(client.sessionId);
    this.controlHandoffs.delete(client.sessionId);
    this.freshSnapshotReceivers.delete(client.sessionId);
    this.lastRoomSyncAtBySession.delete(client.sessionId);
    const mayReconnect = !this.stopping && this.allowReconnectionTime > 0 && code !== CloseCode.CONSENTED;

    if (member.controllerSessionId === client.sessionId) {
      member.controllerSessionId = null;
      const refreshed = mayReconnect && reconnectKey
        ? [...this.connections.entries()].find(([, other]) => other.member === member && other.reconnectKey === reconnectKey)
        : undefined;
      if (refreshed) {
        this.appointController(member, refreshed[0]);
      } else if (mayReconnect) {
        const recovery: ControllerRecovery = {
          sessionId: client.sessionId,
          reconnectKey,
          timer: setTimeout(() => {
            if (member.recovery !== recovery) return;
            delete member.recovery;
            this.finishMemberDisconnect(member);
            this.updateAfterDisconnect();
          }, CONTROLLER_RECONNECT_GRACE_MS)
        };
        member.recovery = recovery;
      }
    }
    this.finishMemberDisconnect(member);
    this.updateAfterDisconnect();

    if (!mayReconnect) return;
    let reconnected: Client;
    try {
      reconnected = await this.allowReconnection(client, this.allowReconnectionTime);
    } catch {
      return;
    }
    this.attachConnection(reconnected, { userId: member.accountId, displayName: member.displayName }, reconnectKey);
  }

  override onBeforeShutdown(): void {
    this.stopping = true;
    clearInterval(this.heartbeat);
    clearTimeout(this.idleTimer);
    super.onBeforeShutdown();
  }

  override async onDispose(): Promise<void> {
    clearInterval(this.heartbeat);
    clearTimeout(this.idleTimer);
    for (const member of this.members.values()) {
      if (member.recovery) clearTimeout(member.recovery.timer);
    }
    if (this.checkpoint) await (this.stopping && this.matchStartPayload ? this.checkpoint.save() : this.checkpoint.remove());
  }

  private attachConnection(client: Client, identity: WorkshopUserIdentity, reconnectKey?: string, freshJoin = false): void {
    let member = this.members.get(identity.userId);
    if (!member) {
      const defaultSeat = this.phase === "lobby" && !this.settings.randomizePositions ? this.firstOpenSeat() : null;
      const color = this.firstAvailablePlayerColor();
      const canParticipate = this.phase === "lobby" && color !== null
        && (this.settings.randomizePositions ? this.participantCount() < this.mapPlayerCount : defaultSeat !== null);
      member = {
        accountId: identity.userId,
        displayName: identity.displayName,
        controllerSessionId: null,
        seat: canParticipate ? defaultSeat : null,
        participating: canParticipate,
        playerColorId: canParticipate ? color : null,
        ready: false,
        joinOrder: this.nextJoinOrder++
      };
      this.members.set(member.accountId, member);
    }
    // A refreshed document can join while its old socket is still open. A
    // native reconnect of that old socket must not take control back.
    const controllerSessionId = member.controllerSessionId;
    const replacesController = freshJoin && controllerSessionId !== null && reconnectKey !== undefined
      && this.connections.get(controllerSessionId)?.reconnectKey === reconnectKey;
    const recovery = member.recovery;
    const reclaimsControl = controllerSessionId === null && (!recovery || recovery.sessionId === client.sessionId
      || (reconnectKey !== undefined && recovery.reconnectKey === reconnectKey));
    this.connections.set(client.sessionId, { member, reconnectKey });
    if (replacesController || reclaimsControl) {
      if (controllerSessionId !== null) {
        this.controlHandoffs.delete(controllerSessionId);
        this.freshSnapshotReceivers.delete(controllerSessionId);
      }
      if (recovery) {
        clearTimeout(recovery.timer);
        delete member.recovery;
      }
      this.appointController(member, client.sessionId);
    }
    this.refreshHost();
    this.broadcastRoomState();
    this.startWhenReady();
  }

  private finishMemberDisconnect(member: MutableLobbyMember): void {
    if (member.controllerSessionId || member.recovery) return;
    // The connection map preserves the order in which the remaining devices joined.
    const next = [...this.connections.entries()].find(([, connection]) => connection.member === member);
    if (next) {
      this.appointController(member, next[0]);
    } else if (this.phase === "lobby" || !member.participating) {
      this.members.delete(member.accountId);
    }
  }

  private appointController(member: MutableLobbyMember, sessionId: string): void {
    member.controllerSessionId = sessionId;
    if (this.phase !== "playing" || !member.participating) return;
    const client = this.clients.find((candidate) => candidate.sessionId === sessionId);
    if (client) this.offerControlHandoff(client);
  }

  private updateAfterDisconnect(): void {
    this.refreshHost();
    this.broadcastRoomState();
    this.startWhenReady();
  }

  private refreshHost(): void {
    const previousOwner = this.hostAccountId;
    const currentOwner = previousOwner ? this.members.get(previousOwner) : undefined;
    if (!currentOwner?.controllerSessionId && !currentOwner?.recovery) {
      const successor = [...this.members.values()]
        .filter((member) => member.controllerSessionId !== null)
        .sort((left, right) => Number(right.participating) - Number(left.participating)
          || left.joinOrder - right.joinOrder)[0];
      this.hostAccountId = successor?.accountId;
    }
    const sessionId = this.hostSessionId;
    if (this.phase === "lobby") {
      if (previousOwner && previousOwner !== this.hostAccountId) this.resetReady();
      if (this.authoritativeHostSessionId !== sessionId) {
        this.authoritativeHostSessionId = sessionId;
        this.broadcast("room-host", { sessionId });
      }
      return;
    }
    if (this.authoritativeHostSessionId === sessionId) return;
    if (this.authoritativeHostSessionId) {
      this.authoritativeHostSessionId = undefined;
      this.broadcast("room-host", { sessionId: undefined });
    }
    if (!sessionId || this.controlHandoffs.has(sessionId)) return;
    const client = this.clients.find((candidate) => candidate.sessionId === sessionId);
    if (client) this.offerControlHandoff(client);
  }

  private updateSettings(client: Client, payload: Record<string, unknown>): void {
    const wasRandom = this.settings.randomizePositions;
    const nextSettings: LobbySettings = {
      friendlyFire: typeof payload.friendlyFire === "boolean" ? payload.friendlyFire : this.settings.friendlyFire,
      turnTimeSeconds: clampTimer(payload.turnTimeSeconds, 10, 300, this.settings.turnTimeSeconds),
      matchTimeMinutes: clampTimer(payload.matchTimeMinutes, 1, 180, this.settings.matchTimeMinutes),
      randomizePositions: typeof payload.randomizePositions === "boolean"
        ? payload.randomizePositions
        : this.settings.randomizePositions
    };
    if (nextSettings.turnTimeSeconds !== 0 && nextSettings.matchTimeMinutes !== 0
      && nextSettings.turnTimeSeconds > nextSettings.matchTimeMinutes * 60) {
      this.sendError(client, "步时不能大于局时，请调整后再试。 ");
      return;
    }
    this.settings = nextSettings;
    if (wasRandom !== this.settings.randomizePositions) this.convertPositionMode();
    this.resetReady();
    this.updateLobbyListingMetadata();
    this.broadcastRoomState();
  }

  private selectMap(client: Client, requestedCode: unknown): void {
    if (typeof requestedCode !== "string") {
      this.sendError(client, "地图码格式不正确。 ");
      return;
    }
    let selectedMap: ReturnType<typeof parseMapCode>;
    try {
      selectedMap = parseMapCode(requestedCode, relayMapCatalogs);
    } catch {
      this.sendError(client, "地图码无法读取，请检查内容后重试。 ");
      return;
    }
    const canonicalCode = serializeMapCode(selectedMap, relayMapCatalogs);
    if (canonicalCode === this.mapCode) return;

    this.mapCode = canonicalCode;
    this.mapName = selectedMap.name;
    this.mapPlayerCount = selectedMap.players;
    this.requiredTerrainModIds = selectedMap.requiredTerrainModIds;
    this.roomModSettings = {};
    if (this.settings.randomizePositions) {
      const participants = [...this.members.values()]
        .filter((member) => member.participating)
        .sort((left, right) => left.joinOrder - right.joinOrder);
      for (const member of participants.slice(this.mapPlayerCount)) {
        member.participating = false;
        member.seat = null;
        member.playerColorId = null;
      }
    } else {
      for (const member of this.members.values()) {
        if (member.seat !== null && member.seat > this.mapPlayerCount) {
          member.seat = null;
          member.participating = false;
          member.playerColorId = null;
        }
      }
    }
    this.resetReady();
    this.updateLobbyListingMetadata();
    this.broadcastRoomState();
  }

  private updateModSettings(client: Client, rawSettings: unknown): void {
    try {
      // The message replaces the entire room override. This relay has no
      // bundled Mod schemas, so it checks declared IDs and safe JSON values;
      // clients load the current definition from the Workshop DB to validate settings.
      this.roomModSettings = validateModSettings(
        rawSettings,
        this.requiredTerrainModIds,
        undefined,
        true
      ) ?? {};
    } catch (error) {
      this.sendError(client, error instanceof Error ? error.message : "Mod 设置无效。");
      return;
    }
    this.resetReady();
    this.broadcastRoomState();
  }

  private convertPositionMode(): void {
    const participants = [...this.members.values()]
      .filter((member) => member.participating)
      .sort((left, right) => left.joinOrder - right.joinOrder)
      .slice(0, this.mapPlayerCount);
    const selected = new Set(participants);
    for (const member of this.members.values()) {
      member.participating = selected.has(member);
      if (!member.participating) member.playerColorId = null;
      member.seat = this.settings.randomizePositions || !member.participating
        ? null
        : participants.indexOf(member) + 1;
    }
  }

  private chooseSeat(client: Client, member: MutableLobbyMember, requestedSeat: unknown): void {
    if (this.settings.randomizePositions) {
      this.sendError(client, "随机位置模式只能选择参战或观战。 ");
      return;
    }
    if (requestedSeat === null) {
      member.seat = null;
      member.participating = false;
      member.playerColorId = null;
      member.ready = false;
      this.broadcastRoomState();
      return;
    }
    const seat = Number(requestedSeat);
    if (!Number.isInteger(seat) || seat < 1 || seat > this.mapPlayerCount) {
      this.sendError(client, "该地图没有这个玩家位。 ");
      return;
    }
    const occupied = [...this.members.values()].some((candidate) => candidate !== member && candidate.seat === seat);
    if (occupied) {
      this.sendError(client, `${seat} 号位已经有人。`);
      return;
    }
    const playerColorId = member.playerColorId ?? this.firstAvailablePlayerColor();
    if (!playerColorId) {
      this.sendError(client, "旧版棋子花色已用完，当前最多支持 9 位参战玩家。");
      return;
    }
    member.seat = seat;
    member.participating = true;
    member.playerColorId = playerColorId;
    member.ready = false;
    this.broadcastRoomState();
  }

  private chooseParticipation(client: Client, member: MutableLobbyMember, participating: boolean): void {
    if (!this.settings.randomizePositions) {
      this.sendError(client, "固定位置模式请直接选择具体座位。 ");
      return;
    }
    if (participating && !member.participating && this.participantCount() >= this.mapPlayerCount) {
      this.sendError(client, "参战名额已满，可以先进入观战位。 ");
      return;
    }
    const playerColorId = participating && !member.participating
      ? this.firstAvailablePlayerColor()
      : member.playerColorId;
    if (participating && !playerColorId) {
      this.sendError(client, "旧版棋子花色已用完，当前最多支持 9 位参战玩家。");
      return;
    }
    member.participating = participating;
    member.playerColorId = participating ? playerColorId! : null;
    member.seat = null;
    member.ready = false;
    this.broadcastRoomState();
  }

  private assignMember(client: Client, payload: Record<string, unknown>): void {
    const target = typeof payload.accountId === "string" ? this.members.get(payload.accountId) : undefined;
    if (!target) {
      this.sendError(client, "找不到要调整的房间成员。 ");
      return;
    }
    if (this.settings.randomizePositions) {
      this.chooseParticipation(client, target, payload.participating === true);
      return;
    }
    if (payload.seat === null) {
      target.seat = null;
      target.participating = false;
      target.playerColorId = null;
      target.ready = false;
      this.broadcastRoomState();
      return;
    }
    const seat = Number(payload.seat);
    if (!Number.isInteger(seat) || seat < 1 || seat > this.mapPlayerCount) {
      this.sendError(client, "该地图没有这个玩家位。 ");
      return;
    }
    const previousSeat = target.seat;
    const occupant = [...this.members.values()].find((candidate) => candidate !== target && candidate.seat === seat);
    const targetColor = target.playerColorId ?? occupant?.playerColorId ?? this.firstAvailablePlayerColor(target);
    if (!targetColor) {
      this.sendError(client, "旧版棋子花色已用完，当前最多支持 9 位参战玩家。");
      return;
    }
    if (occupant) {
      occupant.seat = previousSeat;
      occupant.participating = previousSeat !== null;
      if (!occupant.participating) occupant.playerColorId = null;
      occupant.ready = false;
    }
    target.seat = seat;
    target.participating = true;
    target.playerColorId = targetColor;
    target.ready = false;
    this.broadcastRoomState();
  }

  private async startWhenReady(): Promise<void> {
    if (this.phase !== "lobby" || this.startingMatch) return;
    const isReady = (participants: readonly MutableLobbyMember[]): boolean => this.hostSessionId !== undefined && participants.length > 0
      && participants.length <= this.mapPlayerCount
      && new Set(participants.map((member) => member.playerColorId)).size === participants.length
      && participants.every((member) => member.controllerSessionId !== null && member.ready && Boolean(member.playerColorId))
      && (this.settings.randomizePositions || (new Set(participants.map((member) => member.seat)).size === participants.length
        && participants.every((member) => member.seat !== null)));
    const initialParticipants = [...this.members.values()].filter((member) => member.participating);
    if (!isReady(initialParticipants)) return;
    this.startingMatch = true;
    try {
      const availability = this.requiredTerrainModIds.length
        ? this.getUnavailableServerTerrainModIds(this.requiredTerrainModIds)
        : [];
      const missing = Array.isArray(availability) ? availability : await availability;
      if (this.phase !== "lobby") return;
      if (missing.length) {
        const host = this.clients.find((client) => client.sessionId === this.hostSessionId);
        if (host) this.sendError(host, `服务器数据库中找不到地图需要的地块 Mod：${missing.join("、")}`);
        return;
      }
      let participants = [...this.members.values()].filter((member) => member.participating);
      if (!isReady(participants)) return;
      if (this.settings.randomizePositions) {
        participants = shuffle(participants);
        const randomizedSeats = shuffle(Array.from({ length: this.mapPlayerCount }, (_, index) => index + 1));
        participants.forEach((member, index) => { member.seat = randomizedSeats[index]!; });
      } else {
        participants.sort((left, right) => (left.seat ?? 0) - (right.seat ?? 0));
      }

      this.phase = "playing";
      this.matchStartedAtEpochMs = Date.now();
      this.authoritativeHostSessionId = this.hostSessionId;
      this.latestHostSnapshot = undefined;
      const payload: MatchStartPayload = {
        mapCode: this.mapCode,
        settings: this.settings,
        roomModSettings: this.roomModSettings,
        startedAtEpochMs: this.matchStartedAtEpochMs,
        assignments: participants.map((member) => ({
          accountId: member.accountId,
          seat: member.seat!,
          playerId: playerIdForSeat(member.seat!),
          displayName: member.displayName,
          ...(member.playerColorId ? { playerColorId: member.playerColorId } : {})
        }))
      };
      this.matchStartPayload = payload;
      this.broadcastRoomState();
      this.broadcast("match-start", payload);
    } catch (error) {
      const host = this.clients.find((client) => client.sessionId === this.hostSessionId);
      if (host) this.sendError(host, error instanceof Error ? `读取服务器地块 Mod 失败：${error.message}` : "读取服务器地块 Mod 失败。");
    } finally {
      this.startingMatch = false;
    }
  }

  protected getUnavailableServerTerrainModIds(
    modIds: readonly string[]
  ): Promise<readonly string[]> | readonly string[] {
    return unavailableTerrainModIds(modIds);
  }

  /** End the current online match for every member, not just the host's local board. */
  private returnToLobby(): void {
    void this.checkpoint?.remove();
    this.phase = "lobby";
    this.matchStartedAtEpochMs = null;
    this.latestHostSnapshot = undefined;
    this.matchStartPayload = undefined;
    this.matchHistory.length = 0;
    this.matchHistoryRevision = 0;
    this.matchHistoryReplaceFrom = undefined;
    this.controlHandoffs.clear();
    this.freshSnapshotReceivers.clear();
    this.lastRoomSyncAtBySession.clear();
    for (const member of this.members.values()) this.finishMemberDisconnect(member);
    this.refreshHost();
    this.resetReady();
    // Random seats were only assigned for the finished match. Participants
    // choose participate/spectate again in the lobby, not those old seats.
    if (this.settings.randomizePositions) {
      for (const member of this.members.values()) member.seat = null;
    }
    this.broadcastRoomState();
  }

  private firstOpenSeat(): number | null {
    if (this.participantCount() >= PLAYER_COLOR_OPTIONS.length) return null;
    const occupied = new Set([...this.members.values()].map((member) => member.seat));
    for (let seat = 1; seat <= this.mapPlayerCount; seat += 1) {
      if (!occupied.has(seat)) return seat;
    }
    return null;
  }

  private participantCount(): number {
    return [...this.members.values()].filter((member) => member.participating).length;
  }

  private firstAvailablePlayerColor(except?: MutableLobbyMember): string | null {
    const used = new Set([...this.members.values()]
      .filter((member) => member !== except && member.participating)
      .map((member) => member.playerColorId)
      .filter((colorId): colorId is string => colorId !== null));
    return PLAYER_COLOR_OPTIONS.find((color) => !used.has(color.id))?.id ?? null;
  }

  private resetReady(): void {
    for (const member of this.members.values()) member.ready = false;
  }

  private sendError(client: Client, message: string): void {
    client.send("lobby-error", { message });
  }
}

/**
 * Optional headless entry point for a future authoritative deployment.
 * The current PvP room deliberately does not call it: the host executes
 * game-core locally and the relay only transports commands/snapshots.
 */
export function validateIntent(
  state: GameState,
  intent: GameIntent,
  commandId: string,
  catalogs: {
    readonly terrains: TerrainCatalog;
    readonly units: UnitCatalog;
    readonly matchConditions?: MatchConditionCatalog;
  }
) {
  return applyIntent(state, intent, commandId, catalogs.terrains, catalogs.units, catalogs.matchConditions);
}

/**
 * The first online slice deliberately keeps the backend thin:
 * - Colyseus owns room discovery, seats, reconnect windows and transport.
 * - The PvP room broadcasts the host's authoritative snapshot/messages.
 * - The browser and the headless game-core remain responsible for rules.
 *
 * `validateIntent` stays exported for a later server-authoritative mode, but
 * it is not called by this relay room. A host conflict is resolved by the
 * host's snapshot, which is the contract for today's local-first PvP test.
 */
export function createGameServer(): Server {
  const gameServer = new Server({
    beforeListen: async () => {
      await matchMaker.onReady;
      await restoreMatches(restore => matchMaker.createRoom("pvp", { mapCode: restore.data.start.mapCode, restore }));
    },
    transport: new WebSocketTransport({ maxPayload: MAX_CLIENT_MESSAGE_BYTES }),
    express: (app) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      };
      app.options("/assets/terrain", (_request: unknown, response: {
        set: (headers: Readonly<Record<string, string>>) => unknown;
        sendStatus: (status: number) => unknown;
      }) => {
        response.set(corsHeaders);
        response.sendStatus(204);
      });
      app.post("/assets/terrain", async (
        request: {
          readonly headers: Readonly<Record<string, string | string[] | undefined>>;
          on: (event: string, listener: (...args: unknown[]) => void) => unknown;
        },
        response: {
          set: (headers: Readonly<Record<string, string>>) => unknown;
          status: (status: number) => { json: (value: unknown) => unknown };
        }
      ) => {
        response.set(corsHeaders);
        const fail = (status: number, error: string): void => { response.status(status).json({ error }); };
        if (!isWorkshopEnabled() || (process.env.NODE_ENV === "production" && process.env.WORKSHOP_PUBLISH_ENABLED !== "1")) {
          fail(503, "当前环境暂未开放工坊图片上传。");
          return;
        }
        const contentTypeHeader = request.headers["content-type"];
        const contentType = typeof contentTypeHeader === "string" ? contentTypeHeader.toLowerCase() : "";
        if (!["image/png", "image/webp", "image/svg+xml"].includes(contentType)) {
          fail(415, "图片仅支持 PNG、WebP 或静态 SVG 格式。");
          return;
        }
        const contentLength = Number(request.headers["content-length"]);
        if (Number.isFinite(contentLength) && contentLength > MAX_TERRAIN_ASSET_BYTES) {
          fail(413, "图片文件不能超过 128 KiB。");
          return;
        }
        try {
          const chunks: Buffer[] = [];
          let byteSize = 0;
          let tooLarge = false;
          await new Promise<void>((resolve, reject) => {
            request.on("data", (chunk: unknown) => {
              const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
              byteSize += bytes.length;
              if (byteSize > MAX_TERRAIN_ASSET_BYTES) tooLarge = true;
              else if (!tooLarge) chunks.push(bytes);
            });
            request.on("end", () => resolve());
            request.on("error", (error: unknown) => reject(error));
          });
          if (tooLarge) { fail(413, "图片文件不能超过 128 KiB。"); return; }
          const bytes = Buffer.concat(chunks);
          if (!bytes.length) { fail(400, "上传的图片内容为空。"); return; }
          if (!matchesImageContentType(bytes, contentType)) { fail(415, "图片内容与文件格式不一致。"); return; }
          const dataUrl = `data:${contentType};base64,${bytes.toString("base64")}`;
          const record = await saveUploadedTerrainAsset(dataUrl, contentType, bytes.length);
          response.status(201).json({ url: record.assetUrl, uploadId: record.uploadId });
        } catch (error) {
          fail(error instanceof WorkshopInputError ? 400 : 500,
            error instanceof Error ? error.message : "图片上传失败。");
        }
      });
      app.get("/assets/terrain/:fileName", async (
        request: { readonly params: { readonly fileName: string } },
        response: {
          sendStatus: (status: number) => unknown;
          set: (headers: Readonly<Record<string, string>>) => { send: (body: Buffer) => unknown };
        }
      ) => {
        response.set({ "Access-Control-Allow-Origin": "*" });
        const fileName = request.params.fileName;
        const contentType = getTerrainAssetContentType(fileName);
        if (!contentType) {
          response.sendStatus(404);
          return;
        }
        try {
          const asset = await readFile(join(workshopTerrainAssetDirectory(defaultWorkshopDataDirectory()), fileName));
          response.set({
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "public, max-age=31536000, immutable",
            "Content-Type": contentType,
            "X-Content-Type-Options": "nosniff",
            ...(contentType === "image/svg+xml" ? { "Content-Security-Policy": "default-src 'none'; sandbox" } : {})
          }).send(asset);
        } catch {
          response.set({ "Access-Control-Allow-Origin": "*" });
          response.sendStatus(404);
        }
      });
    }
  });

  gameServer.define("pvp", PvpRelayRoom, {
    maxClients: MAX_ROOM_CAPACITY,
    allowReconnectionTime: 30,
    metadata: {
      protocol: "host-authoritative-relay",
      version: "0.2.0"
    }
  }).enableRealtimeListing();
  gameServer.define("lobby", SafeLobbyRoom);
  // Public PvP staging must not expose anonymous source/map publishing. Keep
  // the workshop available during local development; production opts in.
  if (isWorkshopEnabled()) {
    gameServer.define("workshop", WorkshopRoom);
  }
  return gameServer;
}

export async function startServer(
  port = Number(process.env.PORT ?? 2567),
  host = process.env.HOST ?? "0.0.0.0",
  startup: ServerStartupDependencies = {
    createGameServer,
    isWorkshopEnabled,
    initializeWorkshopStore,
    startWorkshopAssetCleanupScheduler
  }
): Promise<void> {
  const gameServer = startup.createGameServer();
  if (startup.isWorkshopEnabled()) {
    await startup.initializeWorkshopStore();
    startup.startWorkshopAssetCleanupScheduler?.();
  }
  await gameServer.listen(port, host);
  console.info(`Numeral Lord relay server listening on ${host}:${port}`);
}

export interface ServerStartupDependencies {
  readonly createGameServer: () => Pick<Server, "listen">;
  readonly isWorkshopEnabled: () => boolean;
  readonly initializeWorkshopStore: () => Promise<void>;
  readonly startWorkshopAssetCleanupScheduler?: () => void;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void startServer();
}

function playerIdForSeat(seat: number): PlayerId {
  return `player-${seat}` as PlayerId;
}

function matchesImageContentType(bytes: Buffer, contentType: string): boolean {
  if (contentType === "image/png") return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (contentType === "image/webp") return bytes.length >= 12
    && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (contentType === "image/svg+xml") {
    const source = bytes.toString("utf8").replace(/^\uFEFF/, "").trimStart();
    return /^<(?:\?xml\b[^?]*\?>\s*)?(?:!--[\s\S]*?-->\s*)*svg(?:\s|>)/i.test(source);
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function sanitizeRelayedCommand(input: unknown, actorId: PlayerId): GameCommand | undefined {
  if (!isRecord(input)
    || typeof input.commandId !== "string" || input.commandId.length < 1 || input.commandId.length > 128
    || !Number.isSafeInteger(input.expectedSequence) || (input.expectedSequence as number) < 0) return undefined;
  const base = { commandId: input.commandId, actorId, expectedSequence: input.expectedSequence as number };
  switch (input.type) {
    case "move-unit":
      return typeof input.unitId === "string" && input.unitId.length > 0 && input.unitId.length <= 80
        && typeof input.destinationId === "string" && input.destinationId.length > 0 && input.destinationId.length <= 80
        ? { ...base, type: input.type, unitId: input.unitId as UnitId, destinationId: input.destinationId as CellId }
        : undefined;
    case "attack-unit":
      return typeof input.unitId === "string" && input.unitId.length > 0 && input.unitId.length <= 80
        && typeof input.targetId === "string" && input.targetId.length > 0 && input.targetId.length <= 80
        ? { ...base, type: input.type, unitId: input.unitId as UnitId, targetId: input.targetId as CellId }
        : undefined;
    case "reinforce-unit":
      return typeof input.unitId === "string" && input.unitId.length > 0 && input.unitId.length <= 80
        ? { ...base, type: input.type, unitId: input.unitId as UnitId }
        : undefined;
    case "surrender":
    case "end-action-phase":
    case "end-reinforcement-phase":
      return { ...base, type: input.type };
    default:
      return undefined;
  }
}

/** Keep the cached clock in server time; each delivery receives a fresh stamp. */
function rebaseClockEpochs(clock: Record<string, unknown>, offset: number): Record<string, unknown> {
  const rebased = { ...clock };
  for (const field of ["activeSinceEpochMs", "actionDeadlineEpochMs", "reinforcementDeadlineEpochMs"] as const) {
    const timestamp = clock[field];
    if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
      rebased[field] = timestamp + offset;
    }
  }
  return rebased;
}

function clampInteger(value: unknown, minimum: number, maximum: number, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback;
}

function clampTimer(value: unknown, minimum: number, maximum: number, fallback: number): number {
  if (Number(value) === 0) return 0;
  return clampInteger(value, minimum, maximum, fallback);
}

function shuffle<T>(values: readonly T[]): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const target = Math.floor(Math.random() * (index + 1));
    [result[index], result[target]] = [result[target]!, result[index]!];
  }
  return result;
}
