# 昏晓点数深搜

标准 9×9 局面使用 Rust/Wasm。Worker 先检查正式规则、直接获胜和根策略排序，然后一次传入局面和允许的首步。Rust 生成整回合组合，搜索双方行动与增援，返回已完成深度的主线。正式规则逐步验证首回合，状态偏离时原队列失效。加载失败、超出支持范围或计划验证失败时保留 JS 搜索。蒙特卡洛选项独立。

行动图用完整棋盘判等，只有两个独立供电源向不同空平原扩张时才直接复用已经走过的相反顺序。换手后清空疲劳和反击。跨决策只保留最近一次选中计划对应的回复候选，匹配地图、行动方、轮次、余额和兵力后使用。不同深度的分值不共享。

每次默认最多 120000 个逻辑节点，时间为软截止。深度单位是单方完成一轮行动及增援，6 表示双方各 3 次。固定宽度的候选生成会舍弃一些分支，搜索结果只代表候选集。超时或节点不足时可能达不到 6，连深度 2 都未完成时选首个完整候选。

## 构建与对照

使用 Rust stable 和 wasm32-unknown-unknown 标准库，不依赖 Cargo 包。修改 lib.rs 后在仓库根目录执行下列命令，连同 point.wasm 一起提交。Vite 将二进制内联到 Worker，服务器无需 Rust。

```powershell
rustup target add wasm32-unknown-unknown
./apps/web/src/rooms/ai-challenge/rust/build.ps1
node apps/server/node_modules/tsx/dist/cli.mjs --tsconfig experiments/hunxiao-ai/tsconfig.json experiments/hunxiao-ai/machine-bench.mjs - --rust
```

将最后一行的单独减号换成棋谱文件路径可复盘。基准独立搜索最多八个局面，比对深度、点差、主线每一步和胜方，报告预热后三次耗时。它不包含策略权重加载、正式命令验证与 UI。
