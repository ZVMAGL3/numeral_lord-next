import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";

const requireServer = createRequire(new URL("../../apps/server/package.json", import.meta.url));
const { tsImport } = await import(pathToFileURL(requireServer.resolve("tsx/esm/api")).href);
const { runLeagueGame } = await tsImport("./league-arena.ts", {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL("./tsconfig.json", import.meta.url))
});
parentPort.postMessage(runLeagueGame(workerData));
