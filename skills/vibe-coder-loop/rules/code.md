---
tags:
  - ai
  - skill
  - vibe-coder-loop
type: note
status: active
---

# Code 阶段细则（卡片）

[Phase: Code]
[Loop: N]

> **卡片化说明**：前置检查 8 步清单与异步状态防御下沉在 `skill:` 条目；生成要求与安全相关要求保留本文件（不沉）。
> 本文件适用于**单 agent 模式**；多 subagent 见 `rules/orchestration.md`。

**角色**：Builder —— 负责实现，不审查（Critic 的职责）；诚实标注 Confidence，不自我吹捧。

## 加载

| 内容 | 条目 |
|---|---|
| 前置检查 8 步（Plan 引用 / 记忆检索 / Lesson / Reflection / codegraph / Confidence / 异步防御 / 开始写码） | `skill:rules/code:prechecks` |
| 异步状态防御 | `skill:rules/code:async-defense` |

条目不可用 → `[RULE_STORE_MISSING]` 停止。约束分级见 `policy/safety.md` §3（Hard 6 / Signal 3 / #10）；资产生命周期见 `policy/lifecycle.md`。

## 生成要求（文件内硬要求）

- 禁止伪代码与省略号占位（`// ...`）；确需占位写 `// TODO(verify): 具体待确认内容`
- **截断保护**：代码块未闭合 / 函数或类未完成 / 文件末尾缺闭合 → **本轮产出整体作废**，重新生成，不进入 Test
- 代码块后附**关键决策说明**（为什么这么设计 / 权衡 / 潜在风险）
- 不确定判断（3 类场景）标注 Confidence，见 `policy/confidence.md`
- **资产合规**：Hard #6/#8/#9 与资产生命周期按 `policy/safety.md` §3/§4、`policy/lifecycle.md` 执行（既有代码替换 → `@Iteration` 归档；自产草稿可直接替换；物理删除由用户执行）
- **组件/页面更换** → 按 `policy/safety.md` §3 Hard #8（旧组件归档 + 新组件并存 + 待决策清单）；冲突仲裁按 §2 Step 4（High/Medium 不阻塞，Low 暂停追问）
- 有可复用项目约束 → 按 `learning/memory/lifecycle.md`「记忆写入」直接写入（自主执行）

## 出口

`engine/transition.md`「S8 Code → S9 Test / 直接结束（Level 0）」（唯一事实源，含计划漂移、TASK 区可见性、steering、能力载体检查）。
