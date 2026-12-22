import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MatchHistoryCommand, MatchStartPayload } from "@numeral-lord/game-core/node";

export const ROOM_RETENTION_MS = 5 * 60_000;

interface SavedMatch {
  version: 1;
  roomId: string;
  expiresAt: number;
  start: MatchStartPayload;
  snapshot?: { payload: Record<string, unknown>; sequence: number } | undefined;
  history: MatchHistoryCommand[];
  revision: number;
  replaceFrom?: number | undefined;
}

// Only a local startup call can pass this instance through matchmaking.
export class RestoredMatch {
  constructor(readonly data: SavedMatch) {}
}

export async function restoreMatches(restore: (match: RestoredMatch) => Promise<unknown>): Promise<void> {
  const directory = process.env.PVP_RECOVERY_DIRECTORY;
  if (!directory) return;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const name of await readdir(directory)) {
    if (!/^[\w-]+\.json$/.test(name)) continue;
    const path = join(directory, name);
    try {
      const data: SavedMatch = JSON.parse(await readFile(path, "utf8"));
      if (data.version !== 1 || name !== data.roomId + ".json" || !Number.isFinite(data.expiresAt)
        || !Array.isArray(data.start?.assignments) || !Array.isArray(data.history)) throw new Error("Invalid room checkpoint");
      if (data.expiresAt <= Date.now()) {
        await rm(path, { force: true });
        continue;
      }
      await restore(new RestoredMatch(data));
      console.info("Restored PvP match", data.roomId, data.snapshot?.sequence ?? 0);
    } catch (error) {
      console.error("Cannot restore PvP match", name, error);
    }
  }
}

/** Serialize replacements and deletion so a slow write cannot resurrect a finished match. */
export class RoomCheckpoint {
  private pending = Promise.resolve();
  private timer?: NodeJS.Timeout | undefined;
  private readonly path: string;

  constructor(directory: string, roomId: string, private readonly capture: () => SavedMatch) {
    this.path = join(directory, roomId + ".json");
  }

  schedule(delay = 500): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.save();
    }, delay).unref();
  }

  save(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const data = JSON.stringify(this.capture());
    this.pending = this.pending.then(async () => {
      await writeFile(this.path + ".tmp", data, { mode: 0o600 });
      await rename(this.path + ".tmp", this.path);
    }).catch(error => console.error("Cannot save PvP match", error));
    return this.pending;
  }

  remove(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = this.pending.then(() => rm(this.path, { force: true }))
      .catch(error => console.error("Cannot delete PvP checkpoint", error));
    return this.pending;
  }
}
