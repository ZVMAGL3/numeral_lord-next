import {
  coreMatchConditionCatalog,
  coreTerrainCatalog,
  coreUnitCatalog,
  createMatchFromMapCode,
  type MapCatalogs
} from "@numeral-lord/core-content";
import { applyIntent, type CellId, type GameIntent, type GameState, type LobbyModSettings, type PlayerId, type UnitId } from "@numeral-lord/game-core";
import type { MatchHistoryRecord } from "./match-history";

export const REPLAY_ROOT_ID = "root";
const REPLAY_FORMAT = "numeral-lord-replay";
const MAX_IMPORT_LENGTH = 8 * 1024 * 1024;
const MAX_MAP_CODE_LENGTH = 65_536;
const MAX_TITLE_LENGTH = 120;
const MAX_NOTE_LENGTH = 16_384;

interface ReplayMoveDetails {
  readonly actorId?: PlayerId;
  readonly sourceCellId?: CellId;
}

export interface ReplayNode extends ReplayMoveDetails {
  readonly id: string;
  readonly parentId: string | null;
  readonly intent: GameIntent | null;
  readonly note: string;
  readonly children: readonly string[];
}

interface ReplaySource {
  readonly title: string;
  readonly mapCode: string;
  readonly friendlyFire?: boolean;
  readonly roomModSettings?: LobbyModSettings;
  readonly activePlayerIds?: readonly PlayerId[];
  readonly playerDisplayNames?: Readonly<Record<string, string>>;
  readonly initialSequence?: number;
}

export interface ReplayDocument extends ReplaySource {
  readonly format: typeof REPLAY_FORMAT;
  readonly version: 1;
  readonly friendlyFire: boolean;
  readonly roomModSettings: LobbyModSettings;
  readonly nodes: Readonly<Record<string, ReplayNode>>;
}

export function createReplayDocument(source: ReplaySource): ReplayDocument {
  return {
    ...source,
    format: REPLAY_FORMAT,
    version: 1,
    title: source.title.trim().slice(0, MAX_TITLE_LENGTH) || "未命名棋谱",
    friendlyFire: source.friendlyFire ?? false,
    roomModSettings: source.roomModSettings ?? {},
    nodes: { [REPLAY_ROOT_ID]: { id: REPLAY_ROOT_ID, parentId: null, intent: null, note: "", children: [] } }
  };
}

function requireNode(document: ReplayDocument, nodeId: string): ReplayNode {
  const node = Object.hasOwn(document.nodes, nodeId) ? document.nodes[nodeId] : undefined;
  if (!node) throw new Error("找不到该棋谱步骤。");
  return node;
}

export function getReplayPath(document: ReplayDocument, nodeId: string): ReplayNode[] {
  const path: ReplayNode[] = [];
  let id: string | null = nodeId;
  while (id !== null) {
    const node = requireNode(document, id);
    path.push(node);
    id = node.parentId;
  }
  return path.reverse();
}

function moveKey(intent: GameIntent): string {
  return JSON.stringify([
    intent.type,
    "unitId" in intent ? intent.unitId : null,
    intent.type === "move-unit" ? intent.destinationId : intent.type === "attack-unit" ? intent.targetId : null
  ]);
}

export function appendReplayMove(document: ReplayDocument, parentId: string, intent: GameIntent, details: ReplayMoveDetails = {}): {
  readonly document: ReplayDocument;
  readonly nodeId: string;
} {
  const parent = requireNode(document, parentId);
  const key = moveKey(intent);
  for (const childId of parent.children) {
    const childIntent = requireNode(document, childId).intent;
    if (childIntent && moveKey(childIntent) === key) return { document, nodeId: childId };
  }
  let index = Object.keys(document.nodes).length;
  while (Object.hasOwn(document.nodes, `move-${index}`)) index++;
  const nodeId = `move-${index}`;
  return {
    nodeId,
    document: {
      ...document,
      nodes: {
        ...document.nodes,
        [parentId]: { ...parent, children: [...parent.children, nodeId] },
        [nodeId]: { id: nodeId, parentId, intent, note: "", children: [], ...details }
      }
    }
  };
}

export function annotateReplayNode(document: ReplayDocument, nodeId: string, note: string): ReplayDocument {
  const node = requireNode(document, nodeId);
  return { ...document, nodes: { ...document.nodes, [nodeId]: { ...node, note: note.slice(0, MAX_NOTE_LENGTH) } } };
}

export function pruneReplayBranch(document: ReplayDocument, nodeId: string): ReplayDocument {
  const node = requireNode(document, nodeId);
  if (node.parentId === null) return document;
  const parent = requireNode(document, node.parentId);
  const nodes = { ...document.nodes };
  const pending = [nodeId];
  while (pending.length) {
    const id = pending.pop()!;
    for (const child of requireNode(document, id).children) pending.push(child);
    delete nodes[id];
  }
  nodes[parent.id] = { ...parent, children: parent.children.filter((child) => child !== nodeId) };
  return { ...document, nodes };
}

export function promoteReplayBranch(document: ReplayDocument, nodeId: string): ReplayDocument {
  const path = getReplayPath(document, nodeId);
  const nodes = { ...document.nodes };
  for (let index = 1; index < path.length; index++) {
    const parent = path[index - 1]!;
    const child = path[index]!;
    if (parent.children[0] !== child.id) {
      nodes[parent.id] = { ...parent, children: [child.id, ...parent.children.filter((id) => id !== child.id)] };
    }
  }
  return { ...document, nodes };
}

function asObject(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, message: string, limit = 1_024): string {
  if (typeof value !== "string" || !value.length || value.length > limit) throw new Error(message);
  return value;
}

function replayIntent(value: unknown): GameIntent {
  const move = asObject(value, "棋谱里有无效的着法。");
  const message = "棋谱里有无效的着法。";
  switch (move.type) {
    case "move-unit":
      return { type: move.type, unitId: requiredString(move.unitId, message) as UnitId,
        destinationId: requiredString(move.destinationId, message) as CellId };
    case "attack-unit":
      return { type: move.type, unitId: requiredString(move.unitId, message) as UnitId,
        targetId: requiredString(move.targetId, message) as CellId };
    case "reinforce-unit":
      return { type: move.type, unitId: requiredString(move.unitId, message) as UnitId };
    case "end-action-phase":
    case "end-reinforcement-phase":
      return { type: move.type };
    default:
      throw new Error(message);
  }
}

function readMoveDetails(move: Record<string, unknown>): ReplayMoveDetails {
  return {
    ...(move.actorId === undefined ? {} : { actorId: requiredString(move.actorId, "棋谱里的行动者无效。") as PlayerId }),
    ...(move.sourceCellId === undefined ? {} : { sourceCellId: requiredString(move.sourceCellId, "棋谱里的起始格无效。") as CellId })
  };
}

function readRoomModSettings(value: unknown): LobbyModSettings {
  const message = "棋谱含有无效的房间地块设置。";
  return Object.fromEntries(Object.entries(asObject(value ?? {}, message)).map(([id, raw]) => [
    id,
    Object.fromEntries(Object.entries(asObject(raw, message)).map(([key, setting]) => {
      if (typeof setting !== "string" && typeof setting !== "boolean"
        && !(typeof setting === "number" && Number.isFinite(setting))) throw new Error(message);
      return [key, setting];
    }))
  ]));
}

function parseReplayTree(raw: unknown): Readonly<Record<string, ReplayNode>> {
  const invalid = "棋谱分支结构不完整或含有循环。";
  const nodes = Object.fromEntries(Object.entries(asObject(raw, invalid)).map(([id, value]) => {
    const node = asObject(value, invalid);
    const isRoot = id === REPLAY_ROOT_ID;
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || node.id !== id
      || (isRoot ? node.parentId !== null || node.intent !== null : typeof node.parentId !== "string")
      || typeof node.note !== "string" || node.note.length > MAX_NOTE_LENGTH
      || !Array.isArray(node.children) || node.children.some((child) => typeof child !== "string")) {
      throw new Error(invalid);
    }
    return [id, {
      id,
      parentId: node.parentId as string | null,
      intent: isRoot ? null : replayIntent(node.intent),
      note: node.note,
      children: node.children as string[],
      ...(!isRoot ? readMoveDetails(node) : {})
    }];
  })) as Record<string, ReplayNode>;

  const pending = [REPLAY_ROOT_ID];
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    const node = Object.hasOwn(nodes, id) ? nodes[id] : undefined;
    if (!node || seen.has(id)) throw new Error(invalid);
    seen.add(id);
    for (const child of node.children) {
      if (!Object.hasOwn(nodes, child) || nodes[child]?.parentId !== id) throw new Error(invalid);
      pending.push(child);
    }
  }
  if (seen.size !== Object.keys(nodes).length) throw new Error(invalid);
  return nodes;
}

function readInitialSequence(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("棋谱起始步骤无效。");
  }
  return value;
}

function readSource(raw: Record<string, unknown>): Omit<ReplaySource, "title"> {
  if (typeof raw.friendlyFire !== "boolean") throw new Error("棋谱缺少对局设置。");
  const ids = raw.activePlayerIds;
  if (ids !== undefined && (!Array.isArray(ids)
    || !ids.every((id) => typeof id === "string" && /^player-[1-9]\d*$/.test(id)))) {
    throw new Error("棋谱中的玩家席位无效。");
  }
  return {
    mapCode: requiredString(raw.mapCode, "棋谱缺少有效的地图代码。", MAX_MAP_CODE_LENGTH),
    friendlyFire: raw.friendlyFire,
    roomModSettings: readRoomModSettings(raw.roomModSettings),
    ...(ids === undefined ? {} : { activePlayerIds: ids as PlayerId[] }),
    ...(raw.playerDisplayNames === undefined ? {} : {
      playerDisplayNames: Object.fromEntries(Object.entries(asObject(raw.playerDisplayNames, "棋谱中的玩家姓名无效。"))
        .map(([id, name]) => [id, requiredString(name, "棋谱中的玩家姓名无效。", 120)]))
    }),
    ...(raw.initialSequence === undefined ? {} : { initialSequence: readInitialSequence(raw.initialSequence) })
  };
}

export function decodeReplayDocument(json: string): ReplayDocument {
  if (json.length > MAX_IMPORT_LENGTH) throw new Error("棋谱文件超过 8 MB。");
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw new Error("棋谱必须是有效的 JSON。"); }
  const raw = asObject(value, "无法识别棋谱格式。");
  if (raw.version === 1 && raw.format === undefined && (raw.mode === "ai" || raw.mode === "pvp")) {
    return parseMatchHistory(raw);
  }
  if (raw.format !== REPLAY_FORMAT || raw.version !== 1) throw new Error("此棋谱格式或版本不受支持。");
  const document = createReplayDocument({
    ...readSource(raw),
    title: requiredString(raw.title, "棋谱缺少标题。", MAX_TITLE_LENGTH)
  });
  return { ...document, nodes: parseReplayTree(raw.nodes) };
}

export function replayFromMatchHistory(record: MatchHistoryRecord): ReplayDocument {
  return parseMatchHistory({ ...record });
}

function parseMatchHistory(raw: Record<string, unknown>): ReplayDocument {
  if (!Array.isArray(raw.commands)) throw new Error("历史棋谱缺少着法。");
  const initialSequence = readInitialSequence(raw.initialSequence);
  if (raw.complete !== true || raw.sequence !== initialSequence + raw.commands.length) {
    throw new Error("这局历史棋谱有缺步，无法还原完整棋盘。");
  }
  const playerDisplayNames = Array.isArray(raw.players) ? Object.fromEntries(raw.players.map((value: unknown) => {
    const player = asObject(value, "历史棋谱中的玩家无效。");
    return [requiredString(player.id, "历史棋谱中的玩家无效。"),
      requiredString(player.displayName, "历史棋谱中的玩家姓名无效。", 120)];
  })) : undefined;
  const name = requiredString(raw.mapName, "历史棋谱缺少地图名称。");
  const document = createReplayDocument({
    ...readSource(raw),
    title: `${name} · 对局复盘`,
    ...(playerDisplayNames ? { playerDisplayNames } : {})
  });
  const nodes: Record<string, ReplayNode> = { ...document.nodes };
  let parentId = REPLAY_ROOT_ID;
  for (const [index, value] of raw.commands.entries()) {
    const command = asObject(value, "历史棋谱缺少着法。");
    if (command.expectedSequence !== initialSequence + index) throw new Error("历史棋谱的步骤顺序不连续。");
    const id = `move-${index + 1}`;
    nodes[parentId] = { ...nodes[parentId]!, children: [id] };
    nodes[id] = { id, parentId, intent: replayIntent(command), note: "", children: [], ...readMoveDetails(command) };
    parentId = id;
  }
  return { ...document, nodes };
}

function replayInitialPosition(document: ReplayDocument, catalogs: MapCatalogs): GameState {
  const state = createMatchFromMapCode(document.mapCode, {
    ...catalogs,
    friendlyFire: document.friendlyFire,
    roomModSettings: document.roomModSettings,
    ...(document.activePlayerIds ? { activePlayerIds: document.activePlayerIds } : {}),
    ...(document.playerDisplayNames ? { playerDisplayNames: document.playerDisplayNames } : {})
  });
  if (document.initialSequence !== undefined && document.initialSequence !== state.sequence) {
    throw new Error("历史棋谱的初始棋盘与当前规则不一致。");
  }
  return state;
}

function applyReplayNode(state: GameState, node: ReplayNode, catalogs: MapCatalogs): GameState {
  if (!node.intent) throw new Error("棋谱步骤缺少着法。");
  if (node.actorId && node.actorId !== state.turn.currentPlayerId) {
    throw new Error(`第 ${state.sequence + 1} 步的行动者与实际回合不一致。`);
  }
  if (node.sourceCellId && "unitId" in node.intent && state.units[node.intent.unitId]?.cellId !== node.sourceCellId) {
    throw new Error(`第 ${state.sequence + 1} 步的单位位置与棋谱不一致。`);
  }
  const result = applyIntent(state, node.intent, `replay-${node.id}`, catalogs.terrains ?? coreTerrainCatalog,
    catalogs.units ?? coreUnitCatalog, catalogs.matchConditions ?? coreMatchConditionCatalog);
  if (!result.accepted) throw new Error(`第 ${state.sequence + 1} 步无法走出。 ${result.error.message}`);
  return result.state;
}

export function replayPosition(document: ReplayDocument, nodeId: string, catalogs: MapCatalogs = {}): GameState {
  let state = replayInitialPosition(document, catalogs);
  for (const node of getReplayPath(document, nodeId).slice(1)) state = applyReplayNode(state, node, catalogs);
  return state;
}

/** Verify every variation using the same rules as the live board. */
export function validateReplayPositions(document: ReplayDocument, catalogs: MapCatalogs = {}): void {
  const pending = [{ node: requireNode(document, REPLAY_ROOT_ID), state: replayInitialPosition(document, catalogs) }];
  while (pending.length) {
    const { node, state } = pending.pop()!;
    for (const childId of node.children) {
      const child = requireNode(document, childId);
      pending.push({ node: child, state: applyReplayNode(state, child, catalogs) });
    }
  }
}
