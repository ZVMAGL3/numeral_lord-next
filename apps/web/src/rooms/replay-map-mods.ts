import { parseMapCode } from "@numeral-lord/core-content";
import { loadedTerrainMods, registerServerTerrainModDefinition } from "../content/installed-content";
import { WorkshopClient } from "../workshop/workshop-client";
import { latestTerrainModVersions } from "../workshop/workshop-terrain-catalog";
import { resolveRelayEndpoint } from "./relay-endpoint";

export async function loadReplayMapMods(mapCode: string, playerName: string): Promise<void> {
  const map = parseMapCode(mapCode, { allowUnknownTerrainMods: true });
  const missing = map.requiredTerrainModIds.filter((id) => !loadedTerrainMods.some((mod) => mod.id === id));
  if (missing.length === 0) return;

  const pending = new Map<string, string>();
  let client: WorkshopClient | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (message: string) => reject(new Error(`无法加载棋谱的地块 Mod。${message}`));
      const workshop = new WorkshopClient(resolveRelayEndpoint(), {
        account: () => {},
        subscriptions: () => {},
        catalog: ({ terrainMods }) => {
          if (pending.size) return;
          const current = new Map(latestTerrainModVersions(terrainMods).map((entry) => [entry.modId, entry.id]));
          const unavailable = missing.filter((id) => !current.has(id));
          if (unavailable.length) {
            fail(`创意工坊没有「${unavailable.join("、")}」的定义。`);
            return;
          }
          for (const id of missing) pending.set(current.get(id)!, id);
          for (const id of pending.keys()) workshop.requestDetail("terrain-mod", id);
        },
        detail: (detail) => {
          if (detail.kind !== "terrain-mod") return;
          const { id, definition, name } = detail.entry;
          const modId = pending.get(id);
          if (!modId) return;
          if (definition?.id !== modId) {
            fail(`创意工坊没有返回「${modId}」的有效定义。`);
            return;
          }
          try { registerServerTerrainModDefinition(definition, name); }
          catch (error) {
            fail(error instanceof Error ? error.message : `「${modId}」的定义无效。`);
            return;
          }
          pending.delete(id);
          if (pending.size === 0) resolve();
        },
        preview: () => {},
        personalMaps: () => {},
        published: () => {},
        error: fail
      }, { syncAccount: false });
      client = workshop;
      timeout = setTimeout(() => fail("等待创意工坊响应超时。"), 10_000);
      void workshop.connect({ name: playerName.trim().slice(0, 24) || "棋谱访客" }).then((connected) => {
        if (!connected) fail("创意工坊暂时无法连接。");
      }, reject);
    });
  } finally {
    clearTimeout(timeout);
    void client?.leave();
  }
}
