# 阶段价值审计（2026-12-11）

> 性质：**只读分析 + 定向去重**。不合并阶段、不减少阶段数量。
> 唯一问题：**这个阶段有没有产出被下游消费的东西**；**两个阶段是不是在做同一件事**。
> 机器副本：[stage_contract.json](../../skills/vibe-coder-loop/stage_contract.json)；
> 校验器：`python3 -m runtime.core stage-audit`（exit 3 = 契约问题）。

## 1. 方法

对 S0–S14 逐阶段收集三项事实：

1. **产物**：该阶段输出中，被下游**实际引用**的东西（不是"写了什么"，而是"谁在用"）。
2. **消费者**：在 `engine/transition.md` 的防跳过清单、S6/S7/S8 出口、S10 判定中**点名引用**该产物的阶段。
3. **重复**：同一产物是否由多个阶段生产（或同一动作在多个出口被要求执行）。

判定口径：

| 判定 | 含义 | 处置 |
|---|---|---|
| 有价值 | 产物有 ≥1 个下游消费者 | 保留，出口只保留该产物的检查 |
| 条件价值 | 有明确触发条件，未触发时不激活 | 保留，补 `skip_when` |
| 重复劳动 | 同一产物/动作在 ≥2 处生产或要求 | **声明唯一归属**，其余改为读取 |
| 无消费者 | 产物无人引用 | **删除该出口项**（不是删除阶段） |

## 2. 价值矩阵

| 阶段 | 产物 | 消费者 | 判定 | 备注 |
|---|---|---|---|---|
| S0 Idle | — | — | — | 无产物，合法 |
| S1 Intent | goal_triple / task_class / conflict_precheck | S2 S4 S5 S7 S13 | 有价值 | 所有引用的锚点 |
| S2 Preflight | environment_facts / verify_profile / impact_map / rule_recall_evidence / feedback_injection | S5 S6 S7 S8 S9 S10 | 有价值 | 但含 2 项无消费者检查（见 §3 D5） |
| S3 Decision | conflict_card / chosen_path | S4 | 条件价值 | 无冲突不激活 |
| S4 Router | complexity_level / loop_depth / mode | 其余全部 | 有价值 | 唯一门控输入 |
| S5 Clarify | requirement_restatement / constraints / spec_card | S6 S7 S9 S10 S13 | 有价值 | 新增 spec_card |
| S6 Design | module_map / data_flow / state_matrix / interface_contract | S7 S8 S10 | 有价值 | `interface_contract` 原缺失，本轮补 |
| S7 Plan | step_plan / plan_contract / orchestration_decision | S8 S10 S13 | 有价值 | |
| S8 Code | code_diff / code_decisions（漂移时重声明 plan_contract、缺口时补 rule_recall） | S9 S10 S13 | 有价值 | 重复产物按 D1/D2 归属 S2/S7 |
| S9 Test | verification_evidence / test_report / metrics_event | S10 S13 | 有价值 | 证据改为机器产生 |
| S10 Review | review_verdict / issue_list / metrics_event | S8 S11 S13 | 有价值 | |
| S11 Reflection | reflection_card | S12 | 条件价值 | 门控未命中跳过 |
| S12 Memory Evolution | memory_writeback / metrics_event | S13 | 有价值 | **唯一写记忆出口** |
| S13 Complete | final_summary / pending_decisions / checkpoint_close / skill_metrics_dashboard | USER / NEXT_LOOP | 有价值 | |
| S14 Safe Mode | risk_report | USER | 条件价值 | 异常才进入 |

结论：**15 个阶段没有一个是"零产物"**，因此不需要合并或删除阶段。问题不在阶段数量，而在**同一产物被重复生产**、以及**无消费者的出口项**。

## 3. 重复劳动清单与处置

| ID | 重复项 | 现状（谁在生产） | 处置（唯一归属） |
|---|---|---|---|
| D1 | 规则/经验召回 | S2（Task→Memory Router）与 S8（Lesson 检索）各做一次 | **归属 S2**；S8 只做"缺口补读"，不再重复全量召回 |
| D2 | 计划契约 | S7 声明；S8 漂移时又可重新声明 | **归属 S7**；S8 只判定漂移，范围变更回 S7 重声明 |
| D3 | Metrics 事件 | S9、S10 各记一次；S12 再提交；S13 又更新仪表盘 | **归属 S12 提交**；S9/S10 只记增量事件；S13 只写仪表盘 |
| D4 | TASK 区可见性 | S8 要求输出 13 字段；Runtime 又有 `snapshot-task-zone` | **归属 Runtime**；S8 只输出 3 行状态回显，需要时读快照 |
| D5 | 版本号一致性检查 | S2 出口要求标注，但无任何下游消费者 | **删除该项**（版本漂移由 `check-protocol` + smoke-check 机械校验） |
| D6 | 上下文感知路由 | S2 一项，规则召回又一项，语义重叠 | **并入规则召回**（同一次检索同时给路由依据） |

处置已落地到：`engine/transition.md`（S2/S8/S9/S10 出口）、`engine/state-machine.md`（TASK 区不变量 3）。

## 4. 本轮删除的"无消费者"出口项

| 位置 | 删除项 | 理由 |
|---|---|---|
| S2 出口 | 「版本号一致性检查已标注」 | 无消费者；`runtime.core check-protocol` + smoke-check 已机械校验，重复要求只增加输出 |
| S2 出口 | 「上下文感知路由已执行」独立项 | 与「Task→Memory Router 已执行」同一动作，合并为一项 |
| S8 出口 | 「TASK 区 13 字段全量输出」 | 与 Runtime 快照重复；改为 3 行状态回显（D4） |

## 5. 明确不做的事（与用户约束一致）

- **不合并阶段**：S5/S6/S7 的产物各有独立消费者，合并会丢失"设计不写码"的角色隔离。
- **不引入 DAG / Worktree / 并行**：单任务闭环尚未具备可靠验证（见实施报告），并行只会放大不可靠。
- **不删除 S11/S12**：S11 的 Reflection Card 是 S12 的输入；S12 是唯一写记忆出口，删除会让回写义务散落到各阶段。

## 6. 验证方式

```bash
python3 -m runtime.core stage-audit            # 契约：产物消费者 / 重复归属 / 可达性
python3 -m unittest tests.core.test_stage_contract -v
bash scripts/tests/test-runtime-core.sh        # 含 check-protocol 与全量单测
```

审计只做机械判定：产物有没有消费者、重复产物是否声明归属、阶段是否从 S0 可达。
它**不评价**阶段内容的写作质量，也不阻止新增阶段——新增阶段必须同时声明产物与消费者，否则审计变红。
