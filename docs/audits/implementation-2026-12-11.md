# 架构调优实施报告（2026-12-11）

> 性质：**已实施 + 已验证**（未提交 git；版本号按仓库约定保持 1.24，记录见 CHANGELOG「同版本追加」）。
> 审查结论与取舍依据：[stage-value-2026-12-11.md](stage-value-2026-12-11.md)。

## 0. 一句话结论

把三件「靠模型自觉」的事变成了确定性动作：**需求有可执行的验收方式**（`spec-check`）、**验证由机器跑并留证据**（`verify` + S9→S10 门禁）、**每个阶段必须说清产物给谁用**（`stage-audit`）；同时把记忆检索从「关键词命中」升级为「按任务相关性排序」（`recall`）。阶段数量与安全红线未动。

## 1. 用户四条约束 → 决策

| 约束 | 决策 | 落地 |
|---|---|---|
| ① 不急于 13→6 阶段，先看阶段价值与重复工作 | 不合并阶段；用**产物 → 消费者**矩阵审计，只删「无消费者」的出口项，给重复产物指定唯一归属 | `stage_contract.json`、`docs/audits/stage-value-2026-12-11.md`、`engine/transition.md` |
| ② 验收标准不必都变成失败测试 | Requirement Card 六类验证方式（test/command/inspection/demo/review/metric）同等合法；**只有 test 类要求退出码语义** | `references/spec-card.md`、`runtime/core/spec.py` |
| ③ 不引入 DAG/Worktree/并行 | 只做单任务闭环：spec → 实现 → 机器验证 → 审查；不做任务图、不做 worktree、不默认 subagent 并行 | 本批无并行化改动 |
| ④ 记忆不瘦身，改为找得准 | 保留全部条目与三层体系；新增混合召回排序 + 召回质量基准（recall@3 / MRR） | `backup/recall.py`、`tests/memory/test_recall_quality.py` |

## 2. 交付物

| 文件 | 类型 | 作用 |
|---|---|---|
| `runtime/core/spec.py` | 新增 | Requirement Card 解析/校验：每条标准一种验证方式；证据覆盖（test 须含通过语义、metric 须含数值） |
| `references/spec-card.md` | 新增（canonical） | 卡片格式、六类验证方式、收尾证据、反例（禁止空话目标） |
| `runtime/core/verify.py` | 新增 | 验证画像解析（文件 / 显式 / 记忆）+ 顺序执行 + 证据（退出码、耗时、指纹、摘要、脱敏尾部） |
| `references/verify-profile.md` | 新增（canonical） | 画像格式、执行顺序、副作用与常见坑（lint --fix / watch 挂起） |
| `runtime/core/stages.py` | 新增 | 阶段契约审计：产物无消费者、重复未归属、未知消费者、不可达、分级阶段越界 |
| `stage_contract.json` | 新增 | 15 阶段的产物/消费者/跳过条件/重复归属（机器可读） |
| `backup/recall.py` | 新增 | 混合召回排序（FTS + key/tag 词元 + 类型先验 + 时效 + 使用；stale 降权） |
| `runtime/core/cli.py` | 修改 | 新增 `spec-check` / `verify` / `stage-audit`；`transition --verify` / `--verify-file` |
| `runtime/core/state_machine.py` | 修改 | `_verify` 证据字段 + S9→S10 门禁（同 Loop 才有效；失败不落盘） |
| `memory_tool.py` | 修改 | 新增 `recall` 子命令；`preflight --recall` 附带排序 |
| `engine/transition.md` | 修改 | S2 去重（删无消费者项）、S5 加 Card、S8 状态回显、S9 机器证据、S10 指标事件、新增 4 条运行时码 |
| `engine/state-machine.md` | 修改 | TASK 区持有者改为 Runtime；`_verify` 保留键 |
| `learning/memory/retrieval.md` | 修改 | 新增「候选排序（recall）」分工：强制清单 vs 候选排序 |
| `rules/test.md`、`SKILL.md`、`load_plan.json`、`governance.md`、`docs/tooling.md`、`README.md` | 修改 | 入口、映射、加载索引与文档同步 |
| `tests/core/test_spec.py` / `test_verify.py` / `test_stage_contract.py` / `tests/memory/test_recall_quality.py` | 新增 | 52 条新测试 |
| `scripts/tests/test-runtime-core.sh` | 修改 | 新增 `stage-audit` 门禁 |

## 3. 关键语义（避免误读）

### 3.1 Requirement Card：一种验证方式即可

```text
AC1 [test] 离线打开缓存页 → tests/e2e/test_offline.py::test_cached_open
AC2 [command] 构建通过 → npm run build
AC3 [inspection] 归档注释可溯源 → 检查 diff 中 @Iteration
AC4 [metric] 首屏 LCP ≤ 2.5s → lighthouse --preset=perf
AC5 [review] 命名与既有模块一致 → S10 比对 src/api/*
AC6 [demo] 设置页可关闭同步 → 操作步骤见附录
```

`spec-check` 只保证「可复核」：kind 合法、目标具体（拒绝「见测试 / 待定」）、ID 唯一、metric 有数值阈值；带 `--evidence` 时校验证据覆盖，`test` 证据须含 `exit 0/passed/通过`，`metric` 证据须含数值。**不要求每条都写测试**，也不把「写不出测试」判为失败。

### 3.2 Verify 门禁：声明即承诺

- 画像来源优先级：`--profile-file` → `--profile` → `<root>/.vibe-kernel/verify.json` → 记忆 `project:verify:<repo>`。
- 命令顺序固定 `typecheck → lint → test → build`，缺项跳过；一条命令一个 argv（无 shell 操作符），首 token 自动进 allowlist，高危命令仍被 `runtime/exec` 拒绝。
- S9→S10：**画像存在时 CLI 自动执行**，证据写入 Checkpoint `_verify`；`ok=false` 或证据 Loop ≠ 当前 Loop → `VERIFY_FAILED`，状态不前进。
- 画像不存在：允许转换，但只允许声明 lint/build，禁止「测试通过」；这是仓库无测试时的唯一出口。
- 证据是事实不是结论：`exit 0` 只代表命令通过，正确性仍由 S10 判定。

### 3.3 阶段契约：不是流程改写，是价值审计

`stage-audit` 六项检查：阶段码唯一/齐全、消费者存在、产物有消费者、重复产物有归属、阶段从 S0 可达、分级阶段集合法。它**不评价**阶段内容质量，也**不允许**新增阶段不声明产物与消费者。当前 15 阶段全部有产物与消费者（S0/S14 面向 USER 无下游），因此没有合并依据。

### 3.4 召回排序：分数 + 理由

`recall "<任务描述>"` 返回 top-k 的 `key/score/reasons/title`；理由包含 `fts#N / key:hits / tag:hits / value:hits / used:N / stale×0.45`。强制清单仍由路由表决定，recall 只补候选——两者不互替。

### 3.5 五分钟上手

```bash
# 1) 项目里声明验证命令（一次）
mkdir -p .vibe-kernel
cat > .vibe-kernel/verify.json <<'JSON'
{"commands": {"typecheck": "npm run typecheck", "test": "npm test -- --runInBand"}}
JSON

# 2) 写需求卡（Level 2+，S5 出口）
python3 -m runtime.core spec-check --file spec.md

# 3) 阶段出口（S9→S10 自动跑 verify，失败不前进）
python3 -m runtime.core transition --cwd "$PWD" --to S10 --verify

# 4) 需要时单独看证据 / 审计契约 / 召回候选
python3 -m runtime.core verify --cwd "$PWD" --pretty
python3 -m runtime.core stage-audit --pretty
python3 skills/vibe-coder-loop/backup/memory_tool.py recall "样式变量统一" --limit 5
```

## 4. 验证证据（E4）

| 命令 | 结果 |
|---|---|
| `python3 -m unittest discover -s tests -t .` | **442 tests OK**（基线 373；新增 69） |
| `bash scripts/tests/test-runtime-core.sh` | PASS=8 FAIL=0（含新增 `stage-audit` 门禁） |
| `bash scripts/tests/test-runtime-exec.sh` | PASS=7 FAIL=0 |
| `python3 -m runtime.core check-protocol` | `ok=true`，83 checks |
| `python3 -m runtime.core stage-audit` | `ok=true`，6 checks |
| `bash skills/vibe-coder-loop/scripts/smoke-check.sh` | rc=0；规则 3966 行（预算 4050）；HARD 0 |
| `bash scripts/audit.sh scan --fail-on=high` | rc=0（仅既有 info/medium） |

**端到端（临时项目，真实命令）**：

```text
spec-check: ok=true，4 条标准（test/command/inspection/review）
S0→S1→S2→S4→S5(level=2)→S6→S7→S8→S9：全部 ok
S9→S10 --verify: ok=true，verify={ok:true,failed:[]}
Checkpoint: phase=S10 Review, loop=1, _verify.ok=true, checks=[typecheck exit 0, test exit 0]
画像改为 exit 7 后: ok=false, code=VERIFY_FAILED, failed=[test]（状态停在 S10）
```

**基线修复**：clean HEAD 上 3 个测试因 kernel §7 措辞（「上限 **3 轮**」）与解析器（只认「最多执行 N 轮」）不一致而红。解析器改为兼容加粗/变体；原测试的 `replace` 目标是已不存在的文本（假绿），已改为命中真实正文并断言替换生效。

## 4.1 评审发现与修复（fresh-context）

独立评审对 4 个新模块 + 门禁做了定向走读，发现 1 个 Critical、4 个 Medium、4 个 Low，均已修复并补回归测试：

| 严重度 | 问题 | 修复 |
|---|---|---|
| **Critical** | S9→S10 门禁可被手写证据绕过：`{"ok":"false","checks":[{}]}` 能通过（`bool("false")` 为真；缺 `project`/`loop` 时跳过校验；check 项从不检查） | 门禁要求 `schema=1`、`ok is True`、`project`/`loop`/`profile_source` 齐备且匹配当前项目与 Loop、`checks` 非空且逐项 `ok is True`/`exit_code==0`；`evidence_from_file` 同样预校验 |
| High | spec 的 test 证据把 `pytest failed, exit code 1` 判为通过（旧正则命中 `exit code`） | 解析退出码，非零即失败；无退出码时要求 `passed`，且拒绝 `failed/error` |
| Medium | `seen.add()` 先于格式校验，导致「首个非法、第二个合法」误报 ID 重复 | 仅在全部校验通过后登记有效 ID |
| Medium | `evidence_from_file` 接受任意 dict（绕过根因） | 新增 `validate_evidence`：schema/ok/project/loop/source/checks 逐项校验 |
| Medium | stages 同一阶段内重复产物被误判跨阶段重复劳动 | 载入与审计两处都按阶段去重 |
| Medium | recall 在无 `memory` 表时抛异常；fallback 伪造 `fts#N` 排名分；LIKE 未转义 | 捕获 `sqlite3.Error` 返回空；fallback 不加排名分；`ESCAPE '\\'` + `%/_` 转义 |
| Low | `timeout_seconds: true` 被当成 1s | 显式排除布尔值 |
| Low | stages 的 `label`/`purpose` 未做类型校验 | 要求非空字符串 |
| Low | spec 的「多余证据 ID」警告被丢弃 | `check_evidence` 返回 warnings 并合并到报告 |
| Low | 无画像时门禁静默跳过 | 输出 `verify_warning: unverified: no_profile`（不写状态） |

> 评审未覆盖：exit-checklist 交互、非 S9 转移、CLI 其余面。本批未改这些路径。

## 5. 明确未做

| 未做 | 原因 |
|---|---|
| 合并阶段 / 删除 S11/S12 | 审计显示每阶段都有消费者；S12 是唯一写记忆出口 |
| 任务 DAG / Worktree / 并行 subagent | 单任务闭环的验证可靠性刚建立，先稳定再并行（用户约束） |
| 记忆瘦身 | 用户约束；改为排序 + 质量基准 |
| 强制「先失败测试」 | 用户约束；六类验证方式同等合法 |
| 宿主插件改动 / MCP 化 | 本批聚焦确定性层；插件仍可调用新 CLI（`vc_transition --verify` 由后续批次接） |
| 自动提交 | 仓库规则：未经用户确认不提交 |

## 6. 风险与后续

| 风险 | 说明 | 缓解 |
|---|---|---|
| 画像命令慢/挂起 | `verify` 在 S9 自动执行，长测试会拖慢转换 | 单命令超时（默认 600s）+ `fail_fast`；必要时把慢测试拆到 CI |
| 无画像仓库绕过 | 未声明画像时门禁不生效 | 输出 `unverified: no_profile`；S2 出口要求建立画像（已有规则） |
| Card 形式化 | 模型可能写出「格式合法但无信息」的标准 | `spec-check` 拒绝空话目标；S10 复核证据而非只看格式 |
| 召回分数被高频条目主导 | `access_count` 权重可能让老条目长期靠前 | 权重已限幅（log 归一 + 0.25 上限）；质量基准可回归 |
| 规则预算 | 新增两篇 canonical 规则 +120 行 | 预算 4050 已记录理由；下轮优先做减法（删除重复段落） |

**建议下一批（按杠杆）**：

1. **Convention Miner**：S2 采样同类文件 + lint 配置，产出 20 行「仓库契约」注入 Code（单任务闭环内，不涉并行）。
2. **fresh-context Critic**：代码审查强制独立上下文，只喂 spec + diff + verify 证据。
3. **单源生成**：由 `stage_contract.json` / 机器块生成 SKILL 表、load_plan、smoke 断言，消除 6 类镜像。
4. **MCP 适配**：把 `vc_*` 工具抽成 MCP server，宿主只留薄适配。

## 7. 回滚

本批未写数据库、未改真实项目状态；回滚 = `git checkout -- <改动文件>` + 删除新增文件（列表见 §2）。Checkpoint 中的 `_verify` 字段为未知键，旧版本按「原样保留」兼容。
