# 昏晓换手局面的胜负预测

研究基线为 bd50cf7。固定线上搜索与权重，只在离线研究换手后的价值估计。输入是历史实验的 verified.json 及其同目录的原始走子文件，未包含用户棋谱。运行需要 Node 24、仓库依赖、Python 3 和 NumPy。原始对局在本地 runs 目录，未随代码分发。

```powershell
node apps/server/node_modules/tsx/dist/cli.mjs --tsconfig experiments/hunxiao-ai/tsconfig.json experiments/hunxiao-ai/outcome-data.mjs experiments/hunxiao-ai/runs/dec13-pressure node_modules/.cache/outcome.json
python experiments/hunxiao-ai/outcome-study.py node_modules/.cache/outcome.json
```

仅选昏晓已分出胜负的对局，按完整指令序列去重，通过正式规则重放。从第二轮开始取每次换手局面，当前行动方最终胜为 1，负为 0。按第二轮开始的带符号兵力数组分组，排序后轮流分入五折。每局总权重相同，避免长局主导拟合和误差。共 477 局、134 组、10504 个局面。用样本外 Brier 分数衡量概率误差，越低越好。

| 输入与方法 | Brier |
| --- | ---: |
| 两个现有网络等权平均 | 0.119464 |
| 原经济分经逻辑回归校准 | 0.123327 |
| 只学习兵力差、收入差 | 0.112924 |
| 九项双方差值 | 0.109844 |
| 双方各九项分别输入 | 0.101849 |
| 学习两个网络的组合 | 0.107690 |
| 双方各九项和两个网络 | 0.101502 |

九项为总兵力、通电数、据点数、可被单击消灭的通电单位数、其中最大的断电规模（含目标）、可行动部队数、断电兵力、相邻可进入的空地数和可直接消灭的目标数。后两项按格去重。特征由人选择，逻辑回归从终局标签学习系数。经济分按双方未持现金的口径比较。线上行动中途的排序与换手后的胜率估计承担不同任务，不能直接互换。

分开输入双方信息在五折均优于只用差值。加入现有网络的额外改善很小，且无法排除旧网络曾见过这些对局。历史对局来自多种旧策略，截断局未计，评估的是这些策略下的胜负。下一步用独立的新版本对局验证，并在同预算换边比赛中检查决策收益。先保留线上模型。

## 第一阶段上线验证

换手后用双方各九个原始计数预测下一行动方的胜率，搜索统一转换到根玩家视角。终局仍按实际胜负处理。策略网络继续给出行动先验。行动阶段内部的经济排序和候选生成保持不变。训练时对完整训练集重新拟合，不使用验证局调参。

验证使用 4426d26 和 bd50cf7 的独立构建，设置 ARENA_SEED 为 809231，ARENA_SAMPLES 指向空目录，运行 release-arena.mjs 16 组换边。只有从第二轮先手开始完整记录的局面进入验证。再排除与训练集同开局的对局。剩余 9 个开局 18 局，原双网络平均 Brier 0.088277，新模型 0.058376。

```powershell
node apps/server/node_modules/tsx/dist/cli.mjs --tsconfig experiments/hunxiao-ai/tsconfig.json experiments/hunxiao-ai/outcome-data.mjs node_modules/.cache/handoff-validation node_modules/.cache/check.json --arena
python experiments/hunxiao-ai/outcome-study.py node_modules/.cache/outcome.json apps/web/src/rooms/ai-challenge/tree/outcome.json node_modules/.cache/check.json
```

与 bd50cf7 在默认种子的 20 个开局同预算换边对战，先手 6 胜 14 负，后手 17 胜 3 负。样本量有限，尤其不能推断先手强度已改善。

## 行动前缀与整回合树

用 outcome-data.mjs 的 --actions 选项重放同一批历史对局。每个行动局面分别选出双方当下能被单击攻破且断电范围最大的通电格，观察攻击方行动结束后原阵营是否仍占有该格。当前行动方的目标观察到对手回合结束，未完成观察的样本不计。统计按局面计数，同一目标可能在多个连续局面出现。此处估计分组频率，不能当作单个格子的精确失守率。

```powershell
node apps/server/node_modules/tsx/dist/cli.mjs --tsconfig experiments/hunxiao-ai/tsconfig.json experiments/hunxiao-ai/outcome-data.mjs experiments/hunxiao-ai/runs/dec13-pressure node_modules/.cache/risk.json --actions
python experiments/hunxiao-ai/outcome-study.py node_modules/.cache/risk.json apps/web/src/rooms/ai-challenge/tree/action-value.json
```

行动前缀按兵力、一次收入以及按上述概率折算的断电损失排序。增援动态规划仍用可投送路线与防守阈值近似生成组合。只在同一方、同一余额、结束行动后合并兵力相同的增援起点。完整回合交给换手模型，再由 PUCT 回传。inspect 返回完整候选路径、访问数和根玩家视角的估计胜率。未访问分支仅有模型预测。深度、时间与节点预算有限，搜索均值不保证收敛或校准。

与 8ee0e49 的开发组 12 个开局换边为 13 胜 11 负，另用 ARENA_SEED=179387 的 16 个开局换边为 19 胜 13 负。两批可能共享初始局面，不宜当作完全独立的试验。
