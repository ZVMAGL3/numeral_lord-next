import { coreTerrainCatalog, coreTerrainMod, coreMatchConditionCatalog, coreUnitCatalog } from "@numeral-lord/core-content";
import { createRoamerSimulation, OutsideModel, createCommandCursor, type GameState, type TerrainCatalog } from "@numeral-lord/game-core";
import { createTurnQueue, type TurnPlan } from "./turn-queue";
import { findFinish } from "./finish-turn";
import { aiIntentKey, chooseAiIntent as genericSearch } from "./search";
import weightsUrl from "./web-policy.bin?url";
import { BOARD_COLUMNS, BOARD_ROWS, encodePosition } from "./encode-position";
import { createHexPolicy } from "./policy";
import { chooseAiIntent } from "./tree/choose.js";
import { choosePointTurn } from "./tree/point-search.js";
import pointUrl from "./rust/point.wasm?url&inline";
import { createPointEngine } from "./rust/engine";

let engine: ReturnType<typeof createPointEngine> | undefined;
let disabled = false;
const queue = createTurnQueue();
const memory = new Map<string, unknown>();
const legacyMemory = new Map<string, unknown>();
const MAX_NODES = 120_000;
// Keep the JS fallback small. Wasm shares the same wall-clock deadline.
const WASM_NODES = 20_000_000;
let continuation: { code: number; depth: number } | undefined;
let policyPromise: Promise<ReturnType<typeof createHexPolicy>> | undefined;

function loadPolicy() {
  policyPromise ??= fetch(weightsUrl).then((response) => {
    if (!response.ok) throw new Error(`Could not load challenge AI weights (${response.status})`);
    return response.arrayBuffer();
  }).then(createHexPolicy).catch((error: unknown) => {
    policyPromise = undefined;
    throw error;
  });
  return policyPromise;
}

export async function chooseChallengeMove(state: GameState, terrains: TerrainCatalog, points = true, thinkMs = 5000) {
  const queued = queue.take(state, terrains);
  // queue.take matches the full official state including counters and phase.
  // A miss invalidates the prefix even when the visible board looks identical.
  const prior = queued ? continuation : undefined;
  continuation = undefined;
  if (queued && (!points || !prior || thinkMs < 100 || disabled)) return queued;
  const maxTime = Math.min(thinkMs, points ? 15_000 : 750);
  const started = performance.now();
  const branch = createCommandCursor(state, terrains, coreUnitCatalog, coreMatchConditionCatalog);
  const legal = branch.legal();
  if (legal.length <= 1) {
    if (queued && prior && queued.type === "end-action-phase") continuation = { code: -1, depth: prior.depth };
    return legal[0];
  }
  if (maxTime < 100) return queued ?? legal.find(m => m.type === "end-action-phase" || m.type === "end-reinforcement-phase") ?? legal[0];

  const team = state.players[state.turn.currentPlayerId]?.teamId;
  const safe = [];
  const checked = new Map<string, GameState>();
  for (const intent of legal) {
    const result = branch.pushIntent(intent, "ai-challenge-root");
    if (!result.accepted) continue;
    branch.pop();
    checked.set(JSON.stringify(intent), result.state);
    const winners = result.state.result?.winningTeamIds;
    if (team && winners?.includes(team)) return intent;
    if (result.state.turn.phase !== "finished" || !winners?.length) safe.push(intent);
  }
  if (safe.length === 1) return safe[0];
  let tacticalNodes = 0;
  const restrict = safe.length > 0 && safe.length < legal.length;
  const intents = restrict ? safe : legal;
  const allowedRootKeys = restrict ? new Set(intents.map(aiIntentKey)) : undefined;
  const rootHints = new Map<string, number>();
  const options = () => ({
    maxNodes: (points ? MAX_NODES : 12_000) - tacticalNodes,
    maxTimeMs: Math.max(1, maxTime - (performance.now() - started)),
    ...(allowedRootKeys ? { allowedRootKeys } : {}),
    ...(!points ? { rootHints } : {})
  });
  const fallback = () => points ? (queued ?? intents[0]) : genericSearch(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, { ...options(), maxNodes: 2400 });
  if (state.board.columns !== BOARD_COLUMNS || state.board.rows !== BOARD_ROWS) return fallback();
  for (const id of new Set(Object.values(state.cells).map(cell => cell.terrainId))) {
    if (JSON.stringify(terrains[id]?.capabilities) !== JSON.stringify(coreTerrainCatalog[id]?.capabilities)) {
      return fallback();
    }
  }
  let sim: ReturnType<typeof createRoamerSimulation>;
  try {
    sim = createRoamerSimulation(state, { patterns: coreTerrainMod.spatialPatterns ?? [], rules: coreTerrainMod.rules ?? [] });
    if (state.turn.phase === "action") {
      const result = findFinish(sim, Math.min(started + maxTime, performance.now() + 24), 320);
      tacticalNodes = result.nodes;
      if (result.line && team) {
        const codes = result.line.map(key => {
          const [, from, to] = key.split("|");
          return sim.cells.findIndex(c => c === from) * sim.cells.length + sim.cells.findIndex(c => c === to);
        });
        queue.prepare(state, terrains, { moves: codes, buys: [], winner: 1 }, [], checked);
        const first = queue.take(state, terrains);
        if (first) return first;
      }
    }
  } catch (error) {
    if (!(error instanceof OutsideModel)) throw error;
    return fallback();
  }
  if (!points && intents.length > 1) {
    const policy = await loadPolicy().catch(() => undefined);
    const logits = policy?.score(encodePosition(state, intents));
    if (logits) {
      const peak = Math.max(...logits);
      const total = logits.reduce((sum, x) => sum + Math.exp(x - peak), 0);
      for (const [i, intent] of intents.entries())
        rootHints.set(aiIntentKey(intent), Math.exp(logits[i]! - peak) / total);
    }
  }
  try {
    if (points && !disabled) {
      try {
        if (!engine) {
          const bytes = pointUrl.startsWith("data:")
            ? Uint8Array.from(atob(pointUrl.split(",")[1]!), c => c.charCodeAt(0))
            : new Uint8Array(await (await fetch(pointUrl)).arrayBuffer());
          engine = createPointEngine(bytes);
        }
        const result = engine(state, sim, {
          ...options(), legal: intents, shared: true, width: 3, maxDepth: 24, maxNodes: WASM_NODES - tacticalNodes,
          continuation: prior?.code ?? -2
        });
        const plan = result?.pv[0];
        // Keep the proven legal suffix if the additional alternatives couldn't
        // be compared at the previous horizon. Never replace it by a partial line.
        if (queued && prior && (!result || !plan || (result.depth < prior.depth && result.score !== 1))) {
          if (result?.reused) continuation = { code: commandCode(queued), depth: prior.depth };
          return queued;
        }
        function commandCode(intent: typeof intents[number]) {
          const m = sim.legal(sim.root).get(sim.key(state, intent));
          return m?.i === undefined ? -1 : m.i * sim.cells.length + (m.j ?? m.i);
        }
        if (plan && result) {
          queue.prepare(state, terrains, plan, [], checked);
          const first = queue.take(state, terrains);
          if (first) {
            if (!plan.winner) continuation = { code: commandCode(first), depth: result.depth };
            return first;
          }
        }
      } catch (error) {
        disabled = true;
        console.warn("Point search switching to JavaScript", error);
      }
    }
    if (queued) return queued;
    const params = {
      ...options(), memory: points ? memory : legacyMemory, legal: intents,
      onPlan: (plan: TurnPlan, alternatives: TurnPlan[]) => queue.prepare(state, terrains, plan, alternatives, checked)
    };
    const first = points ? choosePointTurn(state, params) :
      chooseAiIntent(state, terrains, coreUnitCatalog, coreMatchConditionCatalog, params);
    return queue.take(state, terrains) ?? first;
  } catch (error) {
    if (!(error instanceof OutsideModel)) throw error;
    return fallback();
  }
}
