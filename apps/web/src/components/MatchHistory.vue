<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useId, watchEffect } from "vue";
import type { PlayerId } from "@numeral-lord/game-core";
import type { MatchHistoryCommand, MatchHistoryRecord, MatchHistorySummary } from "../rooms/match-history";

const props = defineProps<{
  open: boolean;
  records: readonly MatchHistorySummary[];
  status: "loading" | "ready" | "error";
  writeFailed?: boolean;
  loadRecord: (id: string) => Promise<MatchHistoryRecord | null | undefined>;
}>();
const emit = defineEmits<{ close: []; edit: [matchId?: string] }>();

const RECORDS_PER_PAGE = 12;
const COMMANDS_PER_PAGE = 50;
const dialog = ref<HTMLDialogElement | null>(null);
const jsonField = ref<HTMLTextAreaElement | null>(null);
const closeButton = ref<HTMLButtonElement | null>(null);
const backButton = ref<HTMLButtonElement | null>(null);
const titleId = useId();
const recordId = ref<string | null>(null);
const record = shallowRef<MatchHistoryRecord | null>(null);
const recordStatus = ref<"loading" | "ready" | "error">("ready");
let recordRequest = 0;
const page = ref(0);
const showJson = ref(false);
const copyMessage = ref("");
const timestampFormatter = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

const orderedRecords = computed(() => props.records.toSorted((a, b) => b.startedAt - a.startedAt));
const pageSize = computed(() => record.value ? COMMANDS_PER_PAGE : RECORDS_PER_PAGE);
const pageCount = computed(() => Math.max(1, Math.ceil((record.value?.commands.length ?? orderedRecords.value.length) / pageSize.value)));
const pageIndex = computed(() => Math.min(page.value, pageCount.value - 1));
const pageOffset = computed(() => pageIndex.value * pageSize.value);
const visibleRecords = computed(() => orderedRecords.value.slice(pageOffset.value, pageOffset.value + pageSize.value));
const visibleCommands = computed(() => record.value?.commands.slice(pageOffset.value, pageOffset.value + pageSize.value) ?? []);
const recordJson = computed(() => record.value ? JSON.stringify(record.value) : "");

watchEffect(() => {
  const element = dialog.value;
  if (!element) return;
  if (props.open && !element.open) element.showModal();
  if (!props.open && element.open) element.close();
}, { flush: "post" });

async function selectRecord(id: string | null): Promise<void> {
  const request = ++recordRequest;
  recordId.value = id;
  record.value = null;
  page.value = 0;
  showJson.value = false;
  copyMessage.value = "";
  dialog.value?.scrollTo({ top: 0 });

  if (!id) {
    if (dialog.value?.open) closeButton.value?.focus();
    return;
  }
  recordStatus.value = "loading";
  try {
    const result = await props.loadRecord(id);
    if (request !== recordRequest) return;
    record.value = result ?? null;
    recordStatus.value = result ? "ready" : "error";
  } catch {
    if (request !== recordRequest) return;
    recordStatus.value = "error";
  }
  await nextTick();
  if (request === recordRequest) backButton.value?.focus();
}

function closeHistory(): void {
  void selectRecord(null);
  emit("close");
}

function describePlayer(actorId: PlayerId, match: MatchHistoryRecord | MatchHistorySummary): string {
  const seat = /^player-(\d+)$/.exec(actorId)?.[1];
  const label = seat ? `${seat} 号位` : actorId;
  if (actorId === match.playerId) return `${label}（你）`;
  if (match.mode === "ai") return `${label}（AI）`;
  return match.players?.find(({ id }) => id === actorId)?.displayName || label;
}

function describeResult(match: MatchHistoryRecord | MatchHistorySummary): string {
  if (match.phase !== "finished") return "未结算";
  if (!match.winners.length) return "平局";
  const team = match.players?.find(({ id }) => id === match.playerId)?.teamId;
  if (team) return match.winners.includes(team) ? "胜利" : "落败";
  return `${match.winners.map((id) => id.replace(/^team-(\d+)$/, "$1 队")).join("、")}获胜`;
}

function describeRecord(match: MatchHistoryRecord | MatchHistorySummary): string {
  const mode = match.mode === "ai" ? "人机" : "联机";
  const seat = match.playerId ? describePlayer(match.playerId, match) : "观战";
  return `${mode} · ${seat} · 第 ${match.round} 回合 · ${describeResult(match)}`;
}

function cellLabel(id: string): string {
  const coordinates = /^(\d+),(\d+)$/.exec(id);
  if (!coordinates) return id;
  const column = Number(coordinates[1]) + 1;
  const row = Number(coordinates[2]) + 1;
  return `第 ${row} 行第 ${column} 列`;
}

function describeCommand(command: MatchHistoryCommand): string {
  const source = command.sourceCellId ? cellLabel(command.sourceCellId) : "unitId" in command ? command.unitId : "";
  switch (command.type) {
    case "move-unit": return `${source} 移动到 ${cellLabel(command.destinationId)}`;
    case "attack-unit": return `${source} 攻击 ${cellLabel(command.targetId)}`;
    case "reinforce-unit": return `${source} 增加 1 点`;
    case "end-action-phase": return "结束行动";
    case "end-reinforcement-phase": return "结束加点";
  }
}

async function copyRecord(): Promise<void> {
  const match = record.value;
  if (!match) return;
  try {
    await navigator.clipboard.writeText(recordJson.value);
    if (record.value === match) copyMessage.value = "已复制棋谱。";
    return;
  } catch {
    if (record.value !== match) return;
  }
  showJson.value = true;
  await nextTick();
  if (record.value !== match || !jsonField.value) return;
  jsonField.value.focus();
  jsonField.value.select();
  copyMessage.value = "棋谱已选中，可以手动复制。";
}

function downloadRecord(): void {
  if (!record.value) return;
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([recordJson.value], { type: "application/json" }));
  link.href = url;
  link.download = `numeral-lord-${record.value.mode}-${record.value.startedAt}.json`;
  dialog.value?.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
</script>

<template>
  <dialog ref="dialog" class="match-history" :aria-labelledby="titleId" @close="closeHistory">
    <header class="history-header">
      <h2 :id="titleId">历史对局</h2>
      <div class="history-header-actions">
        <button class="ghost" type="button" @click="emit('edit')">棋谱编辑器</button>
        <button ref="closeButton" class="ghost" type="button" autofocus @click="dialog?.close()">关闭</button>
      </div>
    </header>
    <p v-if="writeFailed" class="history-message history-warning" role="status">浏览器未能保存部分对局。</p>
    <nav v-if="status === 'ready' && (!recordId || record) && pageCount > 1" class="history-pages" :aria-label="record ? '步骤分页' : '棋谱分页'">
      <button class="ghost" type="button" :disabled="pageIndex === 0" @click="page = pageIndex - 1">上一页</button>
      <span aria-live="polite">{{ pageIndex + 1 }} / {{ pageCount }}</span>
      <button class="ghost" type="button" :disabled="pageIndex + 1 >= pageCount" @click="page = pageIndex + 1">下一页</button>
    </nav>

    <p v-if="status === 'loading'" class="history-message" role="status">正在读取棋谱…</p>
    <p v-else-if="status === 'error'" class="history-message" role="alert">浏览器暂时无法读取本地棋谱。</p>
    <section v-else-if="recordId" class="history-detail" :aria-label="record ? `${record.mapName}棋谱` : '棋谱详情'">
      <div class="history-summary">
        <div v-if="record" class="history-info">
          <h3>{{ record.mapName }}</h3>
          <p>{{ describeRecord(record) }} · {{ timestampFormatter.format(record.startedAt) }}</p>
        </div>
        <button ref="backButton" class="ghost" type="button" @click="selectRecord(null)">返回列表</button>
      </div>
      <p v-if="recordStatus === 'loading'" class="history-message" role="status">正在读取本局棋谱…</p>
      <p v-else-if="recordStatus === 'error'" class="history-message" role="alert">暂时无法读取本局棋谱。</p>
      <template v-else-if="record">
        <p v-if="!record.complete" class="history-message">部分步骤缺失，以下是本机记录到的操作。</p>
        <p v-if="!record.commands.length" class="history-message">本局还没有操作记录。</p>
        <ol v-else class="history-commands" aria-label="对局步骤">
          <li v-for="command in visibleCommands" :key="command.commandId" :value="command.expectedSequence - record.initialSequence + 1">
            <strong>{{ describePlayer(command.actorId, record) }}</strong>
            {{ describeCommand(command) }}
          </li>
        </ol>
        <div class="history-actions">
          <button class="primary" type="button" @click="emit('edit', record.id)">在编辑器打开</button>
          <button class="ghost" type="button" @click="copyRecord">复制棋谱</button>
          <button class="ghost" type="button" @click="downloadRecord">下载 JSON</button>
          <button class="ghost" type="button" :aria-expanded="showJson" @click="showJson = !showJson">{{ showJson ? '收起 JSON' : '查看 JSON' }}</button>
        </div>
        <p v-if="copyMessage" class="copy-status" role="status">{{ copyMessage }}</p>
        <textarea v-if="showJson" ref="jsonField" class="history-json" :value="recordJson" aria-label="原始棋谱 JSON" readonly spellcheck="false" />
      </template>
    </section>
    <p v-else-if="!orderedRecords.length" class="history-message">还没有棋谱。对局开始后会自动保存到此浏览器。</p>
    <ul v-else class="history-records" aria-label="已保存对局">
      <li v-for="match in visibleRecords" :key="match.id">
        <button class="ghost history-record" type="button" @click="selectRecord(match.id)">
          <span class="history-record-heading">
            <strong>{{ match.mapName }}</strong>
            <span>{{ timestampFormatter.format(match.startedAt) }}</span>
          </span>
          <span>{{ describeRecord(match) }} · {{ match.commandCount }} 步</span>
        </button>
      </li>
    </ul>
  </dialog>
</template>

<style scoped>
.match-history {
  width: min(640px, calc(100% - 24px));
  max-width: none;
  max-height: min(700px, calc(100dvh - 24px));
  padding: clamp(12px, 4vw, 24px);
  border: 1px solid rgba(153, 200, 233, .42);
  border-radius: 18px;
  background: linear-gradient(150deg, #20334c, #142238);
  box-shadow: 0 22px 80px rgba(0, 0, 0, .42);
  color: #eef4ff;
  overflow: auto;
  overscroll-behavior: contain;
  color-scheme: dark;
}
.match-history::backdrop { background: rgba(5, 11, 19, .68); }
.history-header, .history-summary, .history-record-heading, .history-pages {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.history-header h2, .history-summary h3 { margin: 0; }
.history-header-actions { display: flex; gap: 6px; }
.history-summary { align-items: start; margin: 12px 0 8px; }
.history-info { min-width: 0; overflow-wrap: anywhere; }
.history-info p { margin: 5px 0 0; color: #b8cae3; font-size: 12px; }
.history-message { margin: 12px 0; color: #b8cae3; font-size: 13px; }
.history-warning { color: #f6d5a3; }
.history-header button, .history-summary button, .history-pages button, .history-actions button {
  width: auto;
  min-height: 44px;
  margin: 0;
  white-space: nowrap;
}
.history-records { display: grid; gap: 8px; padding: 0; margin: 12px 0 0; list-style: none; }
.history-record { display: grid; gap: 4px; margin: 0; text-align: left; line-height: 1.5; }
.history-record-heading { flex-wrap: wrap; }
.history-record-heading strong { min-width: 0; color: #eef4ff; font-size: 14px; overflow-wrap: anywhere; }
.history-commands { margin: 10px 0; padding-left: 32px; color: #b8cae3; font-size: 13px; line-height: 1.6; }
.history-commands li { padding: 3px 0; overflow-wrap: anywhere; }
.history-commands strong { color: #eef4ff; margin-right: 4px; }
.history-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.history-pages { justify-content: center; margin-top: 12px; color: #b8cae3; font-size: 12px; }
.history-json {
  display: block;
  width: 100%;
  min-height: 90px;
  max-height: 240px;
  margin-top: 10px;
  padding: 10px;
  resize: vertical;
  border: 1px solid rgba(154, 223, 252, .22);
  border-radius: 8px;
  background: rgba(4, 11, 20, .45);
  color: #f4f8ff;
  font: 12px/1.55 ui-monospace, Consolas, monospace;
}
.copy-status { margin: 8px 0; font-size: 12px; }
</style>
