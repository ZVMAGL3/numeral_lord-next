<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import type { GameState } from "@numeral-lord/game-core";
import { getReplayForkLayout } from "../rooms/replay-fork-layout";
import { formatReplayCell, formatReinforcementVector, type ReplayReinforcementVector } from "../rooms/replay-reinforcement-vector";
import { getReplayPath, type ReplayDocument, type ReplayNode } from "../rooms/replay-tree";

const props = defineProps<{
  document: ReplayDocument;
  selectedId: string;
  players?: GameState["players"] | undefined;
}>();
const emit = defineEmits<{ select: [nodeId: string] }>();

const viewport = ref<HTMLDivElement | null>(null);
const layout = computed(() => getReplayForkLayout(props.document));
const lanesByNode = computed(() => new Map(layout.value.nodes.map(({ node, lane }) => [node.id, lane])));
const selectedPath = computed(() => new Set(getReplayPath(props.document, props.selectedId).map(({ id }) => id)));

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

function moveLabel(node: ReplayNode, allocation: ReplayReinforcementVector): string {
  const source = node.sourceCellId && formatReplayCell(node.sourceCellId);
  switch (node.intent?.type) {
    case "move-unit": return `${source ? `${source} → ` : "移动至 "}${formatReplayCell(node.intent.destinationId)}`;
    case "attack-unit": return `${source ? `${source} ⚔ ` : "攻击 "}${formatReplayCell(node.intent.targetId)}`;
    case "reinforce-unit": return formatReinforcementVector(allocation);
    case "end-action-phase": return "结束行动";
    case "end-reinforcement-phase": return "结束加点";
    default: return "初始局面";
  }
}
</script>

<template>
  <div ref="viewport" class="fork-viewport" role="group" aria-label="棋谱分叉图">
    <div class="fork-canvas" :style="{ '--lanes': layout.lanes, '--steps': layout.maxStep + 1 }">
      <template v-for="row in layout.nodes" :key="row.node.id">
        <div v-if="row.parentId !== null" aria-hidden="true" class="fork-link"
          :class="{ 'is-turn': lanesByNode.get(row.parentId) !== row.lane, 'is-variation': !row.mainline, 'is-on-path': selectedPath.has(row.nodeIds[0]!) }"
          :style="{ '--lane': row.lane, '--row': row.step, '--parent-lane': lanesByNode.get(row.parentId) ?? 0 }" />
        <button class="fork-node" type="button" :class="{ 'is-variation': !row.mainline, 'is-root': !row.step }"
          :style="{ '--lane': row.lane, '--row': row.step }"
          :aria-current="row.nodeIds.includes(selectedId) ? 'step' : undefined"
          :title="moveLabel(row.node, row.allocation)" @click="emit('select', row.node.id)">
          <span v-if="row.step" class="fork-node-meta">
            <span class="fork-seat" aria-hidden="true" :style="{ background: row.node.actorId && players?.[row.node.actorId]?.color || undefined }" />
            <span>{{ row.firstMove === row.lastMove ? `第 ${row.lastMove} 步` : `第 ${row.firstMove}–${row.lastMove} 步` }}</span>
            <span v-if="row.node.note" class="fork-note" aria-label="有备注">▤</span>
          </span>
          <span class="fork-node-label">{{ row.allocation.length > 1 ? `${row.allocation.length} 处加 ${row.nodeIds.length} 点` : moveLabel(row.node, row.allocation) }}<span v-if="!row.step && row.node.note" class="fork-root-note" aria-label="有备注"> ▤</span></span>
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.fork-viewport {
  min-height: 0;
  flex: 1;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  container-type: inline-size;
  background: radial-gradient(circle, #a7bacb24 1px, transparent 1px) 0 0 / 16px 16px #0d1824;
}

.fork-canvas {
  --inset: 13px;
  --column-gap: 22px;
  --node-width: clamp(104px, calc((100cqi - 2 * var(--inset) - var(--column-gap)) / 2), 148px);
  --column-pitch: calc(var(--node-width) + var(--column-gap));
  --node-height: 47px;
  --row-gap: 25px;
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
  flex-direction: column;
  align-items: stretch;
  justify-content: center;
  gap: 3px;
  margin: 0;
  padding: 4px 9px;
  border: 1px solid #385665;
  border-radius: 8px;
  background: #172938;
  color: var(--replay-ink);
  font: inherit;
  font-weight: 700;
  line-height: 1.1;
  text-align: left;
}

.fork-canvas .fork-node.is-root { align-items: center; }
.fork-canvas .fork-node.is-variation { border-color: #685338; background: #272930; }
.fork-canvas .fork-node:hover:enabled { border-color: #7ca7b4; background: #233c4a; }
.fork-canvas .fork-node:focus-visible { outline: 2px solid var(--replay-accent); outline-offset: 2px; }
.fork-canvas .fork-node[aria-current='step'] {
  border-color: var(--replay-accent);
  background: #1b3a40;
  box-shadow: 0 0 0 2px #96e7d42a;
  color: #e0fff6;
}

.fork-node-meta {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 5px;
  color: var(--replay-muted);
  font-size: 10px;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}

.fork-seat { width: 7px; height: 7px; flex: none; border-radius: 50%; background: #5f788a; }
.fork-note { margin-inline-start: auto; }
.fork-note, .fork-root-note { color: var(--replay-accent); }
.fork-node-label { overflow: hidden; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }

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
.fork-link.is-turn::after { left: 0; border-top: 2px solid currentColor; border-top-right-radius: 7px; }

@container (max-width: 318px) {
  .fork-canvas { --inset: 9px; --column-gap: 15px; --row-gap: 20px; }
  .fork-canvas .fork-node { padding-inline: 6px; }
  .fork-node-label { font-size: 11px; }
}
</style>
