<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useRoute } from "vue-router";
import { coreTerrainCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { getLegalIntents, getPoweredUnitIds, type CellId, type GameIntent, type UnitId } from "@numeral-lord/game-core";
import HexBoard from "../components/HexBoard.vue";
import { loadedTerrainCatalogRevision, resolveMapCatalogs, terrainVisualAssetsForCatalogs } from "../content/installed-content";
import { aiChallengeMap } from "../rooms/ai-match";
import { readMatchHistoryRecord } from "../rooms/match-history";
import { loadReplayMapMods } from "../rooms/replay-map-mods";
import {
  REPLAY_ROOT_ID, annotateReplayNode, appendReplayMove, createReplayDocument, decodeReplayDocument,
  getReplayPath, promoteReplayBranch, pruneReplayBranch, replayFromMatchHistory, replayPosition,
  validateReplayPositions, type ReplayDocument, type ReplayNode
} from "../rooms/replay-tree";

const route = useRoute();
const doc = shallowRef<ReplayDocument>();
const selectedId = ref(REPLAY_ROOT_ID);
const lineEndId = ref(REPLAY_ROOT_ID);
const selectedUnitId = ref<UnitId | null>(null);
const editMode = ref(false);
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
  if (!doc.value) return { state: null, error: "" };
  try { return { state: replayPosition(doc.value, selectedId.value, catalog.value), error: "" }; }
  catch (error) { return { state: null, error: error instanceof Error ? error.message : "无法还原此局面。" }; }
});
const game = computed(() => position.value.state);
const currentPlayer = computed(() => game.value?.players[game.value.turn.currentPlayerId]);
const powered = computed(() => game.value ? [...getPoweredUnitIds(game.value, terrains.value)] : []);
const legal = computed(() => game.value && editMode.value ? getLegalIntents(game.value, terrains.value, coreUnitCatalog) : []);
const actionable = computed(() => [...new Set(legal.value.flatMap((intent) => "unitId" in intent ? [intent.unitId] : []))]);
const targets = computed(() => legal.value.flatMap((intent) => {
  if (!("unitId" in intent) || intent.unitId !== selectedUnitId.value) return [];
  return intent.type === "move-unit" ? [intent.destinationId] : intent.type === "attack-unit" ? [intent.targetId] : [];
}));
const endPhase = computed(() => legal.value.find((intent) => intent.type === "end-action-phase" || intent.type === "end-reinforcement-phase"));
const selectedNode = computed(() => doc.value?.nodes[selectedId.value]);
const line = computed(() => doc.value ? getReplayPath(doc.value, lineEndId.value) : []);
const stepIndex = computed(() => Math.max(0, line.value.findIndex((node) => node.id === selectedId.value)));
const lastStep = computed(() => Math.max(0, line.value.length - 1));
const selectedPath = computed(() => new Set(doc.value ? getReplayPath(doc.value, selectedId.value).map(({ id }) => id) : []));
const tree = computed(() => {
  if (!doc.value) return [];
  const nodes = doc.value.nodes;
  const rows: { node: ReplayNode; depth: number; step: number; branch: boolean }[] = [];
  const pending = [{ id: REPLAY_ROOT_ID, depth: 0, step: 0, branch: false }];
  while (pending.length) {
    const { id, depth, step, branch } = pending.pop()!;
    const node = nodes[id]!;
    rows.push({ node, depth, step, branch });
    for (let index = node.children.length - 1; index >= 0; index--) {
      pending.push({ id: node.children[index]!, depth: depth + (index > 0 ? 1 : 0), step: step + 1, branch: index > 0 });
    }
  }
  return rows;
});
const branchCount = computed(() => tree.value.filter((row) => row.branch).length);
const onMainline = computed(() => doc.value ? getReplayPath(doc.value, selectedId.value).every((node, index, path) =>
  index === 0 || path[index - 1]?.children[0] === node.id) : true);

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
  editMode.value = false;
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
  const sourceCellId = "unitId" in intent ? state.units[intent.unitId]?.cellId : undefined;
  const wasBranch = !!selectedNode.value?.children.length;
  const move = appendReplayMove(doc.value, selectedId.value, intent, { actorId: state.turn.currentPlayerId, ...(sourceCellId ? { sourceCellId } : {}) });
  if (move.document !== doc.value) message.value = wasBranch ? "已添加新分支。" : "已添加着法。";
  changeDocument(move.document, move.nodeId);
}

function onCellClick(cellId: CellId): void {
  const state = game.value;
  if (!state || !editMode.value) return;
  const unitId = state.cells[cellId]?.unitId;
  const intent = legal.value.find((move) => move.type === "reinforce-unit" ? move.unitId === unitId
    : "unitId" in move && move.unitId === selectedUnitId.value && (move.type === "move-unit" ? move.destinationId === cellId : move.targetId === cellId));
  if (intent) addMove(intent);
  else selectedUnitId.value = unitId && actionable.value.includes(unitId) ? unitId : null;
}

function toggleEditing(): void {
  stopPlayback();
  selectedUnitId.value = null;
  editMode.value = !editMode.value;
}

function newReplay(): void {
  const record = createReplayDocument({ title: "未命名棋谱", mapCode: doc.value?.mapCode ?? aiChallengeMap.code });
  changeDocument(record, REPLAY_ROOT_ID);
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

function cellLabel(id?: CellId): string {
  if (!id) return "";
  const [column, row] = id.split(",").map(Number);
  return Number.isInteger(column) && Number.isInteger(row) ? `${row! + 1}行${column! + 1}列` : id;
}

function labelMove(node: ReplayNode): string {
  const intent = node.intent;
  if (!intent) return "初始局面";
  const source = cellLabel(node.sourceCellId);
  switch (intent.type) {
    case "move-unit": return `${source ? `${source} → ` : "移动至 "}${cellLabel(intent.destinationId)}`;
    case "attack-unit": return `${source ? `${source} ` : ""}攻击 ${cellLabel(intent.targetId)}`;
    case "reinforce-unit": return source ? `${source} 加 1 点` : "为单位加 1 点";
    case "end-action-phase": return "结束行动";
    case "end-reinforcement-phase": return "结束加点";
  }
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
              <span v-else><i :style="{ background: currentPlayer?.color }" />{{ currentPlayer?.displayName }} · {{ game.turn.phase === 'action' ? '行动' : `剩余 ${currentPlayer?.reinforcementPoints ?? 0} 点` }}</span>
            </p>
          </div>
          <div class="replay-controls">
            <button class="replay-button" :class="{ 'replay-primary': editMode }" type="button" :aria-pressed="editMode" :disabled="!game" @click="toggleEditing">{{ editMode ? '正在试走' : '试走分支' }}</button>
            <button v-if="endPhase" class="replay-button" type="button" @click="addMove(endPhase)">{{ endPhase.type === 'end-action-phase' ? '结束行动' : '结束加点' }}</button>
            <button class="replay-button" type="button" :disabled="!game" aria-label="重置棋盘视图" @click="boardRef?.resetZoom()">适合窗口</button>
          </div>
        </div>
        <div class="replay-board-frame">
          <HexBoard v-if="game" ref="boardRef" :state="game" fit-to-viewport :selected-unit-id="selectedUnitId"
            :legal-action-cell-ids="targets" :actionable-unit-ids="actionable" :powered-unit-ids="powered"
            :terrain-catalog="terrains" :terrain-visual-assets="visualAssets" @cell-click="onCellClick" @background-click="selectedUnitId = null" />
          <p v-else-if="loadingMap" class="replay-status" role="status">正在加载棋谱所需地图内容…</p>
          <p v-else class="replay-status" role="alert">{{ mapLoadError || position.error }}</p>
        </div>
        <div class="replay-playback">
          <div class="replay-controls">
            <button class="replay-button replay-icon" type="button" aria-label="回到起始局面" :disabled="stepIndex === 0" @click="stopPlayback(); seek(0)">|‹</button>
            <button class="replay-button replay-icon" type="button" aria-label="上一步" :disabled="stepIndex === 0" @click="stopPlayback(); seek(stepIndex - 1)">‹</button>
            <button class="replay-button replay-icon" type="button" :aria-label="isPlaying ? '暂停回放' : '播放棋谱'" :disabled="!lastStep" @click="togglePlayback">{{ isPlaying ? 'Ⅱ' : '▶' }}</button>
            <button class="replay-button replay-icon" type="button" aria-label="下一步" :disabled="stepIndex >= lastStep" @click="stopPlayback(); seek(stepIndex + 1)">›</button>
            <button class="replay-button replay-icon" type="button" aria-label="跳到线路末尾" :disabled="stepIndex >= lastStep" @click="stopPlayback(); seek(lastStep)">›|</button>
          </div>
          <input type="range" min="0" :max="lastStep" :value="stepIndex" aria-label="棋谱播放进度" :disabled="!lastStep" @input="stopPlayback(); seek(Number(($event.target as HTMLInputElement).value))" />
          <span class="replay-step">{{ stepIndex }} / {{ lastStep }}</span>
        </div>
      </section>

      <aside class="replay-side">
        <section class="replay-tree-panel" aria-label="着法树">
          <header class="replay-panel-header">
            <div><h2>着法树</h2><small>{{ tree.length - 1 }} 步 · {{ branchCount }} 条支线</small></div>
            <button class="replay-button" type="button" :disabled="!undoHistory.length" @click="undo">撤销</button>
          </header>
          <ol class="replay-tree">
            <li v-for="row in tree" :key="row.node.id" :style="{ '--depth': Math.min(row.depth, 5) }">
              <button class="replay-node" :class="{ 'is-path': selectedPath.has(row.node.id), 'is-active': row.node.id === selectedId }" type="button"
                :aria-current="row.node.id === selectedId ? 'step' : undefined" @click="selectNode(row.node.id)">
                <span class="replay-node-step">{{ row.step || '–' }}</span>
                <span v-if="row.node.actorId" class="replay-seat-dot" :style="{ background: game?.players[row.node.actorId]?.color }" :title="game?.players[row.node.actorId]?.displayName" />
                <span class="replay-node-label">{{ labelMove(row.node) }}</span>
                <small v-if="row.branch">支线</small>
                <small v-if="row.node.note" title="有备注" aria-label="有备注">▤</small>
              </button>
            </li>
          </ol>
          <div class="replay-branch-actions">
            <button class="replay-button" type="button" :disabled="onMainline" @click="promote">设为主线</button>
            <button class="replay-button replay-danger" type="button" :disabled="!selectedNode?.parentId" @click="prune">剪除分支</button>
          </div>
        </section>

        <section class="replay-note-panel" aria-label="局面备注">
          <header class="replay-note-header">
            <h2>局面备注</h2><small>{{ stepIndex ? `第 ${stepIndex} 步` : '开局' }}</small>
          </header>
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
  </main>
</template>

<style scoped src="./ReplayRoute.css"></style>
