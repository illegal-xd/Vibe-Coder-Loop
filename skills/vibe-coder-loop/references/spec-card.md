---
tags:
  - ai
  - skill
  - vibe-coder-loop
type: note
status: active
---

# Requirement Card — 可执行需求卡

> **文件即完整规则**（canonical source，不在 `skill:` 条目镜像）。机械校验：`python3 -m runtime.core spec-check --file <card>`。
> 设计约束：**每条验收标准必须有一种验证方式，但不要求每条都变成测试代码**——复杂需求里"人看得懂、可复核"本身就是合法验证。

## 何时用

- **Level 2+**：S5 Clarify 出口产出，S6/S7 引用，S9 验证，S10 复核。
- **Level 0/1**：不适用（标 `[Spec: N/A]`）；改动足够小，验收标准可由 diff 本身承担。

## 最小格式

```markdown
## 目标
一句话说清"用户可观察的变化"。

## 非目标
- 本次明确不做什么（防止范围漂移）

## 验收标准
AC1 [test] 离线时能打开上次缓存的页面 → tests/e2e/test_offline.py::test_cached_open
AC2 [command] 生产构建无报错 → npm run build
AC3 [inspection] 归档旧组件带 @Iteration 且版本可溯源 → 检查 diff 中注释
AC4 [metric] 首屏 LCP 不超过 2.5s → lighthouse --preset=perf --quiet
AC5 [review] 新接口命名与既有模块一致 → S10 逐条比对 src/api/*
AC6 [demo] 设置页可关闭同步并立即生效 → 演示步骤见附录

## 约束
- 兼容 / 性能 / 安全 / 数据 / 依赖（只写会改变实现方案的那些）

## 假设
- A1 现有缓存层可复用 → 验证方式：读 src/cache/*.ts → 状态：pending
- A2 后端已支持增量同步 → 验证方式：调 GET /api/sync/version → 状态：verified

## 未知项（影响方案才问，≤3）
- Q1 离线时是否允许写入本地队列？
```

## 验证方式（六类，必须选一种）

| kind | 适用 | target 必须具体到 |
|---|---|---|
| `test` | 逻辑/行为可被自动化断言 | 测试文件::用例名（或测试命令） |
| `command` | 构建/迁移/脚本/配置生效 | 可复制执行的完整命令 |
| `inspection` | 格式/约定/资产合规/代码结构 | 文件或 diff 位置 + 检查项 |
| `metric` | 性能/体积/覆盖率等数值门槛 | 采集命令 + 阈值 |
| `review` | 命名/分层/风格/取舍合理性 | 审查范围 + 判据 |
| `demo` | 交互/体验/需人工观察的行为 | 可复现的操作步骤 |

**禁止**：`AC<n> [test]` 却只写"见测试"；`inspection` 写成"看起来没问题"；`metric` 不写阈值。

## 收尾证据

S9/S10 出口必须给出每条标准对应的证据（一条即可）：

```json
{"AC1": "pytest tests/e2e/test_offline.py::test_cached_open → exit 0",
 "AC2": "npm run build → exit 0 (42s)",
 "AC3": "diff src/legacy/Card.vue:12 有 @Iteration: [v3]",
 "AC4": "lighthouse LCP=2.1s",
 "AC5": "S10 审查记录：命名与 src/api/user.ts 一致",
 "AC6": "演示录屏 demo/settings-sync.mov"}
```

`python3 -m runtime.core spec-check --file <card> --evidence <json>` 校验：每条标准有证据、证据非空、`test` 证据含退出码或 `passed`。

## 判定规则

- **不追求"每条都写测试"**：`test` 只是六类之一；把交互体验硬塞进单测会产出假测试。
- **标准必须可复核**：换一个工程师只看卡 + 证据，能判断"这条算不算完成"。
- **假设必须闭环**：`pending` 的假设要么在 S6 前验证，要么写进待决策清单——不得带着未验证假设进 S8。
- **变更要显式**：编码后如有标准变更，更新卡并标注 `[Spec 变更] <原因>`；不得让实现悄悄改变验收口径。
