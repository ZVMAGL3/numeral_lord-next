<script setup lang="ts">
import { provide, proxyRefs, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useAppRuntime } from "./app/app-runtime";
import { appRuntimeKey } from "./app/app-runtime-key";
import FullscreenControl from "./components/FullscreenControl.vue";
import MatchHistory from "./components/MatchHistory.vue";

const runtime = useAppRuntime();
const router = useRouter();
provide(appRuntimeKey, runtime);
const home = proxyRefs(runtime.home);
const {
  showHome, showMaps, showWorkshop, showRoomEntry, showLobby, showGame, showGameLoading,
  isAiPage,
  hoveredTeamColor, currentPlayer, teamColors, relayStatus, relayRoomId, relayIsHost,
  isSpectator, relayPlayerId, matchClockLabel, stepClockLabel, stepClockUrgent, overtimeClockLabel,
  overtimeClockUrgent, configuredMaps, battleLobbyStatus,
  workshopStatus, publicBattleRooms, lobbyState, privateReservePlayer, privateReserveIncome,
  gameOptionsOpen, gameActionsOpen, game, requestHome, requestBattleHall, openNotationDialog, resetMatch, zoomBoard,
  openMatchHistory, surrenderPlayer, confirmSurrender
} = runtime.shell;
const surrenderDialog = ref<HTMLDialogElement>();
const resetDialog = ref<HTMLDialogElement>();
watch(() => showGame.value && game.value.turn.phase !== "finished", active => {
  if (active) return;
  resetDialog.value?.close();
  gameOptionsOpen.value = false;
  gameActionsOpen.value = false;
});
watch(surrenderPlayer, (player, previous) => {
  if (player?.id !== previous?.id) surrenderDialog.value?.close();
});
const {
  leaveDialogOpen, leaveDestination, leaveRoom, notationDialogOpen, notationText, latestContinuation,
  notationCopyMessage, copyNotation, connectionLogDialogOpen, connectionLogText,
  connectionLogCopyMessage, copyConnectionLog,
  matchHistoryOpen, matchHistoryRecords, matchHistoryStatus, matchHistoryWriteFailed, closeMatchHistory, loadMatchHistoryRecord
} = runtime.dialogs;

function openReplayEditor(matchId?: string): void {
  const editor = { name: "replays", query: matchId ? { match: matchId } : {} };
  closeMatchHistory();
  if (showGame.value || showLobby.value) {
    window.open(router.resolve(editor).href, "_blank", "noopener");
    return;
  }
  void router.push(editor);
}
</script>

<template>
<main class="app-shell" :class="{ 'home-shell': showHome, 'game-shell': showGame, 'ai-setup-shell': isAiPage && !showGame }" @click="gameActionsOpen = false; gameOptionsOpen = false">
    <header class="topbar" :class="{ 'game-topbar': showGame, 'battle-hall-topbar': showRoomEntry, 'lobby-topbar': showLobby }" :style="showGame ? { '--team-color': hoveredTeamColor ?? (currentPlayer ? teamColors.get(currentPlayer.teamId) : undefined) } : undefined">
      <div class="brand-block">
        <button v-if="showGame" class="game-options-trigger game-pause-trigger" type="button" aria-label="对局菜单（不会暂停其他玩家）" title="对局菜单" aria-haspopup="menu" :aria-expanded="gameOptionsOpen" @click.stop="gameOptionsOpen = !gameOptionsOpen; gameActionsOpen = false"><span class="pause-glyph" aria-hidden="true"><i></i><i></i></span></button>
        <button v-else-if="!showHome && !showMaps && !showWorkshop" class="topbar-back" @click="showLobby || isAiPage ? requestBattleHall() : requestHome()"><span aria-hidden="true">←</span> {{ showLobby || isAiPage ? '返回大厅' : '返回主页' }}</button>
        <template v-if="!showGame && !showRoomEntry && !isAiPage"><p class="eyebrow">NUMERAL LORD · EARLY ACCESS</p><h1>Numeral Lord</h1></template>
          <div v-if="showGame && gameOptionsOpen" class="game-options-menu" role="menu" @click.stop>
          <div v-if="isAiPage" class="game-options-status"><span class="turn-dot" />人机对战</div>
          <div v-else class="game-options-status" :class="{ connected: relayStatus === '已连接' }"><span class="turn-dot" />PvP {{ relayStatus }}<small v-if="relayRoomId">房间 {{ relayRoomId }}<template v-if="relayIsHost"> · 房主</template><template v-else-if="isSpectator"> · 观战</template><template v-else-if="relayPlayerId"> · {{ relayPlayerId }}</template></small></div>
          <button v-if="!isAiPage" type="button" role="menuitem" @click="connectionLogCopyMessage = ''; connectionLogDialogOpen = true; gameOptionsOpen = false">连接日志</button>
          <button type="button" role="menuitem" @click="openNotationDialog(); gameOptionsOpen = false">查看 / 复制本地棋谱</button>
          <button v-if="surrenderPlayer" type="button" role="menuitem" class="game-menu-surrender" @click="gameOptionsOpen = false; surrenderDialog?.showModal()">投降</button>
          <button v-if="isAiPage || relayStatus !== '已连接' || relayIsHost" type="button" role="menuitem" @click="gameOptionsOpen = false; resetDialog?.showModal()">{{ isAiPage ? '返回人机设置' : relayRoomId ? '返回准备房间' : '重置演示对局' }}</button>
          <button type="button" role="menuitem" class="game-menu-leave" @click="requestBattleHall(); gameOptionsOpen = false">返回战斗大厅</button>
        </div>
      </div>
      <div v-if="showGame" class="match-scoreboard" role="group" aria-label="对局状态">
        <div class="scoreboard-round"><span>回合</span><strong>{{ game.turn.round }}</strong></div>
        <div class="scoreboard-current">
          <span>点数</span>
          <strong v-if="privateReservePlayer">
            {{ privateReservePlayer.reinforcementPoints }}
            <small v-if="privateReserveIncome > 0" title="当前预计收益">+{{ privateReserveIncome }}</small>
          </strong>
          <strong v-else>—</strong>
        </div>
        <div v-if="!isAiPage" class="scoreboard-clock">
          <span id="match-clock-title">局时</span><strong role="timer" aria-labelledby="match-clock-title">{{ matchClockLabel }}</strong>
        </div>
        <div v-if="!isAiPage" class="scoreboard-clock" :class="{ 'scoreboard-clock-urgent': stepClockUrgent }">
          <span id="step-clock-title">步时</span><strong role="timer" aria-labelledby="step-clock-title">{{ stepClockLabel }}</strong>
        </div>
        <div v-if="!isAiPage && overtimeClockLabel !== null" class="scoreboard-clock" :class="{ 'scoreboard-clock-urgent': overtimeClockUrgent }">
          <span id="overtime-clock-title">加时</span><strong role="timer" aria-labelledby="overtime-clock-title">{{ overtimeClockLabel }}</strong>
        </div>
      </div>
      <div v-if="showRoomEntry" class="battle-hall-online" :class="{ disconnected: battleLobbyStatus === 'error' }"><span class="battle-online-dot" /><strong>{{ battleLobbyStatus === 'error' ? '离线' : '在线' }}</strong></div>
      <button v-if="showRoomEntry" class="match-history-trigger battle-history-trigger" type="button" @click="openMatchHistory">历史对局</button>
      <div v-if="!showRoomEntry" class="topbar-meta">
        <div v-if="showHome" class="topbar-home-name">
          <div class="topbar-player-label">
            <label for="home-player-name">玩家名字</label>
            <button class="match-history-trigger" type="button" @click="openMatchHistory">历史对局</button>
          </div>
          <input
            id="home-player-name"
            :value="home.playerName"
            type="text"
            maxlength="24"
            autocomplete="nickname"
            placeholder="输入你的名字"
            aria-label="玩家名字"
            @input="home.updatePlayerName(($event.target as HTMLInputElement).value)"
            @keydown.enter.prevent="home.startFromHome"
          />
        </div>
        <div v-else-if="showMaps" class="turn-pill"><span class="turn-dot" />地图配置 · {{ configuredMaps.length }} 张可用</div>
        <div v-else-if="showWorkshop" class="turn-pill"><span class="turn-dot" />创意工坊 · {{ workshopStatus === 'connected' ? '已连接' : workshopStatus === 'connecting' ? '连接中' : '离线预览' }}</div>
        <div v-else-if="showRoomEntry" class="turn-pill"><span class="turn-dot" />战斗大厅 · {{ publicBattleRooms.length }} 个公开房间</div>
        <div v-else-if="!isAiPage && relayStatus === '连接中…'" class="turn-pill"><span class="turn-dot" />正在连接 PvP 房间…</div>
        <div v-else-if="showLobby" class="turn-pill"><span class="turn-dot" />准备房间 · 地图 {{ lobbyState.mapPlayerCount }} 个玩家位</div>
        <div v-else-if="showGameLoading" class="turn-pill"><span class="turn-dot" />正在同步对局棋盘…</div>
        <div v-if="!isAiPage && !showHome && !showMaps && !showWorkshop && !showGame" class="network-pill" :class="{ connected: relayStatus === '已连接' }">PvP {{ relayStatus }}<span v-if="relayRoomId"> · 房间 {{ relayRoomId }}</span><span v-if="relayIsHost"> · 房主</span><span v-else-if="isSpectator"> · 观战</span><span v-else-if="relayPlayerId"> · {{ relayPlayerId }}</span></div>
        <button v-if="!isAiPage && !showHome && !showMaps && !showWorkshop && !showGame" class="connection-log-trigger" type="button" @click="connectionLogCopyMessage = ''; connectionLogDialogOpen = true">连接日志</button>
        <button v-if="(isAiPage && !showGame) || showLobby" class="match-history-trigger" type="button" @click="openMatchHistory">历史对局</button>
        <div v-if="showGame" class="game-board-tools" @click.stop>
          <button class="game-zoom-button" type="button" aria-label="棋盘功能" title="棋盘功能" aria-haspopup="menu" :aria-expanded="gameActionsOpen" @click="gameActionsOpen = !gameActionsOpen; gameOptionsOpen = false"><span class="zoom-glyph" aria-hidden="true">＋</span></button>
          <div v-if="gameActionsOpen" class="game-options-menu game-board-menu" role="menu" aria-label="棋盘功能">
            <button type="button" role="menuitem" @click="zoomBoard('in'); gameActionsOpen = false">放大棋盘</button>
            <button type="button" role="menuitem" @click="zoomBoard('out'); gameActionsOpen = false">缩小棋盘</button>
            <button type="button" role="menuitem" @click="zoomBoard('reset'); gameActionsOpen = false">重置视图</button>
          </div>
        </div>
      </div>
    </header>

    <RouterView />
    <MatchHistory :open="matchHistoryOpen" :records="matchHistoryRecords" :status="matchHistoryStatus"
      :write-failed="matchHistoryWriteFailed" :load-record="loadMatchHistoryRecord" @close="closeMatchHistory" @edit="openReplayEditor" />
    <FullscreenControl />
    <footer v-if="!isAiPage">Numeral Lord · 多人战棋测试版</footer>

    <dialog ref="resetDialog" class="leave-dialog surrender-dialog" aria-labelledby="reset-title">
      <h2 id="reset-title">{{ isAiPage ? '返回人机设置？' : '返回准备房间？' }}</h2>
      <p>{{ isAiPage ? '当前对局将结束，无法继续。' : '这会结束当前对局，所有玩家都会回到准备房间。' }}</p>
      <div class="leave-actions">
        <button type="button" class="ghost" autofocus @click="resetDialog?.close()">继续对战</button>
        <button type="button" class="secondary" @click="resetDialog?.close(); resetMatch()">确认返回</button>
      </div>
    </dialog>

    <dialog ref="surrenderDialog" class="leave-dialog surrender-dialog" aria-labelledby="surrender-title">
      <h2 id="surrender-title">确认投降？</h2>
      <p>你的所有单位将退出战场，投降后无法撤销。如果队友仍在场，他们可以继续对战。</p>
      <div class="leave-actions">
        <button type="button" class="ghost" autofocus @click="surrenderDialog?.close()">继续对战</button>
        <button type="button" class="secondary" :disabled="!surrenderPlayer" @click="surrenderDialog?.close(); confirmSurrender()">确认投降</button>
      </div>
    </dialog>

    <div v-if="leaveDialogOpen" class="notation-backdrop" @click.self="leaveDialogOpen = false">
      <section class="leave-dialog" role="dialog" aria-modal="true" aria-labelledby="leave-title">
        <p class="entry-kicker">LEAVE ROOM</p>
        <h2 id="leave-title">{{ leaveDestination === "/rooms" ? "返回战斗大厅？" : "返回主页？" }}</h2>
        <p v-if="lobbyState.phase === 'playing'">房间仍在运行时，可以用相同名字和房间号回来继续。同账号的其他在线设备可接手操作。</p>
        <p v-else>同账号的其他设备可以继续留在房间。全部离开一段时间后，准备房间的席位会释放。</p>
        <div class="leave-actions"><button class="ghost" @click="leaveDialogOpen = false">留在房间</button><button class="secondary" @click="leaveRoom">离开房间</button></div>
      </section>
    </div>

    <div v-if="notationDialogOpen" class="notation-backdrop" @click.self="notationDialogOpen = false">
      <section class="notation-dialog" role="dialog" aria-modal="true" aria-labelledby="notation-title">
        <div class="panel-heading"><span id="notation-title">本地棋谱</span><small>[行, 列, 点击次数]</small></div>
        <p>{{ isAiPage ? '记录双方动作。' : '仅真实点击记谱。' }}连续加点会合并第三项的次数。</p>
        <pre>{{ notationText }}</pre>
        <p v-if="latestContinuation" class="notation-detail">最近一次动作的自动续选坐标：{{ JSON.stringify(latestContinuation) }}</p>
        <p class="notation-detail">`[-1,-1,-1]` 为结束行动，`[-1,-1,-2]` 为结束加点。</p>
        <p v-if="notationCopyMessage" class="copy-status">{{ notationCopyMessage }}</p>
        <div class="notation-actions">
          <button class="primary" @click="copyNotation">复制当前棋谱</button>
          <button class="ghost" @click="notationDialogOpen = false">关闭</button>
        </div>
      </section>
    </div>

    <div v-if="connectionLogDialogOpen" class="notation-backdrop" @click.self="connectionLogDialogOpen = false">
      <section class="connection-log-dialog" role="dialog" aria-modal="true" aria-labelledby="connection-log-title">
        <div class="panel-heading"><span id="connection-log-title">连接日志</span><small>当前标签页 · 最近 120 条</small></div>
        <p>记录连接、断线码、房主切换和棋盘同步；刷新本标签页后仍会保留。遇到掉线时复制发给我。</p>
        <textarea readonly :value="connectionLogText" aria-label="连接诊断日志" @focus="($event.target as HTMLTextAreaElement).select()" />
        <p v-if="connectionLogCopyMessage" class="copy-status" role="status">{{ connectionLogCopyMessage }}</p>
        <div class="connection-log-actions"><button class="primary" type="button" @click="copyConnectionLog">复制日志</button><button class="ghost" type="button" @click="connectionLogDialogOpen = false">关闭</button></div>
      </section>
    </div>
  </main>
</template>
