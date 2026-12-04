import type { LobbyModSettings, MatchHistoryCommand, MatchPhase, PlayerId, TeamId } from "@numeral-lord/game-core";

export type { MatchHistoryCommand } from "@numeral-lord/game-core";

export interface MatchHistoryRecord {
  readonly version: 1;
  readonly id: string;
  readonly mode: "ai" | "pvp";
  readonly mapName: string;
  readonly mapCode: string;
  readonly playerId: PlayerId | null;
  readonly players?: readonly { readonly id: PlayerId; readonly displayName: string; readonly teamId: TeamId }[];
  readonly activePlayerIds?: readonly PlayerId[];
  readonly startedAt: number;
  readonly round: number;
  readonly initialSequence: number;
  readonly sequence: number;
  readonly phase: MatchPhase;
  readonly winners: readonly TeamId[];
  readonly complete: boolean;
  readonly historyRevision?: number;
  readonly historyReplaceFrom?: number;
  readonly friendlyFire: boolean;
  readonly roomModSettings: LobbyModSettings;
  readonly commands: readonly MatchHistoryCommand[];
}

export type MatchHistorySummary = Omit<MatchHistoryRecord, "mapCode" | "roomModSettings" | "commands"> & {
  readonly commandCount: number;
};

const DATABASE_NAME = "numeral-lord.match-history";
const SUMMARY_STORE = "summaries";
const RECORD_STORE = "records";
const PLAYER_INDEX = "player";

interface ScopedEntry {
  readonly player: string;
  readonly id: string;
}

interface StoredSummary extends ScopedEntry { readonly summary: MatchHistorySummary }
interface StoredRecord extends ScopedEntry { readonly record: MatchHistoryRecord }

let database: Promise<IDBDatabase> | undefined;

function playerKey(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase() || "guest";
}

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      const summaries = request.result.createObjectStore(SUMMARY_STORE, { keyPath: ["player", "id"] });
      summaries.createIndex(PLAYER_INDEX, "player");
      request.result.createObjectStore(RECORD_STORE, { keyPath: ["player", "id"] });
    };
    request.onsuccess = () => {
      const connection = request.result;
      connection.onversionchange = () => {
        connection.close();
        if (database === opening) database = undefined;
      };
      connection.onclose = () => {
        if (database === opening) database = undefined;
      };
      resolve(connection);
    };
    request.onerror = () => reject(request.error);
  });
  database = opening;
  void opening.catch(() => {
    if (database === opening) database = undefined;
  });
  return opening;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function readMatchHistory(playerName: string): Promise<readonly MatchHistorySummary[]> {
  const connection = await openDatabase();
  const summaries = connection.transaction(SUMMARY_STORE).objectStore(SUMMARY_STORE);
  const entries: StoredSummary[] = await requestResult(summaries.index(PLAYER_INDEX).getAll(playerKey(playerName)));
  return entries.map(({ summary }) => summary).sort((left, right) => right.startedAt - left.startedAt);
}

export async function readMatchHistoryRecord(playerName: string, id: string): Promise<MatchHistoryRecord | null> {
  const connection = await openDatabase();
  const records = connection.transaction(RECORD_STORE).objectStore(RECORD_STORE);
  const entry: StoredRecord | undefined = await requestResult(records.get([playerKey(playerName), id]));
  return entry?.record ?? null;
}

export function mergeMatchHistoryRecords(stored: MatchHistoryRecord | undefined, incoming: MatchHistoryRecord): MatchHistoryRecord {
  const storedRevision = stored?.historyRevision ?? 0;
  const incomingRevision = incoming.historyRevision ?? 0;
  const preferStored = stored && (storedRevision > incomingRevision || (storedRevision === incomingRevision
    && (stored.sequence > incoming.sequence
      || (stored.sequence === incoming.sequence && stored.phase === "finished" && incoming.phase !== "finished"))));
  const head = preferStored ? stored : incoming;
  const other = preferStored ? incoming : stored;
  const initialSequence = Math.min(stored?.initialSequence ?? incoming.initialSequence, incoming.initialSequence);
  const earliestReplacement = Math.min(stored?.historyReplaceFrom ?? Infinity, incoming.historyReplaceFrom ?? Infinity);
  const bySequence = new Map<number, MatchHistoryCommand>();
  const inRange = ({ expectedSequence }: MatchHistoryCommand) => Number.isSafeInteger(expectedSequence)
    && expectedSequence >= initialSequence && expectedSequence < head.sequence;
  for (const command of head.commands) {
    if (inRange(command)) bySequence.set(command.expectedSequence, command);
  }
  if (other) {
    let divergence = (head.historyRevision ?? 0) > (other.historyRevision ?? 0)
      ? earliestReplacement === Infinity ? initialSequence : earliestReplacement
      : Infinity;
    for (const command of other.commands) {
      const accepted = bySequence.get(command.expectedSequence);
      if (accepted && accepted.commandId !== command.commandId) divergence = Math.min(divergence, command.expectedSequence);
    }
    // A move on the competing branch may depend on the board before reconciliation.
    for (const command of other.commands) {
      if (!inRange(command) || command.expectedSequence >= divergence) continue;
      const accepted = bySequence.get(command.expectedSequence);
      if (!accepted) bySequence.set(command.expectedSequence, command);
      else if (!accepted.sourceCellId && command.sourceCellId) {
        bySequence.set(command.expectedSequence, { ...accepted, sourceCellId: command.sourceCellId });
      }
    }
  }
  const commands = [...bySequence.values()].sort((left, right) => left.expectedSequence - right.expectedSequence);
  return {
    ...head,
    playerId: head.playerId ?? other?.playerId ?? null,
    ...(!head.players && other?.players ? { players: other.players } : {}),
    ...(earliestReplacement < Infinity ? { historyReplaceFrom: earliestReplacement } : {}),
    initialSequence,
    commands,
    complete: commands.length === head.sequence - initialSequence
  };
}

/** Commit the listing and command payload together, with arbitration inside the write transaction. */
export async function saveMatchHistoryRecord(playerName: string, record: MatchHistoryRecord): Promise<boolean> {
  try {
    const connection = await openDatabase();
    const key = { player: playerKey(playerName), id: record.id };
    const transaction = connection.transaction([SUMMARY_STORE, RECORD_STORE], "readwrite");
    const summaries = transaction.objectStore(SUMMARY_STORE);
    const records = transaction.objectStore(RECORD_STORE);
    const existing = records.get([key.player, key.id]);
    return await new Promise<boolean>((resolve) => {
      transaction.oncomplete = () => resolve(true);
      transaction.onabort = () => resolve(false);
      existing.onsuccess = () => {
        try {
          const current: StoredRecord | undefined = existing.result;
          const merged = mergeMatchHistoryRecords(current?.record, record);
          const { mapCode: _mapCode, roomModSettings: _roomModSettings, commands, ...metadata } = merged;
          const summary: MatchHistorySummary = { ...metadata, commandCount: commands.length };
          summaries.put({ ...key, summary } satisfies StoredSummary);
          records.put({ ...key, record: merged } satisfies StoredRecord);
        } catch {
          transaction.abort();
        }
      };
    });
  } catch {
    return false;
  }
}
