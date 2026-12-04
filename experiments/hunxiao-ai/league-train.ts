import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, unlinkSync, writeFileSync
} from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  LEAGUE_MAPS, leagueOpeningSeed, pairedLeagueJobs, runLeagueSeries,
  type LeagueJob, type LeagueMap, type LeaguePolicy, type LeagueReplay
} from "./league-arena.js";
import { compareChallenger, rateLeague, type LeagueGame } from "./league-rating.js";

// All policies use the same search implementation. This frozen default profile
// anchors the score of subsequent parameter-only candidates within this run.
const anchor: LeaguePolicy = { id: "310f365-default" };
const control: LeaguePolicy = { id: "single-action-greedy", kind: "greedy" };
const weightNames = ["economy", "material", "mobility", "attack", "supplyRisk", "approachRisk", "objectives", "reserve"] as const;
const formatVersion = 1;

interface TrainingSettings {
  readonly version: number;
  readonly fingerprint: string;
  readonly nodes: number;
  readonly maxActions: number;
  readonly candidates: number;
  readonly trainingPairs: number;
  readonly promotionPairs: number;
  readonly trainMaps: readonly LeagueMap[];
  readonly promotionMaps: readonly LeagueMap[];
}

interface Checkpoint {
  readonly version: number;
  readonly generation: number;
  readonly champion: LeaguePolicy;
  readonly promotions: number;
}

interface GenerationReport {
  readonly version: number;
  readonly generation: number;
  readonly champion: LeaguePolicy;
  readonly candidates: readonly LeaguePolicy[];
  readonly screening: readonly { readonly candidate: string; readonly result: Comparison }[];
  readonly promotion: Comparison | null;
  readonly promoted: string | null;
  readonly ratedGames: readonly LeagueGame[];
}

type Comparison = ReturnType<typeof compareChallenger>;

function positiveInt(text: string, name: string): number {
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function parseMaps(text: string): LeagueMap[] {
  const maps = text.split(",").map((map) => map.trim());
  if (!maps.length || maps.some((map) => !(LEAGUE_MAPS as readonly string[]).includes(map))
    || new Set(maps).size !== maps.length) {
    throw new Error(`Map lists must contain distinct names from ${LEAGUE_MAPS.join(", ")}`);
  }
  return maps as LeagueMap[];
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJson(path: string, value: unknown, compact = false): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, compact ? undefined : 2)}\n`, { flag: "wx" });
  renameSync(temporary, path);
}

function formattedGeneration(generation: number): string {
  return `generation-${String(generation).padStart(6, "0")}`;
}

function gameKey(game: LeagueGame): string {
  return `${game.map}-${game.opening}-${game.first}-${game.second}`;
}

function matchJob(job: LeagueJob): string {
  return `${job.map}-${job.opening}-${job.first.id}-${job.second.id}`;
}

function summarizeGame(game: LeagueReplay): LeagueGame {
  const { map, opening, first, second, outcome, actions, round } = game;
  return { map, opening, first, second, outcome, actions, round };
}

function sourceFingerprint(): string {
  const hash = createHash("sha256");
  const directories = ["../../packages/core-content/src/", "../../packages/game-core/src/", "../../packages/game-sdk/src/"];
  const add = (url: URL) => {
    hash.update(readFileSync(url)).update("\0");
  };
  for (const subdirectory of directories) {
    const directory = new URL(subdirectory, import.meta.url);
    const files = readdirSync(directory, { recursive: true, encoding: "utf8" }).sort();
    for (const file of files) {
      if (file.endsWith(".ts") && !file.endsWith(".test.ts")) add(new URL(file.replaceAll("\\", "/"), directory));
    }
  }
  for (const filename of ["league-train.ts", "league-arena.ts", "league-rating.ts", "league-worker.mjs",
    "../../apps/web/src/rooms/ai-challenge-map.json"]) {
    add(new URL(filename, import.meta.url));
  }
  return hash.digest("hex");
}

function getCandidates(champion: LeaguePolicy, generation: number, count: number): LeaguePolicy[] {
  let state = (Math.imul(generation, 0x9e3779b9) ^ 0x7fa41c85) >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  return Array.from({ length: count }, (_, index) => {
    const weights = { ...champion.weights };
    const primary = weightNames[Math.floor(random() * weightNames.length)]!;
    const secondary = weightNames[(weightNames.indexOf(primary) + 1 + Math.floor(random() * (weightNames.length - 1))) % weightNames.length]!;
    const jump = (generation % 4 === 0 ? 0.42 : 0.23) * (0.8 + 0.4 * random());
    const direction = random() < 0.5 ? -1 : 1;
    weights[primary] = mutate(weights[primary] ?? 1, jump * direction);
    if (index % 2 === 1 || generation % 3 === 0) {
      weights[secondary] = mutate(weights[secondary] ?? 1, -0.65 * jump * direction);
    }
    return { id: `g${generation}-candidate-${index + 1}`, weights };
  });
}

function mutate(weight: number, delta: number): number {
  return Math.round(Math.max(0.35, Math.min(2.8, weight * Math.exp(delta))) * 1000) / 1000;
}

function readReports(root: string): GenerationReport[] {
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && /^generation-\d+$/.test(entry.name))
    .map(({ name }) => join(root, name, "report.json"))
    .filter((path) => existsSync(path))
    .map((path) => readJson<GenerationReport>(path))
    .sort((left, right) => left.generation - right.generation);
}

function releaseLock(lockPath: string, owner: string): void {
  if (existsSync(lockPath) && readFileSync(lockPath, "utf8") === owner) unlinkSync(lockPath);
}

function acquireLock(lockPath: string): () => void {
  const owner = JSON.stringify({ pid: process.pid, token: randomUUID() });
  function writeLock() {
    const file = openSync(lockPath, "wx");
    try { writeFileSync(file, owner); } finally { closeSync(file); }
  }
  try {
    writeLock();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const previous = readFileSync(lockPath, "utf8");
    const { pid } = JSON.parse(previous) as { pid: number };
    try {
      process.kill(pid, 0);
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code !== "ESRCH") throw probe;
      releaseLock(lockPath, previous);
      writeLock();
      return () => releaseLock(lockPath, owner);
    }
    throw new Error(`Training already runs as PID ${pid} in the selected directory`);
  }
  return () => releaseLock(lockPath, owner);
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    help: { type: "boolean", default: false },
    "run-root": { type: "string", default: fileURLToPath(new URL("runs/competitive-league", import.meta.url)) },
    generations: { type: "string" },
    continuous: { type: "boolean", default: false },
    "rate-only": { type: "boolean", default: false },
    "baseline-only": { type: "boolean", default: false },
    stop: { type: "boolean", default: false },
    nodes: { type: "string", default: "96" },
    workers: { type: "string", default: String(Math.max(1, Math.min(4, availableParallelism() - 2))) },
    "max-actions": { type: "string", default: "600" },
    candidates: { type: "string", default: "3" },
    "training-pairs": { type: "string", default: "1" },
    "promotion-pairs": { type: "string", default: "5" },
    "train-maps": { type: "string", default: "crossroads,strait,plateau" },
    "promotion-maps": { type: "string", default: "hunxiao,plateau,crossing" }
  } });
  if (values.help) {
    console.log("pnpm ai:league [--run-root PATH] [--baseline-only | --generations N | --continuous]");
    console.log("  --nodes N --max-actions N --workers N --candidates N");
    console.log("  --training-pairs N --promotion-pairs N --train-maps LIST --promotion-maps LIST");
    console.log("  --rate-only prints saved ratings. --stop requests a checkpointed stop.");
    return;
  }
  const root = resolve(values["run-root"]);
  const settingsPath = join(root, "settings.json");
  const lockPath = join(root, "training.lock");
  const stopPath = join(root, "stop.requested");
  const checkpointPath = join(root, "checkpoint.json");
  if (values["rate-only"]) {
    const games = readReports(root).flatMap(({ ratedGames }) => ratedGames);
    console.log(JSON.stringify({ games: games.length, ...rateLeague(games, anchor.id) }, null, 2));
    return;
  }
  if (values.stop) {
    if (!existsSync(lockPath)) throw new Error("No active trainer in the selected directory");
    writeJson(stopPath, { requestedAt: new Date().toISOString() });
    console.log(JSON.stringify({ event: "stop-requested", root }));
    return;
  }
  if (values.continuous && values.generations !== undefined) {
    throw new Error("Choose --continuous or --generations");
  }
  const generationLimit = values.continuous ? Infinity : positiveInt(values.generations ?? "1", "generations");
  const workers = positiveInt(values.workers, "workers");
  const settings: TrainingSettings = {
    version: formatVersion,
    fingerprint: sourceFingerprint(),
    nodes: positiveInt(values.nodes, "nodes"),
    maxActions: positiveInt(values["max-actions"], "max-actions"),
    candidates: positiveInt(values.candidates, "candidates"),
    trainingPairs: positiveInt(values["training-pairs"], "training-pairs"),
    promotionPairs: positiveInt(values["promotion-pairs"], "promotion-pairs"),
    trainMaps: parseMaps(values["train-maps"]),
    promotionMaps: parseMaps(values["promotion-maps"])
  };
  mkdirSync(root, { recursive: true });
  const unlock = acquireLock(lockPath);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const statusPath = join(root, "status.json");
  let checkpoint: Checkpoint = { version: formatVersion, generation: 0, champion: anchor, promotions: 0 };
  function status(phase: string, details: Record<string, unknown> = {}) {
    writeJson(statusPath, {
      version: formatVersion, pid: process.pid, phase, updatedAt: new Date().toISOString(),
      generation: checkpoint.generation, champion: checkpoint.champion, promotions: checkpoint.promotions, ...details
    });
  }
  function stopOnRequest() {
    if (!existsSync(stopPath)) return;
    renameSync(stopPath, join(root, `stop-${randomUUID()}.json`));
    stop();
  }
  const timer = setInterval(stopOnRequest, 1000);
  timer.unref();
  let reports: GenerationReport[] = [];
  const verifySource = () => {
    if (sourceFingerprint() !== settings.fingerprint) throw new Error("Source changed during training. Start a new run directory.");
  };

  async function series(directory: string, phase: string, jobs: readonly LeagueJob[]): Promise<LeagueGame[]> {
    verifySource();
    stopOnRequest();
    controller.signal.throwIfAborted();
    mkdirSync(directory, { recursive: true });
    const games = new Map<string, LeagueGame>();
    const remaining = jobs.filter((job) => {
      const key = matchJob(job);
      const path = join(directory, `${key}.json`);
      if (!existsSync(path)) return true;
      const saved = readJson<LeagueReplay>(path);
      if (gameKey(saved) !== key) throw new Error(`Unexpected replay in ${path}`);
      games.set(key, summarizeGame(saved));
      return false;
    });
    status(phase, { series: directory, games: games.size, totalGames: jobs.length });
    if (remaining.length) {
      await runLeagueSeries(remaining, {
        workers,
        signal: controller.signal,
        onGame(game) {
          const key = gameKey(game);
          writeJson(join(directory, `${key}.json`), game, true);
          games.set(key, summarizeGame(game));
          status(phase, { series: directory, games: games.size, totalGames: jobs.length, lastGame: summarizeGame(game) });
          console.log(JSON.stringify({ event: "game", phase, ...summarizeGame(game) }));
        }
      });
    }
    verifySource();
    controller.signal.throwIfAborted();
    return jobs.map((job) => {
      const game = games.get(matchJob(job));
      if (!game) throw new Error(`Arena did not return ${matchJob(job)}`);
      return game;
    });
  }

  function paired(
    challenger: LeaguePolicy, opponent: LeaguePolicy,
    maps: readonly LeagueMap[], stage: "training" | "promotion", generation: number, pairs: number
  ): LeagueJob[] {
    const openings = Array.from({ length: pairs }, (_, pair) => leagueOpeningSeed(stage, generation, pair));
    return pairedLeagueJobs({ maps, openings, challenger, opponent, nodes: settings.nodes, maxActions: settings.maxActions });
  }

  function publishRatings(): void {
    const games = reports.flatMap(({ ratedGames }) => ratedGames);
    const ratings = rateLeague(games, anchor.id);
    writeJson(join(root, "ratings.json"), { version: formatVersion, totalGames: games.length, ...ratings });
    console.log(JSON.stringify({ event: "ratings", games: games.length, champion: ratings.ratings.find(({ id }) => id === checkpoint.champion.id) }));
  }

  try {
    if (existsSync(settingsPath)) {
      if (JSON.stringify(readJson<TrainingSettings>(settingsPath)) !== JSON.stringify(settings)) {
        throw new Error("Training settings or source changed. Use the original settings or a new run directory.");
      }
    } else writeJson(settingsPath, settings);
    reports = readReports(root);
    if (existsSync(checkpointPath)) {
      checkpoint = readJson<Checkpoint>(checkpointPath);
      if (checkpoint.version !== formatVersion) throw new Error("Unsupported checkpoint version");
    } else writeJson(checkpointPath, checkpoint);
    if (!reports.some(({ generation }) => generation === 0)) {
      const directory = join(root, formattedGeneration(0));
      const ratedGames = await series(join(directory, "baseline"), "baseline-scoring",
        paired(anchor, control, settings.trainMaps, "promotion", 0, 1));
      const report: GenerationReport = {
        version: formatVersion, generation: 0, champion: anchor, candidates: [],
        screening: [], promotion: null, promoted: null, ratedGames
      };
      writeJson(join(directory, "report.json"), report);
      reports.push(report);
    }
    publishRatings();

    for (let finished = 0; !values["baseline-only"] && finished < generationLimit; finished++) {
      stopOnRequest();
      controller.signal.throwIfAborted();
      const generation = checkpoint.generation + 1;
      const directory = join(root, formattedGeneration(generation));
      const candidates = getCandidates(checkpoint.champion, generation, settings.candidates);
      let report = reports.find((entry) => entry.generation === generation);
      if (!report) {
        const screening: { candidate: string; result: Comparison }[] = [];
        for (const candidate of candidates) {
          const games = await series(join(directory, "screening", candidate.id), "screening",
            paired(candidate, checkpoint.champion, settings.trainMaps, "training", generation, settings.trainingPairs));
          screening.push({ candidate: candidate.id, result: compareChallenger(games, candidate.id, checkpoint.champion.id) });
        }
        const strongest = screening.filter(({ result }) => (result.score ?? 0) >= 0.5)
          .sort((left, right) => right.result.score! - left.result.score!
            || right.result.completePairs - left.result.completePairs)[0];
        const finalist = candidates.find(({ id }) => id === strongest?.candidate);
        const ratedGames = finalist ? await series(join(directory, "promotion"), "promotion",
          paired(finalist, checkpoint.champion, settings.promotionMaps, "promotion", generation, settings.promotionPairs)) : [];
        const promotion = finalist ? compareChallenger(ratedGames, finalist.id, checkpoint.champion.id) : null;
        const promoted = promotion?.promote ? finalist : undefined;
        const winner = promoted ?? checkpoint.champion;
        if (generation % 5 === 0 || promoted) {
          ratedGames.push(...await series(join(directory, "calibration"), "calibration",
            paired(winner, control, settings.trainMaps, "promotion", generation, 1)));
          if (winner.id !== anchor.id) {
            ratedGames.push(...await series(join(directory, "anchor"), "anchor-calibration",
              paired(winner, anchor, settings.trainMaps, "promotion", generation, 1)));
          }
        }
        report = {
          version: formatVersion, generation, champion: winner, candidates, screening,
          promotion, promoted: promoted?.id ?? null, ratedGames
        };
        writeJson(join(directory, "report.json"), report);
        reports.push(report);
      }
      checkpoint = {
        version: formatVersion, generation, champion: report.champion,
        promotions: checkpoint.promotions + Number(report.promoted !== null)
      };
      writeJson(join(directory, "checkpoint.json"), checkpoint);
      writeJson(checkpointPath, checkpoint);
      publishRatings();
      console.log(JSON.stringify({
        event: "generation", generation, champion: checkpoint.champion.id,
        promoted: report.promoted, comparison: report.promotion
      }));
    }
    stopOnRequest();
    controller.signal.throwIfAborted();
    status("idle");
  } catch (error) {
    if (!controller.signal.aborted) {
      status("failed", { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    status("stopped");
    console.log(JSON.stringify({ event: "stopped", generation: checkpoint.generation }));
  } finally {
    clearInterval(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    unlock();
  }
}

await main();
