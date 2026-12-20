# 数字领主对局内核

本地对局、服务端和回放通过 `packages/game-core/src/engine.ts` 的 `applyCommand` 推进同一种 GameState。存档和网络继续使用原来的对象结构。时钟在外部维护，超时通过 finishMatch 收局。

## 一条命令如何改变局面

1. engine 检查命令格式、终局、序号和行动人。turn-rules 按阶段分派移动、攻击、结束行动、增援和结束增援，判断最后一点增援是否触发换手。
2. action-rules 查询合法目标和反击条件。actions 执行移动、战斗与地形效果。combat 计算兵力变化。turn 负责收入、换人和胜负条件。
3. settlement 按顺序处理 Mod 规则、断电、胜负、自动阶段切换与后续行动。事件顺序属于回放兼容性的一部分。
4. transition 的草稿在首次写入时才复制对应的单位、格子或玩家表。修改条目时也要替换对象，不能原地改动旧快照中的条目。只有供电关系不变且不受自定义规则影响时才复用供电结果。

## 模拟和回退

simulation 中的 createCommandCursor 用正式命令试走，成功才保留上一快照，pop 直接恢复引用。仅用于本地分支，不能撤回已提交的联网命令。挑战 AI 用它试走根动作。

标准双人搜索还保留紧凑棋盘。两条路径共享阶段调度、增援和轮次算术、兵力结算与供电连通分量遍历。紧凑路径自行维护类型数组、局部供电、疲劳和淘汰。多人、自定义规则与完整事件以正式路径为准。

## 排查规则差异

需要排查时，在仓库根目录运行下列命令。参数指向装好依赖的旧版本独立工作区。

```powershell
node apps/server/node_modules/tsx/dist/cli.mjs --tsconfig experiments/hunxiao-ai/tsconfig.json experiments/hunxiao-ai/kernel-parity.mjs C:\job\baseline
```

脚本以相同的初始局面对照两个版本的合法动作、供电顺序、命令结果和回退重放。使用种子 479311、100 张标准双人地图，每张最多 24 步。与 d1da318 对照时，2170 条有效命令和 2170 条过期命令结果一致，21 局在步数内结束。这组样本不覆盖所有 Mod 和多人组合。
