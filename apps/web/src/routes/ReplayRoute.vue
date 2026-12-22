<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useRoute } from "vue-router";
import { coreTerrainCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { getLegalIntents, getPoweredUnitIds, type CellId, type GameIntent, type UnitId } from "@numeral-lord/game-core";
import HexBoard from "../components/HexBoard.vue";
import ReplayForkTree from "../components/ReplayForkTree.vue";
import type { BoardCellBadge } from "../board/board-cell-badge";
import { loadedTerrainCatalogRevision, resolveMapCatalogs, terrainVisualAssetsForCatalogs } from "../content/installed-content";
import { aiChallengeMap } from "../rooms/ai-match";
import { readMatchHistoryRecord } from "../rooms/match-history";
import { loadReplayMapMods } from "../rooms/replay-map-mods";
import {
  getReplayTrail, REPLAY_CELL_MARK_MAX_LENGTH, replayActionMarkKey, type ReplayActionMarkTarget, type ReplayCellMarkKind
} from "../rooms/replay-board-marks";
import { formatReplayCell, formatReinforcementVector, getReinforcementVector } from "../rooms/replay-reinforcement-vector";
import {
  REPLAY_ROOT_ID, annotateReplayNode, appendReplayMove, appendReplayReinforcement, createReplayDocument, decodeReplayDocument,
  getReplayPath, promoteReplayBranch, pruneReplayBranch, replayFromMatchHistory, replayPosition, replayPositionWithTrail,
  setReplayActionMark, setReplayCellMark, validateReplayPositions, type ReplayIntent, type ReplayDocument
} from "../rooms/replay-tree";

type TargetedIntent = Extract<GameIntent, { type: "move-unit" | "attack-unit" }>;
type MarkLocation = { cellId: CellId; action?: ReplayActionMarkTarget };

const route = useRoute();
const doc = shallowRef<ReplayDocument>();
const selectedId = ref(REPLAY_ROOT_ID);
const lineEndId = ref(REPLAY_ROOT_ID);
const selectedUnitId = ref<UnitId | null>(null);
const editMode = ref(true);
const showTrail = ref(false);
const trailUnitId = ref<UnitId | null>(null);
const markMode = ref(false);
const markDialog = ref<HTMLDialogElement | null>(null);
const markLocation = ref<MarkLocation | null>(null);
const focusedMarkCellId = ref<CellId | null>(null);
const markText = ref("");
const markKind = ref<ReplayCellMarkKind>("tag");
const markError = ref("");
const loading = ref(true);
const message = ref("");
const failedSave = ref(false);
const importing = ref(false);
const importDialog = ref<HTMLDialogElement | null>(null);
const importText = ref("");
const importError = ref("");
const loadingMap = ref(false);
const mapLoadError = ref("");
const boardRef = ref<InstanceType<typeof HexBoard> | null>(null);
let playback: ReturnType<typeof setInterval> | undefined;
const isPlaying = ref(false);
const undoHistory = shallowRef<readonly { record: ReplayDocument; nodeId: string }[]>([]);

const markPresets = [
  { kind: "focus", text: "◎", label: "关注", color: "#a8ebe2" },
  { kind: "opportunity", text: "◇", label: "机会", color: "#ffda96" },
  { kind: "risk", text: "△", label: "风险", color: "#ff9d9e" },
  { kind: "tag", text: "", label: "自定义", color: "#c7b8fc" }
] as const;

function isTargetedIntent(intent: ReplayIntent | null | undefined): intent is TargetedIntent {
  return intent?.type === "move-unit" || intent?.type === "attack-unit";
}

function actionMarkTarget(fromCellId: CellId, intent: TargetedIntent): ReplayActionMarkTarget {
  return { fromCellId, toCellId: intent.type === "move-unit" ? intent.destinationId : intent.targetId, action: intent.type };
}

function markColor(kind: ReplayCellMarkKind): string {
  return markPresets.find((preset) => preset.kind === kind)!.color;
}

const playerName = localStorage.getItem("numeral-lord.player-name") ?? "";
const archiveId = computed(() => typeof route.query.match === "string" ? route.query.match : "");
const storageKey = computed(() => `numeral-lord.replays.v1:${encodeURIComponent(playerName.trim().normalize("NFKC").toLowerCase())}:${encodeURIComponent(archiveId.value)}`);
const catalog = computed(() => {
  void loadedTerrainCatalogRevision.value;
  return doc.value ? resolveMapCatalogs(doc.value.mapCode) ?? {} : {};
});
watch(() => doc.value?.mapCode, async (code, _previous, onCleanup) => {
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  mapLoadError.value = "";
  loadingMap.value = !!code;
  if (!code) return;
  try {
    await loadReplayMapMods(code, playerName);
  } catch (error) {
    if (!cancelled) mapLoadError.value = error instanceof Error ? error.message : "暂时无法加载棋谱所需地图内容。";
  } finally {
    if (!cancelled) loadingMap.value = false;
  }
});
const terrains = computed(() => catalog.value.terrains ?? coreTerrainCatalog);
const visualAssets = computed(() => terrainVisualAssetsForCatalogs(catalog.value));
const position = computed(() => {
  if (!doc.value) return { state: null, trail: [], continuationUnitId: null, error: "" };
  try { return { ...replayPositionWithTrail(doc.value, selectedId.value, catalog.value), error: "" }; }
  catch (error) { return { state: null, trail: [], continuationUnitId: null, error: error instanceof Error ? error.message : "无法还原此局面。" }; }
});
const game = computed(() => position.value.state);
const recordedSources = computed<ReadonlyMap<string, CellId>>((previous) => {
  const missing = position.value.trail.filter(({ nodeId }) => !doc.value?.nodes[nodeId]?.sourceCellId);
  if (previous?.size === missing.length && missing.every(({ nodeId, from }) => previous.get(nodeId) === from)) return previous;
  return new Map(missing.map(({ nodeId, from }) => [nodeId, from] as const));
});
const currentPlayer = computed(() => game.value?.players[game.value.turn.currentPlayerId]);
const powered = computed(() => game.value ? [...getPoweredUnitIds(game.value, terrains.value)] : []);
const legal = computed(() => game.value && editMode.value && !isPlaying.value ? getLegalIntents(game.value, terrains.value, coreUnitCatalog) : []);
const actionable = computed(() => [...new Set(legal.value.filter(isTargetedIntent).map(({ unitId }) => unitId))]);
const reinforceable = computed(() => legal.value.flatMap((intent) => intent.type === "reinforce-unit" ? [intent.unitId] : []));
const selectedUnit = computed(() => selectedUnitId.value ? game.value?.units[selectedUnitId.value] : undefined);
const selectedActions = computed(() => {
  const unit = selectedUnit.value;
  if (!unit) return [];
  return legal.value.flatMap((intent) => isTargetedIntent(intent) && intent.unitId === unit.id
    ? [{ intent, target: actionMarkTarget(unit.cellId, intent) }] : []);
});
const targets = computed(() => selectedActions.value.map(({ target }) => target.toCellId));
const endPhase = computed(() => legal.value.find((intent) => intent.type === "end-action-phase" || intent.type === "end-reinforcement-phase"));
const selectedNode = computed(() => doc.value?.nodes[selectedId.value]);
const focusedTrailUnit = computed(() => trailUnitId.value ? game.value?.units[trailUnitId.value] : undefined);
const moveBadges = computed<readonly BoardCellBadge[]>(() => {
  const unit = selectedUnit.value;
  const document = doc.value;
  const node = selectedNode.value;
  if (!unit || !document || !node) return [];
  const annotated = new Map(node.actionMarks?.map((mark) => [replayActionMarkKey(mark), mark] as const));
  const recorded = new Set(node.children.flatMap((id) => {
    const intent = document.nodes[id]?.intent;
    return isTargetedIntent(intent) && intent.unitId === unit.id ? [replayActionMarkKey(actionMarkTarget(unit.cellId, intent))] : [];
  }));
  return selectedActions.value.flatMap(({ target }): BoardCellBadge[] => {
    const key = replayActionMarkKey(target);
    const mark = annotated.get(key);
    if (mark) return [{ kind: "mark", active: true, cellId: target.toCellId, text: mark.text, color: markColor(mark.kind) }];
    return recorded.has(key) ? [{ kind: "mark", active: false, cellId: target.toCellId, text: "谱", color: "#a8ebe2" }] : [];
  });
});
const cellBadges = computed<readonly BoardCellBadge[]>(() => {
  if (selectedUnit.value) return moveBadges.value;
  const badges: BoardCellBadge[] = [];
  if (showTrail.value) {
    const unitId = focusedTrailUnit.value?.id;
    const trail = getReplayTrail(position.value.trail, unitId ? { unitId } : undefined);
    for (const item of trail) {
      badges.push({
        cellId: item.cellId, text: item.kind === "target" ? `×${item.step}` : String(item.step),
        color: item.kind === "target" ? "#ffb0a3" : "#b6dcea", kind: "trail"
      });
    }
  }
  for (const mark of selectedNode.value?.cellMarks ?? []) {
    badges.push({ kind: "mark", cellId: mark.cellId, text: mark.text, color: markColor(mark.kind), active: mark.cellId === focusedMarkCellId.value });
  }
  return badges;
});
const existingMark = computed(() => {
  const location = markLocation.value;
  if (!location) return undefined;
  if (!location.action) return selectedNode.value?.cellMarks?.find(({ cellId }) => cellId === location.cellId);
  const key = replayActionMarkKey(location.action);
  return selectedNode.value?.actionMarks?.find((mark) => replayActionMarkKey(mark) === key);
});
const markHeading = computed(() => {
  const location = markLocation.value;
  if (!location) return "标记";
  const destination = formatReplayCell(location.cellId);
  if (!location.action) return `${destination} · 标记`;
  const operation = location.action.action === "attack-unit" ? "攻击" : "→";
  return `${formatReplayCell(location.action.fromCellId)} ${operation} ${destination} · 落点标记`;
});
const line = computed(() => doc.value ? getReplayPath(doc.value, lineEndId.value) : []);
const stepIndex = computed(() => Math.max(0, line.value.findIndex((node) => node.id === selectedId.value)));
const lastStep = computed(() => Math.max(0, line.value.length - 1));
const nodes = computed(() => Object.values(doc.value?.nodes ?? {}));
const branchCount = computed(() => nodes.value.reduce((total, { children }) => total + Math.max(0, children.length - 1), 0));
const currentPath = computed(() => doc.value ? getReplayPath(doc.value, selectedId.value) : []);
const onMainline = computed(() => currentPath.value.every((node, index, path) => index === 0 || path[index - 1]?.children[0] === node.id));
const currentAllocation = computed(() => {
  const placements = [];
  for (let index = currentPath.value.length - 1; index >= 0; index--) {
    const move = currentPath.value[index]!;
    if (move.intent?.type !== "reinforce-unit" || move.actorId !== selectedNode.value?.actorId) break;
    placements.push({ cellId: move.sourceCellId, unitId: move.intent.unitId });
  }
  return getReinforcementVector(placements);
});

function makeExample(): { record: ReplayDocument; nodeId: string } {
  let record = createReplayDocument({ title: "昏晓 · 示例棋谱", mapCode: aiChallengeMap.code });
  function extend(startId: string, length: number, variation = false): string {
    let at = startId;
    for (let index = 0; index < length; index++) {
      const state = replayPosition(record, at);
      const available = getLegalIntents(state, coreTerrainCatalog, coreUnitCatalog);
      const choices = available.filter((intent) => intent.type === "move-unit" || intent.type === "reinforce-unit");
      const intent = choices[variation && index === 0 ? 1 : 0] ?? available[0];
      if (!intent) break;
      const sourceCellId = "unitId" in intent ? state.units[intent.unitId]?.cellId : undefined;
      const move = appendReplayMove(record, at, intent, { actorId: state.turn.currentPlayerId, ...(sourceCellId ? { sourceCellId } : {}) });
      record = move.document;
      at = move.nodeId;
    }
    return at;
  }
  const end = extend(REPLAY_ROOT_ID, 9);
  const main = getReplayPath(record, end);
  const fork = extend(REPLAY_ROOT_ID, 4, true);
  record = annotateReplayNode(record, fork, "这条支线从开局改走另一格。可比较两条线路的供电和加点位置。");
  const nodeId = main[4]?.id ?? end;
  record = annotateReplayNode(record, nodeId, "先保留据点，再看哪些单位仍然通电。下一步可以试走不同的加点位置。");
  return { record, nodeId };
}

function lastInLine(record: ReplayDocument, nodeId: string): string {
  let next = record.nodes[nodeId]?.children[0];
  while (next) {
    nodeId = next;
    next = record.nodes[nodeId]?.children[0];
  }
  return nodeId;
}

function replaceDocument(record: ReplayDocument, nodeId = REPLAY_ROOT_ID): void {
  stopPlayback();
  doc.value = record;
  selectedId.value = nodeId;
  lineEndId.value = lastInLine(record, nodeId);
  selectedUnitId.value = null;
  focusedMarkCellId.value = null;
}

watch(storageKey, async (key, _previous, onCleanup) => {
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  loading.value = true;
  undoHistory.value = [];
  message.value = "";
  try {
    const saved = localStorage.getItem(key);
    if (saved) {
      const candidate = JSON.parse(saved) as { record: unknown; nodeId?: string };
      const record = decodeReplayDocument(JSON.stringify(candidate.record));
      replaceDocument(record, candidate.nodeId && Object.hasOwn(record.nodes, candidate.nodeId) ? candidate.nodeId : REPLAY_ROOT_ID);
      return;
    }
    if (archiveId.value) {
      const archived = await readMatchHistoryRecord(playerName, archiveId.value);
      if (cancelled) return;
      if (!archived) throw new Error("当前浏览器里找不到这盘历史棋谱。");
      const record = replayFromMatchHistory(archived);
      replaceDocument(record);
      return;
    }
    const example = makeExample();
    replaceDocument(example.record, example.nodeId);
  } catch (error) {
    if (!cancelled) {
      message.value = error instanceof Error ? error.message : "无法打开该棋谱。";
      doc.value = undefined;
    }
  } finally {
    if (!cancelled) loading.value = false;
  }
}, { immediate: true });

watch([doc, selectedId], ([record, nodeId]) => {
  if (!record || loading.value) return;
  try {
    localStorage.setItem(storageKey.value, JSON.stringify({ record, nodeId }));
    failedSave.value = false;
  } catch { failedSave.value = true; }
});

function selectNode(nodeId: string): void {
  if (doc.value) replaceDocument(doc.value, nodeId);
}

function seek(index: number): void {
  const node = line.value[index];
  if (!node) return;
  selectedId.value = node.id;
  selectedUnitId.value = null;
  focusedMarkCellId.value = null;
}

function stopPlayback(): void {
  clearInterval(playback);
  playback = undefined;
  isPlaying.value = false;
}

function togglePlayback(): void {
  if (isPlaying.value) { stopPlayback(); return; }
  if (!lastStep.value) return;
  if (stepIndex.value === lastStep.value) seek(0);
  clearBoardSelection();
  markMode.value = false;
  isPlaying.value = true;
  playback = setInterval(() => {
    seek(stepIndex.value + 1);
    if (stepIndex.value >= lastStep.value) stopPlayback();
  }, 650);
}

onBeforeUnmount(stopPlayback);

function changeDocument(record: ReplayDocument, nodeId = selectedId.value): void {
  if (doc.value && doc.value !== record) {
    undoHistory.value = [...undoHistory.value.slice(-29), { record: doc.value, nodeId: selectedId.value }];
  }
  replaceDocument(record, nodeId);
}

function undo(): void {
  const old = undoHistory.value.at(-1);
  if (!old) return;
  undoHistory.value = undoHistory.value.slice(0, -1);
  replaceDocument(old.record, old.nodeId);
  message.value = "已撤销上一次编辑。";
}

function rename(event: Event): void {
  if (!doc.value) return;
  const input = event.target as HTMLInputElement;
  const title = input.value.trim() || "未命名棋谱";
  if (title !== doc.value.title) changeDocument({ ...doc.value, title });
  input.value = title;
}

function editNote(event: Event): void {
  if (!doc.value || !selectedNode.value) return;
  const note = (event.target as HTMLTextAreaElement).value;
  if (note !== selectedNode.value.note) {
    // Keep the reviewed variation selected while editing an earlier note.
    const variation = lineEndId.value;
    changeDocument(annotateReplayNode(doc.value, selectedId.value, note));
    lineEndId.value = variation;
    message.value = "备注已保存。";
  }
}

function prune(): void {
  const parent = selectedNode.value?.parentId;
  if (!doc.value || !parent) return;
  changeDocument(pruneReplayBranch(doc.value, selectedId.value), parent);
  message.value = "已剪除当前着法及后续步骤，可以撤销。";
}

function promote(): void {
  if (!doc.value || onMainline.value) return;
  changeDocument(promoteReplayBranch(doc.value, selectedId.value));
  message.value = "当前线路已设为主线。";
}

function addMove(intent: GameIntent): void {
  const state = game.value;
  if (!state || !doc.value) return;
  try {
    const sourceCellId = "unitId" in intent ? state.units[intent.unitId]?.cellId : undefined;
    const move = intent.type === "reinforce-unit"
      ? appendReplayReinforcement(doc.value, selectedId.value, intent, catalog.value)
      : { ...appendReplayMove(doc.value, selectedId.value, intent, {
        actorId: state.turn.currentPlayerId, ...(sourceCellId ? { sourceCellId } : {})
      }), reusedAllocation: false };
    if (move.reusedAllocation) message.value = "分配相同，已打开已有的加点局面。";
    else if (move.document !== doc.value) message.value = selectedNode.value?.children.length ? "已添加新分支。" : "已添加着法。";
    changeDocument(move.document, move.nodeId);
    if (isTargetedIntent(intent)) selectedUnitId.value = position.value.continuationUnitId;
  } catch (error) {
    message.value = error instanceof Error ? error.message : "无法添加着法。";
  }
}

function onCellClick(cellId: CellId): void {
  const state = game.value;
  if (!state || isPlaying.value) return;
  const unitId = state.cells[cellId]?.unitId;
  const option = selectedActions.value.find(({ target }) => target.toCellId === cellId);
  if (markMode.value) {
    if (option) openMarkDialog({ cellId, action: option.target });
    else if (selectedUnit.value) selectActionUnit(unitId);
    else {
      focusedMarkCellId.value = cellId;
      openMarkDialog({ cellId });
    }
    return;
  }
  const intent = option?.intent ?? legal.value.find((move) => move.type === "reinforce-unit" && move.unitId === unitId);
  if (intent) {
    addMove(intent);
    return;
  }
  selectActionUnit(unitId);
  if (selectedUnitId.value) return;
  const hasMark = selectedNode.value?.cellMarks?.some((mark) => mark.cellId === cellId);
  focusedMarkCellId.value = hasMark && focusedMarkCellId.value !== cellId ? cellId : null;
  if (showTrail.value) trailUnitId.value = unitId === trailUnitId.value ? null : unitId ?? null;
}

function selectActionUnit(unitId: UnitId | undefined): void {
  selectedUnitId.value = unitId && actionable.value.includes(unitId) && unitId !== selectedUnitId.value ? unitId : null;
  if (selectedUnitId.value) focusedMarkCellId.value = null;
}

function toggleEditing(): void {
  stopPlayback();
  clearBoardSelection();
  markMode.value = false;
  editMode.value = !editMode.value;
}

function toggleTrail(): void {
  showTrail.value = !showTrail.value;
  if (!showTrail.value) trailUnitId.value = null;
}

function toggleMarking(): void {
  stopPlayback();
  focusedMarkCellId.value = null;
  markMode.value = !markMode.value;
}

function openMarkDialog(location: MarkLocation): void {
  stopPlayback();
  markLocation.value = location;
  markText.value = existingMark.value?.text ?? "";
  markKind.value = existingMark.value?.kind ?? "tag";
  markError.value = "";
  markDialog.value?.showModal();
}

function chooseMarkPreset(preset: typeof markPresets[number]): void {
  markKind.value = preset.kind;
  markText.value = preset.text;
  markError.value = "";
}

function saveMark(text: string): void {
  const location = markLocation.value;
  if (!doc.value || !location) return;
  try {
    const label = text.trim();
    const updated = location.action
      ? setReplayActionMark(doc.value, selectedId.value, location.action, text, markKind.value)
      : setReplayCellMark(doc.value, selectedId.value, location.cellId, text, markKind.value);
    const unitId = selectedUnitId.value;
    const variation = lineEndId.value;
    changeDocument(updated);
    lineEndId.value = variation;
    if (location.action) selectedUnitId.value = unitId;
    else focusedMarkCellId.value = label ? location.cellId : null;
    markDialog.value?.close();
    const targetType = location.action ? "落点标记" : "格子标记";
    message.value = label ? `${targetType}已保存。` : `已清除${targetType}。`;
  } catch (error) {
    markError.value = error instanceof Error ? error.message : "无法保存格子标记。";
  }
}

function clearBoardSelection(): void {
  selectedUnitId.value = null;
  trailUnitId.value = null;
  focusedMarkCellId.value = null;
}

function newReplay(): void {
  const record = createReplayDocument({ title: "未命名棋谱", mapCode: doc.value?.mapCode ?? aiChallengeMap.code });
  changeDocument(record, REPLAY_ROOT_ID);
  markMode.value = false;
  trailUnitId.value = null;
  editMode.value = true;
  message.value = "已开始新棋谱。";
}

function openImport(): void {
  importText.value = "";
  importError.value = "";
  importDialog.value?.showModal();
}

async function importReplay(): Promise<void> {
  if (importing.value) return;
  importing.value = true;
  importError.value = "";
  try {
    const parsed = decodeReplayDocument(importText.value);
    await loadReplayMapMods(parsed.mapCode, playerName);
    if (!importDialog.value?.open) return;
    validateReplayPositions(parsed, resolveMapCatalogs(parsed.mapCode) ?? {});
    changeDocument(parsed, REPLAY_ROOT_ID);
    importDialog.value?.close();
    message.value = "棋谱已导入。";
  } catch (error) {
    importError.value = error instanceof Error ? error.message : "无法导入棋谱。";
  } finally {
    importing.value = false;
  }
}

async function readImportFile(event: Event): Promise<void> {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) { importError.value = "棋谱文件应小于 8 MB。"; return; }
  importing.value = true;
  importError.value = "";
  try { importText.value = await file.text(); }
  catch { importError.value = "暂时无法读取这个文件。"; }
  finally { importing.value = false; }
}

function exportReplay(): void {
  if (!doc.value) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(doc.value, null, 2)], { type: "application/json" }));
  const link = window.document.createElement("a");
  link.href = url;
  link.download = `${doc.value.title.replace(/[\\/:*?"<>|]/g, "-")}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  message.value = "已导出棋谱 JSON。";
}

</script>

<template>
  <main class="replay-studio">
    <header class="replay-header">
      <div class="replay-heading">
        <RouterLink class="replay-button replay-back" to="/" aria-label="返回主页">←</RouterLink>
        <h1>棋谱编辑器</h1>
      </div>
      <div class="replay-top-actions">
        <button class="replay-button" type="button" @click="newReplay">新建</button>
        <button class="replay-button" type="button" @click="openImport">导入</button>
        <button class="replay-button replay-primary" type="button" :disabled="!doc" @click="exportReplay">导出 JSON</button>
      </div>
    </header>

    <p v-if="loading" class="replay-status" role="status">正在读取棋谱…</p>
    <p v-else-if="!doc" class="replay-status" role="alert">{{ message }}</p>

    <div v-else class="replay-layout">
      <section class="replay-board-panel" aria-label="棋谱棋盘">
        <div class="replay-board-header">
          <div>
            <input class="replay-title" :value="doc.title" aria-label="棋谱标题" maxlength="120" @change="rename" />
            <p v-if="game" class="replay-board-status">
              <span>第 {{ game.turn.round }} 回合</span>
              <span v-if="game.turn.phase === 'finished'">对局结束</span>
              <span v-else><i :style="{ background: currentPlayer?.color }" />{{ currentPlayer?.displayName }} · {{ game.turn.phase === 'action' ? '行动' : `加点 · 剩余 ${currentPlayer?.reinforcementPoints ?? 0} 点` }}</span>
            </p>
          </div>
          <div class="replay-controls">
            <button class="replay-button" :class="{ 'replay-primary': !editMode }" type="button" aria-label="只看棋谱" :aria-pressed="!editMode" :disabled="!game" @click="toggleEditing">只看</button>
            <button v-if="endPhase && !markMode" class="replay-button" type="button" @click="addMove(endPhase)">{{ endPhase.type === 'end-action-phase' ? '结束行动' : '结束加点' }}</button>
            <button class="replay-button" type="button" :disabled="!game" aria-label="重置棋盘视图" @click="boardRef?.resetZoom()">适合窗口</button>
          </div>
        </div>
        <div class="replay-board-frame">
          <HexBoard v-if="game" ref="boardRef" :state="game" fit-to-viewport show-coordinates :selected-unit-id="selectedUnitId ?? focusedTrailUnit?.id ?? null"
            :legal-action-cell-ids="targets" :actionable-unit-ids="actionable" :powered-unit-ids="powered"
            :highlighted-unit-ids="game.turn.phase === 'reinforcement' ? reinforceable : actionable"
            :terrain-catalog="terrains" :terrain-visual-assets="visualAssets" :cell-badges="cellBadges"
            @cell-click="onCellClick" @background-click="clearBoardSelection" />
          <p v-else-if="loadingMap" class="replay-status" role="status">正在加载棋谱所需地图内容…</p>
          <p v-else class="replay-status" role="alert">{{ mapLoadError || position.error }}</p>
        </div>
        <div class="replay-playback">
          <div class="replay-controls">
            <button class="replay-button replay-icon replay-endpoint" type="button" aria-label="回到起始局面" :disabled="stepIndex === 0" @click="stopPlayback(); seek(0)">|‹</button>
            <button class="replay-button replay-icon" type="button" aria-label="上一步" :disabled="stepIndex === 0" @click="stopPlayback(); seek(stepIndex - 1)">‹</button>
            <button class="replay-button replay-icon" type="button" :aria-label="isPlaying ? '暂停回放' : '播放棋谱'" :disabled="!lastStep" @click="togglePlayback">{{ isPlaying ? 'Ⅱ' : '▶' }}</button>
            <button class="replay-button replay-icon" type="button" aria-label="下一步" :disabled="stepIndex >= lastStep" @click="stopPlayback(); seek(stepIndex + 1)">›</button>
            <button class="replay-button replay-icon replay-endpoint" type="button" aria-label="跳到线路末尾" :disabled="stepIndex >= lastStep" @click="stopPlayback(); seek(lastStep)">›|</button>
          </div>
          <div class="replay-controls replay-board-tools" aria-label="棋盘标注">
            <button class="replay-button" type="button" :class="{ 'replay-primary': showTrail }" :aria-pressed="showTrail" :disabled="!game"
              title="显示当前线路走过的格子，可点棋子查看它的足迹" @click="toggleTrail">足迹</button>
            <button v-if="showTrail && focusedTrailUnit && !selectedUnit" class="replay-button" type="button" title="显示当前线路的所有棋子足迹" @click="trailUnitId = null">全线</button>
            <button class="replay-button" type="button" :class="{ 'replay-primary': markMode }" :aria-pressed="markMode" :disabled="!game"
              @click="toggleMarking">{{ selectedUnit ? (markMode ? '点落点标记' : '落点标记') : (markMode ? '点格标记' : '标记') }}</button>
          </div>
          <span class="replay-step">{{ stepIndex ? `第 ${stepIndex} 步` : '初始局面' }}</span>
        </div>
      </section>

      <aside class="replay-side">
        <section class="replay-tree-panel" aria-label="着法树">
          <header class="replay-panel-header">
            <div><h2>着法树</h2><small>{{ nodes.length - 1 }} 步 · {{ branchCount }} 条支线</small></div>
            <button class="replay-button" type="button" :disabled="!undoHistory.length" @click="undo">撤销</button>
          </header>
          <ReplayForkTree :document="doc" :selected-id="selectedId" :players="game?.players" :recorded-sources="recordedSources" @select="selectNode" />
          <div class="replay-branch-actions">
            <button class="replay-button" type="button" :disabled="onMainline" @click="promote">设为主线</button>
            <button class="replay-button replay-danger" type="button" :disabled="!selectedNode?.parentId" @click="prune">剪除分支</button>
          </div>
        </section>

        <section class="replay-note-panel" aria-label="局面备注">
          <header class="replay-note-header">
            <h2>局面备注</h2><small>{{ stepIndex ? `第 ${stepIndex} 步` : '开局' }}</small>
          </header>
          <p v-if="currentAllocation.length > 1" class="replay-allocation" aria-label="本阶段加点分配">{{ formatReinforcementVector(currentAllocation) }}</p>
          <textarea class="replay-note" :value="selectedNode?.note" maxlength="16384" aria-label="当前局面备注" placeholder="记下这里的想法或待验证的走法…" @change="editNote" />
          <p class="replay-status" role="status">{{ failedSave ? '浏览器无法保存草稿，请导出 JSON。' : message || '草稿保存在此浏览器' }}</p>
        </section>
      </aside>
    </div>

    <dialog ref="importDialog" class="replay-dialog" aria-labelledby="replay-import-title">
      <form @submit.prevent="importReplay">
        <header class="replay-panel-header"><h2 id="replay-import-title">导入棋谱</h2><button class="replay-button" type="button" @click="importDialog?.close()">关闭</button></header>
        <label>选择 JSON 文件<input type="file" accept=".json,application/json" @change="readImportFile" /></label>
        <label>或粘贴棋谱 JSON<textarea v-model="importText" rows="7" spellcheck="false" /></label>
        <p v-if="importError" class="replay-status" role="alert">{{ importError }}</p>
        <button class="replay-button replay-primary" type="submit" :disabled="importing || !importText.trim()">导入到编辑器</button>
      </form>
    </dialog>

    <dialog ref="markDialog" class="replay-dialog replay-mark-dialog" aria-labelledby="replay-mark-title">
      <form @submit.prevent="saveMark(markText)">
        <header class="replay-panel-header">
          <h2 id="replay-mark-title">{{ markHeading }}</h2>
          <button class="replay-button" type="button" @click="markDialog?.close()">关闭</button>
        </header>
        <div class="replay-mark-presets" aria-label="标记类型">
          <button v-for="preset in markPresets" :key="preset.kind" class="replay-button" type="button"
            :class="{ 'replay-primary': markKind === preset.kind }" :aria-pressed="markKind === preset.kind" @click="chooseMarkPreset(preset)">
            <span v-if="preset.text" aria-hidden="true">{{ preset.text }}</span>{{ preset.label }}
          </button>
        </div>
        <label>标记文字（最多 {{ REPLAY_CELL_MARK_MAX_LENGTH }} 个字或符号）<input v-model="markText" maxlength="32" autofocus /></label>
        <p v-if="markError" class="replay-status" role="alert">{{ markError }}</p>
        <div class="replay-mark-actions">
          <button class="replay-button replay-danger" type="button" :disabled="!existingMark" @click="saveMark('')">清除标记</button>
          <button class="replay-button replay-primary" type="submit" :disabled="!markText.trim()">保存标记</button>
        </div>
      </form>
    </dialog>
  </main>
</template>

<style scoped src="./ReplayRoute.css"></style>
