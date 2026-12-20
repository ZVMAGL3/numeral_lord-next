# 昏晓整回合搜索与自对弈

挑战模式先检查能否直接取胜，再以完整行动序列和加点分配为候选，按 PUCT 选择分支。候选由束搜索和多种增援偏好生成，未穷举。策略先验结合原有根动作网络与新增的整回合网络。叶子评分结合原有评价、新模型价值和兵力估计。

候选组合按单步命令合并公共前缀，PUCT 在每个分叉选择并回传访问次数和价值，换手才改变评分视角。正式引擎按公共前缀验证候选。每走一步，工作线程按实际盘面提升对应子节点，保留该分支内的后续选择。未命中或地形目录改变时丢弃旧树。下次轮到同一方时，在回合、棋盘、规则、兵力、资金与行动标记一致时合并命中的子树，复用访问次数、累计价值和后续分支。落在预测范围外时重新搜索。非标准规则保留通用搜索。

## 离线训练

在仓库根目录用 Node 24 运行。训练进程只写入 node_modules/.cache/turn-league，不会自动更新生产模型。

```powershell
node apps/server/node_modules/tsx/dist/cli.mjs --tsconfig experiments/hunxiao-ai/tsconfig.json experiments/hunxiao-ai/turn-league.mjs --workers=6 --games=64 --iterations=2 --pairs=6 --nodes=1200
```

默认读取 tree/turn-net.json 作为起点。每代导出 candidate-N.json，交换先后手对战后保留通过筛选的 champion.json。晋级需胜局达到配对数并多于负局。仅选定的方案使用终局结果训练价值，达到上限的局不当成和棋训练，已发现的一回合必败分支另作负样本。每代可以从上代晋级的模型继续训练。

使用 --iterations=0 --baseline=旧版本工作区绝对路径 --nodes=12000 --oldNodes=2400 仅比较搜索。旧工作区需安装依赖且包含 tree/choose.js。新算法每回合规划，旧版逐步选择。对战不包含浏览器加载的策略提示和外层快速杀棋，不等价于线上胜率。默认 36 轮或 1500 步截断，采用相同开局前缀换边。
