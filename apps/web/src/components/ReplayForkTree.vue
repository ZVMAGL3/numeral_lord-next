<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import type { CellId, GameState } from "@numeral-lord/game-core";
import { getReplayForkLayout } from "../rooms/replay-fork-layout";
import { describeReplayMove } from "../rooms/replay-notation";
import { getReinforcementVector } from "../rooms/replay-reinforcement-vector";
import { getReplayPath, REPLAY_ROOT_ID, type ReplayDocument, type ReplayNode } from "../rooms/replay-tree";

const props = defineProps<{
  document: ReplayDocument;
  selectedId: string;
  players?: GameState["players"] | undefined;
  recordedSources: ReadonlyMap<string, CellId>;
}>();
const emit = defineEmits<{ select: [nodeId: string] }>();

const viewport = ref<HTMLDivElement | null>(null);
const layout = computed(() => getReplayForkLayout(props.document));
const rows = computed(() => layout.value.nodes.map((row) => ({
  ...row,
  notation: describeReplayMove(row.node.intent, row.node.sourceCellId ?? props.recordedSources.get(row.node.id), row.allocation)
})));
const rowsByNode = computed(() => new Map(rows.value.flatMap((row) => row.nodeIds.map((id) => [id, row] as const))));
const selectedPath = computed(() => new Set(getReplayPath(props.document, props.selectedId).map(({ id }) => id)));
const selectedLabel = computed(() => {
  const row = rowsByNode.value.get(props.selectedId);
  if (!row) return undefined;
  if (row.node.id === props.selectedId) return row.notation;
  const placements = row.nodeIds.slice(0, row.nodeIds.indexOf(props.selectedId) + 1).flatMap((id) => {
    const node = props.document.nodes[id];
    return node?.intent?.type === "reinforce-unit" ? [{ cellId: node.sourceCellId, unitId: node.intent.unitId }] : [];
  });
  return describeReplayMove(row.node.intent, undefined, getReinforcementVector(placements));
});

function revealSelection(): void {
  const container = viewport.value;
  const card = container?.querySelector<HTMLButtonElement>('[aria-current="step"]');
  if (!container || !card) return;
  const padding = 5;
  const x = card.offsetLeft - container.scrollLeft;
  const y = card.offsetTop - container.scrollTop;
  if (x < padding) container.scrollLeft = card.offsetLeft - padding;
  else if (x + card.offsetWidth + padding > container.clientWidth) {
    container.scrollLeft = card.offsetLeft + card.offsetWidth + padding - container.clientWidth;
  }
  if (y < padding) container.scrollTop = card.offsetTop - padding;
  else if (y + card.offsetHeight + padding > container.clientHeight) {
    container.scrollTop = card.offsetTop + card.offsetHeight + padding - container.clientHeight;
  }
}

onMounted(revealSelection);
watch([() => props.selectedId, layout], revealSelection, { flush: "post" });

function annotationsLabel(node: ReplayNode): string {
  return `${node.note ? ' · 有备注' : ''}${node.cellMarks?.length ? ' · 有棋盘标记' : ''}${node.actionMarks?.length ? ' · 有落点标记' : ''}`;
}
</script>

<template>
  <div ref="viewport" class="fork-viewport" role="group" aria-label="棋谱分叉图">
    <div class="fork-canvas" :style="{ '--lanes': layout.lanes, '--steps': layout.maxStep + 1 }">
      <template v-for="row in rows" :key="row.node.id">
        <div v-if="row.parentId !== null" aria-hidden="true" class="fork-link"
          :class="{ 'is-turn': rowsByNode.get(row.parentId)?.lane !== row.lane, 'is-variation': !row.mainline, 'is-on-path': selectedPath.has(row.nodeIds[0]!) }"
          :style="{ '--lane': row.lane, '--row': row.step, '--parent-lane': rowsByNode.get(row.parentId)?.lane ?? 0 }" />
        <button class="fork-node" type="button" :class="{ 'is-variation': !row.mainline, 'is-annotated': row.node.note || row.node.cellMarks?.length || row.node.actionMarks?.length }"
          :style="{ '--lane': row.lane, '--row': row.step, '--seat-color': (row.node.actorId && players?.[row.node.actorId]?.color) || undefined }"
          :aria-current="row.nodeIds.includes(selectedId) ? 'step' : undefined"
          :aria-label="`${row.step ? `第 ${row.firstMove === row.lastMove ? row.lastMove : `${row.firstMove}–${row.lastMove}`} 步 ` : ''}${row.notation.description}${annotationsLabel(row.node)}`"
          :title="`${row.notation.text} · ${row.notation.description}${annotationsLabel(row.node)}`" @click="emit('select', row.node.id)">
          <span class="fork-symbol" aria-hidden="true">{{ row.notation.token }}</span>
        </button>
      </template>
    </div>
  </div>
  <p v-if="selectedLabel" class="fork-detail" :title="`${selectedLabel.text} · ${selectedLabel.description}`">
    <strong v-if="selectedId !== REPLAY_ROOT_ID" class="fork-symbol">{{ selectedLabel.text }}</strong>
    <span>{{ selectedLabel.description }}</span>
  </p>
</template>

<style scoped>
.fork-viewport {
  min-height: 0;
  flex: 1;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  container-type: inline-size;
  background: #0d1824;
}

.fork-detail {
  flex: none;
  min-width: 0;
  max-height: 72px;
  margin: 0;
  padding: 5px 10px;
  overflow: auto;
  overflow-wrap: anywhere;
  border-top: 1px solid var(--replay-line);
  color: var(--replay-muted);
  font-size: 11px;
  line-height: 1.3;
}

.fork-canvas {
  --inset: 10px;
  --column-gap: 14px;
  --node-width: 54px;
  --column-pitch: calc(var(--node-width) + var(--column-gap));
  --node-height: 29px;
  --row-gap: 9px;
  --row-pitch: calc(var(--node-height) + var(--row-gap));
  position: relative;
  width: calc(2 * var(--inset) + var(--lanes) * var(--column-pitch) - var(--column-gap));
  min-width: 100%;
  height: calc(2 * var(--inset) + var(--steps) * var(--row-pitch) - var(--row-gap));
}

.fork-canvas .fork-node {
  position: absolute;
  z-index: 2;
  top: calc(var(--inset) + var(--row) * var(--row-pitch));
  left: calc(var(--inset) + var(--lane) * var(--column-pitch));
  display: flex;
  width: var(--node-width);
  height: var(--node-height);
  min-width: 0;
  align-items: center;
  justify-content: center;
  gap: 4px;
  margin: 0;
  padding: 2px 4px;
  border: 1px solid #2d4658;
  border-inline-start: 2px solid var(--seat-color, #3a566b);
  border-radius: 5px;
  background: #172938;
  color: var(--replay-ink);
  font: inherit;
  font-weight: 700;
  line-height: 1.1;
  text-align: left;
}

.fork-canvas .fork-node.is-variation { background: #222730; }
.fork-canvas .fork-node:hover:enabled { background: #233c4a; }
.fork-canvas .fork-node:focus-visible { outline: 2px solid var(--replay-accent); outline-offset: 2px; }
.fork-canvas .fork-node[aria-current='step'] {
  border-color: var(--replay-accent);
  border-inline-start-color: var(--seat-color, var(--replay-accent));
  background: #1b3a40;
  box-shadow: 0 0 0 2px #96e7d42a;
  color: #e0fff6;
}

.fork-symbol { min-width: 0; overflow: hidden; font: 700 12px/1.1 ui-monospace, Consolas, monospace; text-overflow: ellipsis; white-space: nowrap; }
.fork-detail strong { margin-inline-end: 8px; color: var(--replay-accent); white-space: normal; }
.fork-node.is-annotated::after {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--replay-accent);
  content: '';
}

.fork-link {
  position: absolute;
  top: calc(var(--inset) + var(--row) * var(--row-pitch) - var(--row-gap));
  left: calc(var(--inset) + var(--parent-lane) * var(--column-pitch) + var(--node-width) / 2 - 1px);
  width: calc((var(--lane) - var(--parent-lane)) * var(--column-pitch) + 2px);
  height: var(--row-gap);
  color: #527482;
  pointer-events: none;
}

.fork-link.is-variation { color: #a38861; }
.fork-link.is-on-path { z-index: 1; color: #8acbbb; }
.fork-link.is-variation.is-on-path { color: #e2b880; }
.fork-link::before, .fork-link::after { position: absolute; content: ''; }
.fork-link::before { inset: 0 auto 50% 0; border-left: 2px solid currentColor; }
.fork-link::after { inset: 50% 0 0 auto; border-right: 2px solid currentColor; }
.fork-link.is-turn::after { left: 0; border-top: 2px solid currentColor; border-top-right-radius: 4px; }

@container (max-width: 318px) {
  .fork-canvas { --inset: 7px; --column-gap: 10px; --node-width: 51px; }
}
</style>
