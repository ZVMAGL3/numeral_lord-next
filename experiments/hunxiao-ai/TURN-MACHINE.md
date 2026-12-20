# 点数深搜的回合状态机

搜索策略选择行动与增援分支。turn-machine.js 管理行动快照、增援批次、阶段边界、换手和计数，共用 game-core 的交战、供电与购买实现。状态机仅用于标准双人搜索，正式命令仍要经过对局引擎。每次展开可从行动或增援开始，攻击消灭最后据点可直接结束，否则只提交花完当前预算的方案。父局面和已提交的后继持久保存，临时槽位在下一次展开时复用。

在仓库根目录用 Node 24 运行。默认用固定种子的合法命令生成八个局面。将横线替换为本地双人棋谱路径可重放前八个 AI 回合起点。脚本不上传棋谱。

```powershell
node apps/server/node_modules/tsx/dist/cli.mjs --tsconfig experiments/hunxiao-ai/tsconfig.json experiments/hunxiao-ai/machine-bench.mjs -
```

固定每次 120000 逻辑节点，禁用时间截断、策略提示和跨回合记忆。预热一次，记录三次总耗时，按中位数计算吞吐。signature 包含深度、分数与完整主线。先比签名再比速度，签名改变时要核查搜索语义。depth 按换手次数计，命中胜负时可能提前结束。

- nodes 等于实际行动转换 actionsApplied、交换复用 commutations、实际增援点 purchasePoints 和战术探测边 tacticalEdges 之和。实际增援批次数另计。edgeHits 为直接复用的行动边，未再次扣预算。
- transpositions 是执行后才识别的等价状态。positions 是整回合后继去重数。cutoffs 是 Alpha-Beta 截断次数。各项不能相加当成节省的总时间。
- peakPoolBytes 只统计同时保留的临时棋盘原始数组大小，不包含 JS 对象、永久树或引擎开销。

## 可选 WebAssembly 微基准

```powershell
npm install --prefix node_modules/.cache/wasm-probe --ignore-scripts --no-audit --no-fund wabt@1.0.37
node apps/server/node_modules/tsx/dist/cli.mjs --tsconfig experiments/hunxiao-ai/tsconfig.json experiments/hunxiao-ai/machine-bench.mjs - --wasm
```

限八帧 81 格棋盘，按每组 40 万次比较复制、散列和兵力与收入差的计算。分别测 JS、数据常驻 Wasm、每次先传入数据，再核对校验值。此测试不含交战、断电传播、组合生成、线程调度或编译成本，不能外推整个引擎换语言的收益。
