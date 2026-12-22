import {
  coreMatchConditionCatalog,
  coreTerrainCatalog,
  coreUnitCatalog,
  createMatchFromMapCode,
  type MapCatalogs
} from "@numeral-lord/core-content";
import { applyCommand, createCommandFromIntent, fromCellId, toCellId, type CellId, type GameIntent, type GameState, type LobbyModSettings, type PlayerId, type UnitId } from "@numeral-lord/game-core";
import type { MatchHistoryRecord } from "./match-history";
import {
  isReplayCellMarkKind, normalizeReplayCellMarkText, replayActionMarkKey,
  type ReplayActionMark, type ReplayActionMarkTarget, type ReplayCellMark, type ReplayCellMarkKind, type ReplayTrailStep
} from "./replay-board-marks";
import { addReinforcementPoint, getReinforcementVector, type ReplayReinforcementVector } from "./replay-reinforcement-vector";

export type ReplayIntent = GameIntent | { readonly type: "surrender"; readonly actorId: PlayerId };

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
  readonly intent: ReplayIntent | null;
  readonly note: string;
  readonly cellMarks?: readonly ReplayCellMark[];
  readonly actionMarks?: readonly ReplayActionMark[];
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

function moveKey(intent: ReplayIntent): string {
  if (intent.type === "surrender") return JSON.stringify([intent.type, intent.actorId]);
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

export function setReplayCellMark(
  document: ReplayDocument, nodeId: string, cellId: CellId, text: string, kind: ReplayCellMarkKind = "tag"
): ReplayDocument {
  const node = requireNode(document, nodeId);
  const content = normalizeReplayCellMarkText(text);
  assertMarkCell(cellId, replayMarkBounds(document.mapCode));
  if (!isReplayCellMarkKind(kind)) throw new Error("棋盘标记类型无效。");
  const cellMarks = node.cellMarks ?? [];
  const index = cellMarks.findIndex((mark) => mark.cellId === cellId);
  if (index === -1 && !content) return document;
  if (cellMarks[index]?.text === content && cellMarks[index]?.kind === kind) return document;
  const mark = { cellId, text: content, kind };
  const next = !content ? cellMarks.toSpliced(index, 1) : index < 0 ? [...cellMarks, mark] : cellMarks.with(index, mark);
  return { ...document, nodes: { ...document.nodes, [nodeId]: { ...node, cellMarks: next } } };
}

export function setReplayActionMark(
  document: ReplayDocument, nodeId: string, target: ReplayActionMarkTarget, text: string, kind: ReplayCellMarkKind = "tag"
): ReplayDocument {
  const node = requireNode(document, nodeId);
  const content = normalizeReplayCellMarkText(text);
  const { action, fromCellId, toCellId } = target;
  assertActionMarkTarget(target, replayMarkBounds(document.mapCode));
  if (!isReplayCellMarkKind(kind)) throw new Error("棋盘标记类型无效。");
  const actionMarks = node.actionMarks ?? [];
  const key = replayActionMarkKey(target);
  const index = actionMarks.findIndex((mark) => replayActionMarkKey(mark) === key);
  if (index === -1 && !content) return document;
  if (actionMarks[index]?.text === content && actionMarks[index]?.kind === kind) return document;
  const mark = { action, fromCellId, toCellId, text: content, kind };
  const next = !content ? actionMarks.toSpliced(index, 1) : index < 0 ? [...actionMarks, mark] : actionMarks.with(index, mark);
  return { ...document, nodes: { ...document.nodes, [nodeId]: { ...node, actionMarks: next } } };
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

function replayIntent(value: unknown): ReplayIntent {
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
    case "surrender":
      return { type: move.type, actorId: requiredString(move.actorId, message) as PlayerId };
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

function replayMarkBounds(mapCode: string): GameState["board"] {
  const invalid = "棋盘标记所属地图无效。";
  let decoded: unknown;
  try { decoded = JSON.parse(mapCode); } catch { throw new Error(invalid); }
  const { columns, terrain } = asObject(decoded, invalid);
  if (typeof columns !== "number" || !Number.isSafeInteger(columns) || columns < 1
    || typeof terrain !== "string" || terrain.length === 0 || terrain.length % columns !== 0) throw new Error(invalid);
  return { columns, rows: terrain.length / columns };
}

function assertMarkCell(id: CellId, board: GameState["board"]): void {
  const invalid = "棋盘标记超出棋盘范围。";
  let coordinate;
  try { coordinate = fromCellId(id); } catch { throw new Error(invalid); }
  if (toCellId(coordinate) !== id || coordinate.column >= board.columns || coordinate.row >= board.rows) throw new Error(invalid);
}

function isActionMarkType(action: unknown): action is ReplayActionMarkTarget["action"] {
  return action === "move-unit" || action === "attack-unit";
}

function assertActionMarkTarget({ action, fromCellId, toCellId }: ReplayActionMarkTarget, board: GameState["board"]): void {
  if (!isActionMarkType(action) || fromCellId === toCellId) throw new Error("棋谱着法标记无效。");
  assertMarkCell(fromCellId, board);
  assertMarkCell(toCellId, board);
}

function readMarkAppearance(entry: Record<string, unknown>, invalid: string): Pick<ReplayCellMark, "text" | "kind"> {
  const text = normalizeReplayCellMarkText(requiredString(entry.text, invalid, 64));
  if (!text || !isReplayCellMarkKind(entry.kind)) throw new Error(invalid);
  return { text, kind: entry.kind };
}

function readReplayCellMarks(raw: unknown, board: GameState["board"]): ReplayCellMark[] {
  const invalid = "棋盘标记格式无效。";
  if (!Array.isArray(raw) || raw.length > board.columns * board.rows) throw new Error(invalid);
  const seen = new Set<CellId>();
  return raw.map((value: unknown) => {
    const entry = asObject(value, invalid);
    const cellId = requiredString(entry.cellId, invalid) as CellId;
    assertMarkCell(cellId, board);
    if (seen.has(cellId)) throw new Error("棋谱在同一个格子上有重复标记。");
    seen.add(cellId);
    return { cellId, ...readMarkAppearance(entry, invalid) };
  });
}

function readReplayActionMarks(raw: unknown, board: GameState["board"]): ReplayActionMark[] {
  const invalid = "棋谱着法标记无效。";
  if (!Array.isArray(raw)) throw new Error(invalid);
  const seen = new Set<string>();
  return raw.map((value: unknown) => {
    const entry = asObject(value, invalid);
    if (!isActionMarkType(entry.action)) throw new Error(invalid);
    const target = {
      action: entry.action,
      fromCellId: requiredString(entry.fromCellId, invalid) as CellId,
      toCellId: requiredString(entry.toCellId, invalid) as CellId
    };
    assertActionMarkTarget(target, board);
    const key = replayActionMarkKey(target);
    if (seen.has(key)) throw new Error("同一着法有重复标记。");
    seen.add(key);
    return { ...target, ...readMarkAppearance(entry, invalid) };
  });
}

function parseReplayTree(raw: unknown, mapCode: string): Readonly<Record<string, ReplayNode>> {
  const invalid = "棋谱分支结构不完整或含有循环。";
  let markBounds: GameState["board"] | undefined;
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
      ...(node.cellMarks === undefined ? {} : { cellMarks: readReplayCellMarks(node.cellMarks, markBounds ??= replayMarkBounds(mapCode)) }),
      ...(node.actionMarks === undefined ? {} : { actionMarks: readReplayActionMarks(node.actionMarks, markBounds ??= replayMarkBounds(mapCode)) }),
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
  return { ...document, nodes: parseReplayTree(raw.nodes, document.mapCode) };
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

function applyReplayNode(state: GameState, node: ReplayNode, catalogs: MapCatalogs) {
  if (!node.intent) throw new Error("棋谱步骤缺少着法。");
  if (node.actorId && node.actorId !== (node.intent.type === "surrender" ? node.intent.actorId : state.turn.currentPlayerId)) {
    throw new Error(`第 ${state.sequence + 1} 步的行动者与实际回合不一致。`);
  }
  if (node.sourceCellId && "unitId" in node.intent && state.units[node.intent.unitId]?.cellId !== node.sourceCellId) {
    throw new Error(`第 ${state.sequence + 1} 步的单位位置与棋谱不一致。`);
  }
  return applyReplayIntent(state, node.intent, `replay-${node.id}`, catalogs);
}

function applyReplayIntent(state: GameState, intent: ReplayIntent, commandId: string, catalogs: MapCatalogs) {
  const command = intent.type === "surrender" ? { ...intent, commandId, expectedSequence: state.sequence }
    : createCommandFromIntent(state, intent, commandId);
  const result = applyCommand(state, command, catalogs.terrains ?? coreTerrainCatalog,
    catalogs.units ?? coreUnitCatalog, catalogs.matchConditions ?? coreMatchConditionCatalog);
  if (!result.accepted) throw new Error(`第 ${state.sequence + 1} 步无法走出。 ${result.error.message}`);
  return result;
}

function replayPathPosition(
  document: ReplayDocument, nodeId: string, catalogs: MapCatalogs, trail?: ReplayTrailStep[]
) {
  let state = replayInitialPosition(document, catalogs);
  let continuationUnitId: UnitId | null = null;
  for (const [index, node] of getReplayPath(document, nodeId).slice(1).entries()) {
    const result = applyReplayNode(state, node, catalogs);
    const next = result.state;
    const intent = node.intent;
    if (trail && (intent?.type === "move-unit" || intent?.type === "attack-unit")) {
      const unit = state.units[intent.unitId]!;
      const to = intent.type === "move-unit" ? intent.destinationId : intent.targetId;
      const toUnitId = next.cells[to]?.unitId;
      const arrived = toUnitId && state.cells[to]?.unitId !== toUnitId && next.units[toUnitId]?.ownerId === unit.ownerId;
      trail.push({
        nodeId: node.id, step: index + 1, actorId: unit.ownerId, unitId: unit.id, from: unit.cellId, to,
        kind: intent.type === "move-unit" || arrived ? "arrival" : "target",
        ...(arrived ? { arrivalUnitId: toUnitId } : {})
      });
    }
    state = next;
    continuationUnitId = result.outcome?.continuation?.unitId ?? null;
  }
  return { state, continuationUnitId };
}

export function replayPosition(document: ReplayDocument, nodeId: string, catalogs: MapCatalogs = {}): GameState {
  return replayPathPosition(document, nodeId, catalogs).state;
}

export function replayPositionWithTrail(document: ReplayDocument, nodeId: string, catalogs: MapCatalogs = {}): {
  readonly state: GameState;
  readonly trail: readonly ReplayTrailStep[];
  readonly continuationUnitId: UnitId | null;
} {
  const trail: ReplayTrailStep[] = [];
  return { ...replayPathPosition(document, nodeId, catalogs, trail), trail };
}

function sameReinforcementPhase(first: GameState, second: GameState): boolean {
  return first.turn.phase === "reinforcement" && second.turn.phase === "reinforcement"
    && first.turn.currentPlayerId === second.turn.currentPlayerId && first.turn.round === second.turn.round;
}

function positionSignature(state: GameState): string {
  return JSON.stringify(state, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const record = value as Readonly<Record<string, unknown>>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
}

/** Keep the recorded chronological path, reusing an equivalent allocation when editing. */
export function appendReplayReinforcement(
  document: ReplayDocument, at: string, intent: Extract<GameIntent, { type: "reinforce-unit" }>, catalogs: MapCatalogs = {}
): { document: ReplayDocument; nodeId: string; reusedAllocation: boolean } {
  const path = getReplayPath(document, at);
  let state = replayInitialPosition(document, catalogs);
  let origin = { node: path[0]!, state };
  const placements: { cellId: CellId | undefined; unitId: UnitId }[] = [];
  for (const node of path.slice(1)) {
    const next = applyReplayNode(state, node, catalogs).state;
    if (!sameReinforcementPhase(state, next)) {
      origin = { node, state: next };
      placements.length = 0;
    } else if (node.intent?.type === "reinforce-unit") {
      const { unitId } = node.intent;
      placements.push({ cellId: state.units[unitId]?.cellId, unitId });
    }
    state = next;
  }

  const selected = path.at(-1)!;
  const existingChild = selected.children.map((id) => requireNode(document, id)).find((node) =>
    node.intent?.type === "reinforce-unit" && node.intent.unitId === intent.unitId);
  if (existingChild) {
    applyReplayNode(state, existingChild, catalogs);
    return { document, nodeId: existingChild.id, reusedAllocation: false };
  }

  const next = applyReplayIntent(state, intent, "replay-new-reinforcement", catalogs).state;
  const sourceCellId = state.units[intent.unitId]?.cellId;
  if (placements.length) {
    const allocation = getReinforcementVector([...placements, { cellId: sourceCellId, unitId: intent.unitId }]);
    const equivalent = findEquivalentAllocation(document, origin, allocation, next, catalogs);
    if (equivalent) return { document, nodeId: equivalent, reusedAllocation: true };
  }

  const actorId = state.turn.currentPlayerId;
  return { ...appendReplayMove(document, at, intent, { actorId, ...(sourceCellId ? { sourceCellId } : {}) }), reusedAllocation: false };
}

function findEquivalentAllocation(
  document: ReplayDocument, origin: { node: ReplayNode; state: GameState }, allocation: ReplayReinforcementVector,
  target: GameState, catalogs: MapCatalogs
): string | undefined {
  const pointsByCell = new Map(allocation.flatMap((entry) => "cellId" in entry ? [[entry.cellId, entry.points] as const] : []));
  const pending: { node: ReplayNode; state: GameState; vector: ReplayReinforcementVector }[] = [{ ...origin, vector: [] }];
  let signature: string | undefined;
  while (pending.length) {
    const current = pending.pop()!;
    if (current.state.sequence === target.sequence) {
      // On the same step, an allocation within the target counts must be equal.
      // Compare the complete position too, since active rules may depend on the order.
      if (positionSignature(current.state) === (signature ??= positionSignature(target))) return current.node.id;
      continue;
    }
    if (!sameReinforcementPhase(origin.state, current.state)) continue;
    for (let index = current.node.children.length - 1; index >= 0; index--) {
      const child = requireNode(document, current.node.children[index]!);
      if (child.intent?.type !== "reinforce-unit") continue;
      const { unitId } = child.intent;
      const cellId = current.state.units[unitId]?.cellId;
      if (!cellId) continue;
      const candidate = addReinforcementPoint(current.vector, cellId, unitId);
      if (candidate.some((entry) => !("cellId" in entry) || entry.points > (pointsByCell.get(entry.cellId) ?? 0))) continue;
      try {
        const state = applyReplayNode(current.state, child, catalogs).state;
        pending.push({ node: child, state, vector: candidate });
      } catch {
        // Older variations can become invalid when their map's active rules change.
      }
    }
  }
  return undefined;
}

/** Verify every variation using the same rules as the live board. */
export function validateReplayPositions(document: ReplayDocument, catalogs: MapCatalogs = {}): void {
  const pending = [{ node: requireNode(document, REPLAY_ROOT_ID), state: replayInitialPosition(document, catalogs) }];
  while (pending.length) {
    const { node, state } = pending.pop()!;
    for (const childId of node.children) {
      const child = requireNode(document, childId);
      pending.push({ node: child, state: applyReplayNode(state, child, catalogs).state });
    }
  }
}
