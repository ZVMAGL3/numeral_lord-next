# 昏晓冷启动实验

仅用于离线研究。Node 24、仓库依赖、Python 3.10 和 PyTorch 2.4 CPU 已验证。仓库根目录运行以下 PowerShell 命令。

```powershell
$node = (Get-Command node.exe -All | Where-Object { [int](& $_.Source -p 'process.versions.node.split(".")[0]') -ge 24 } | Select-Object -First 1).Source
$cli = @('apps/server/node_modules/tsx/dist/cli.mjs','--tsconfig','experiments/hunxiao-ai/tsconfig.json')
& $node --test experiments/hunxiao-ai/zero.test.mjs
& $node @cli experiments/hunxiao-ai/zero.mjs --games=4 --iterations=2 --simulations=4 --limit=1100 --seed=123
```

每次新建 runs/zero-时间戳，打印完整目录。将输出目录赋给 $run 后可复核或从其中的本地可信权重继续。

```powershell
& $node @cli experiments/hunxiao-ai/zero-check.mjs $run
& $node @cli experiments/hunxiao-ai/zero.mjs --resume="$run/zero-1.pt" --seed=322 --games=4 --iterations=1 --simulations=4 --limit=1600
```

可用 --python 和 --device 指定解释器和 PyTorch 设备。续训加载模型、优化器及训练随机数状态，用新种子另起一批对局。请勿复用旧实验或网页模型。

- 昏晓默认规则，双人对抗。复用正式引擎、棋盘编码和 HexPolicyValueNet 结构，24 通道、2 个残差块。默认随机初始化，无人类棋谱、旧 AI 教师、人工经济评分或回合超时判胜。
- 在全部合法指令上做 PUCT。根先验混入 25% Dirichlet(1) 噪声，每步首次模拟按混合先验抽样。首次进入对手回合时继续模拟一条回复。按实际行动队伍回传价值，自动换手与主动结束均服从引擎。执行后沿子树继续，策略标签只统计本次新增访问。
- games 是并发对局数，每次推理合批。iterations 是自弈与训练轮数，每轮只用该批正式结束的对局，按指令等权训练一个 epoch。策略交叉熵加胜负均方误差。完整终局平局记 0。达到 limit 条指令仍未结束的对局保留棋谱但不训练，整批截断时明确停止。长局占比和终局样本选择可能影响模型。
- crossed 统计至少执行一条对方指令的模拟次数，分母为实际指令数乘 simulations。未衡量对方应对质量或完整回合覆盖率。检查器通过正式规则回放，核对胜负、行动方、策略长度、分布和所选指令。
- 4 次模拟仅用于检查流程。逐指令树仍可能无法越过长加点阶段。下一步应对比整回合候选和逐指令树在同等推理成本下的完整应对覆盖率、终局率，以及与冻结基线换边比赛的结果。未建立自动晋级或线上发布，不将训练损失下降视为棋力提升。
