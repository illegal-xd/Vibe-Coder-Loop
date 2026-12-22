---
tags:
  - ai
  - skill
  - vibe-coder-loop
type: note
status: active
---

# Verify Profile — 项目验证命令声明

> **文件即完整规则**。机械执行：`python3 -m runtime.core verify`（由 `transition --verify` 调用）。
> 目的：把「Agent 说测试通过」换成「机器跑过、有退出码、有证据」。

## 位置与优先级

1. `transition --profile-file <path>` / `--profile <json>`（显式覆盖）
2. `<项目根>/.vibe-kernel/verify.json`（推荐，随项目走）
3. delx-memory `project:verify:<repo>`（值为同一 JSON；`<repo>` = 仓库根目录名）

**声明即承诺**：画像存在 → S9→S10 必须有本轮（同 Loop）的机器证据，否则 `VERIFY_FAILED`。
画像不存在 → 记录 `unverified: no_profile`，只允许声明 lint/build，禁止说"测试通过"。

## 格式

```json
{
  "commands": {
    "typecheck": "npm run typecheck",
    "lint": "npm run lint",
    "test": "npm test -- --runInBand",
    "build": "npm run build"
  },
  "timeout_seconds": 600,
  "cwd": ".",
  "fail_fast": true
}
```

- 命令名只接受 `typecheck` / `lint` / `test` / `build`；执行顺序固定为这四类，缺项跳过。
- **一条命令一个 argv**（shlex 解析，无 shell 操作符）：不要写 `a && b`，需要串联就放到 package.json 脚本里。
- `timeout_seconds` 缺省 600；`cwd` 为相对项目根的子目录；`fail_fast=true` 时首个失败即停（后续标记 `skipped`）。
- 命令首 token 会加入本次执行的 allowlist；`rm` / `git push` 等高危命令仍被 `runtime/exec` 拒绝。
- **画像视为项目配置（可信输入）**：能改仓库的人本就能改构建脚本；但 `cwd` 必须是项目内相对路径（禁止绝对路径 / `..`）。

## 证据

```json
{
  "schema": 1,
  "ok": true,
  "loop": 2,
  "profile_source": ".vibe-kernel/verify.json",
  "checks": [
    {"name": "test", "cmd": "npm test", "ok": true, "exit_code": 0,
     "duration_ms": 4213, "fingerprint": "sha256:…", "digest": "sha256:…", "output_tail": "…"}
  ],
  "failed": [],
  "skipped": []
}
```

- 写入 Checkpoint `_verify` 字段；**Loop 号必须与当前一致**（回退修复后旧证据自动失效，需重跑）。
- 门禁要求 `schema` / `project` / `loop` / `profile_source` / 非空 `checks` 全部存在；每个 check 必须 `ok=true` 且 `exit_code=0`。手写 `{"ok": true}` 会被拒绝。
- 输出尾部经脱敏与截断（320 字符），只作定位线索；完整输出用 `exec` 的 artifact。
- 证据是**事实**，不是结论：`ok=true` 只说明命令退出码为 0，不说明实现正确；语义正确性仍由 S10 审查。

## 常见坑

- `lint` 默认 `--fix` 会写盘：画像里写清副作用，或拆成 `lint`（只检查）与 `lint:fix` 手动执行。
- 测试命令带交互/监听（`vitest` 默认 watch）会挂起：用 `--run` / `--runInBand` / `CI=1`。
- 单测通过不等于构建通过：`typecheck` 与 `build` 分开列，别让 `test` 顺手做编译。
- 画像过期（脚本改名）→ 命令 `ENV_ERROR`：先修画像再跑，不要把工具问题当成代码失败。
