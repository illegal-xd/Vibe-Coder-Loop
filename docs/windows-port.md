# Windows 平台适配记录（分支 `windows`）

> **为什么有这个分支**：本仓库的能力最初在 macOS 上实现并验证。`windows` 分支只承载
> **平台适配差异**，不改变协议语义。`main` 继续作为 macOS 基线；当 `main` 更新后，
> 按本文「四、main 更新后的回填检查」逐项核对本分支的补丁是否仍需保留/重新应用。
>
> **记录纪律**：每新增一处 Windows 适配，追加到「二、路径 / 命令适配表」；纯环境安装
> （软链、agent、全局配置）记在「三、本机安装记录」，因为它们不进入 git。

## 一、环境基线（本机实测）

| 项 | 值 |
|---|---|
| 仓库路径 | `D:\allen_\Documents\github\Vibe-Coder-Loop` |
| opencode | 1.18.23（`D:\Program Files\node\opencode.ps1`） |
| 全局配置 | `C:\Users\allen_\.config\opencode\opencode.json` |
| 全局 agent | `C:\Users\allen_\.config\opencode\agent`（junction → 本仓库 `kernel`）下的 `Vibe Coder.md` |
| 外部 Skill 目录 | `C:\Users\allen_\.agents\skills`（junction） |
| OpenCode Skill 目录 | `C:\Users\allen_\.config\opencode\skills`（junction） |
| Python | 3.12.4；`python` / `py` 可用，**`python3` 不可用**（Microsoft Store 别名 stub，spawn 返回 9009） |
| Shell | 宿主 bash 工具 = PowerShell；`scripts/*.sh` 用 Git Bash（`D:\Program Files\Git\usr\bin\bash.exe`） |
| delx-memory | MCP `http://127.0.0.1:3030/mcp` 在线；DB `C:\Users\allen_\.delx-memory\db.sqlite` 存在 |

## 二、路径 / 命令适配表（进入 git 的差异）

| # | 文件 | macOS 假设 | Windows 调整 | 原因 / 证据 |
|---|---|---|---|---|
| 1 | `.opencode/plugins/vibe-bridge.js` | `spawn(process.env.VIBE_KERNEL_PYTHON \|\| "python3", ...)` 固定启动器 | 启动器候选按平台：Windows `python` → `py` → `python3`；POSIX `python3` → `python`；首个成功者缓存；`VIBE_KERNEL_PYTHON` 仍优先；候选返回 9009 且空输出（Store 别名 stub）时继续下一个 | `python3 --version` 在 PowerShell 返回 9009；node `spawnSync("python3")` status=9009。不修则所有 hook 静默降级（`vc_state` → `BRIDGE_CLI_UNAVAILABLE`） |
| 2 | 同上（`spawnOnce` 子进程 env） | 继承宿主环境 | 注入 `PYTHONUTF8=1` + `PYTHONIOENCODING=utf-8` | 本机 `python -c "import sys; print(sys.stdout.encoding)"` → `gbk`；`snapshot-task-zone` 是纯文本通道，中文会乱码。JSON 通道因 `ensure_ascii` 暂未暴露，此修复为防御性 |
| 3 | `kernel/Vibe Coder.md`（frontmatter） | `name: Vibe Coder — Agent Kernel` 被新版 opencode 当作 Agent ID | 改为 `name: Vibe Coder`，与文件名 / 文档称呼一致 | `opencode agent list` 实测注册名变为 `Vibe Coder — Agent Kernel`；替换目标 agent 是 `Vibe Coder`，ID 漂移会让 TUI / `default_agent` 找不到。跨平台修复（非 Windows 专属），main 若已修正可删除本补丁 |
| 4 | `docs/installation.md` | 只有 POSIX 软链 + Windows 符号链接 | 增加 junction 安装段（3.1.1）、插件全局注册示例、Windows python 启动器与故障排查行 | 让 Windows 安装步骤可复现，与本文互补 |
| 5 | `scripts/verify-symlinks.sh` | 只查 `~/.config/opencode/agents/`（复数） | `OPENCODE_AGENTS_DIR` 未设置时优先探测单数 `agent/`，不存在再回退 `agents/` | opencode 两种目录都接受；Windows 安装步骤写单数目录，原脚本会误报「Agent Prompt 未安装」 |
| 6 | `tests/context-dedup/slim-edit.test.mjs` | 期望 `<path>src/app.js</path>` | 期望值改用 `path.join("src", "app.js")`（Windows 为 `src\app.js`） | `path.relative` 在 Windows 返回反斜杠；原断言只适用于 POSIX |
| 7 | `tests/context-dedup/token-usage-log.test.mjs` | 用 `/project` 作项目根 | 用 `path.parse(os.tmpdir()).root + "project"` 构造平台绝对路径 | Windows 下 `path.resolve("/project", ...)` 会解析成当前盘符（`D:\project`），与 `path.join("/project", ...)` 不一致 |
| 8 | `docs/windows-port.md` | — | 本文件 | 追溯载体 |
| 9 | `.opencode/plugins/vibe-bridge.js`（`spawnCli`） | 启动器候选在**模块加载时**求值一次，`pythonLauncher` 一旦缓存就不再读 `VIBE_KERNEL_PYTHON` | `VIBE_KERNEL_PYTHON` 改为**每次调用重读**并优先于缓存；缓存只在无显式覆盖时写入 | main@d2f664e 新增测试 `vc_state degrades to a structured error when the CLI is unavailable` 通过临时把 `VIBE_KERNEL_PYTHON` 指向不存在路径来模拟降级；缓存旧启动器会让该用例在 Windows 上假通过（`rec.ok === true`）。属于 main 新测试暴露的本分支补丁缺陷 |
| 10 | `.opencode/context-dedup/core.js`（`repeatedTargets`） | `info.cwd` 直接拼前缀，与目标键（已 `normalizePath` 成 `/` 分隔 + 盘符）比较 | cwd 也过 `normalizePath` 再拼前缀；`<external>/` 判定补盘符绝对路径（`^[A-Za-z]:/`） | Windows 下 `cwd` 是 `D:\repo`、目标键是 `D:/repo/...`，前缀永不匹配 → 诊断日志把项目内重复读取全报成 `<external>/<basename>`。纯诊断口径，不影响裁剪决策 |
| 11 | `tests/context-dedup/triggerability.test.mjs` | 只覆盖 POSIX cwd | 新增用例「a Windows-style cwd still reports project-relative repeated targets」（`cwd: "D:\\repo"`，纯字符串逻辑，macOS 同样可跑） | 锁住 #10，防止回归 |
| 12 | `.opencode/plugins/vibe-bridge.js`（`looksVerifiable`） | 只按 `startsWith("/")` 判绝对路径 | 增 `^[A-Za-z]:[\\/]` 与 `\\\\` 前缀判定；引用含 `\` 也视为路径形态 | core 的 `Path.is_absolute()` 在 Windows 对 `D:\repo\x.md` 返回 true，插件侧却放行 → 白花一次 spawn 才被 CLI 拒绝。测试：`vc_transition rejects drive-absolute references (Windows) without spawning` |
| 13 | `scripts/token-usage/export_card_data.py` | `os.path.relpath(OUT_FILE, ROOT)` 直接用于日志 | 捕获 `ValueError` 并降级为 `os.path.abspath(OUT_FILE)` | Windows 下输出文件常落在 `%TEMP%`（C:）而仓库在 D:，跨盘符 `relpath` 抛 `ValueError` → main 的 `export-card.test.mjs` 失败。仅影响日志文案，不影响导出数据 |
| 14 | `runtime/exec/policy.py`（`parse_command_string`） | Windows 用 `shlex.split(..., posix=False)`，保留包裹参数的引号 | 解析后剥离成对首尾引号（仍是 `posix=False`，保留路径反斜杠） | `python3 -c "import sys; sys.exit(3)"` 带引号传给 `-c` 时会被 Python 当作字符串字面量执行（退出码 0）→ main 新增的 verify 门禁把失败命令误判为成功。修复后 `tests/core/test_verify.py` 23/23 通过 |
| 15 | `runtime/core/verify.py`（`parse_profile`） | `os.path.isabs(cwd)` 在 Windows 对 `/etc` 返回 False | 增 `cwd.startswith(("/", "\\"))` 判定 | POSIX 风格绝对路径可绕过「cwd 必须在项目内」门禁；与 #14 同批修复 |
| 16 | `scripts/verify-symlinks.sh`（`check_host_link`） | 只检查目标文件本身是否为软链 | 文件非软链时，若父目录是软链/junction 且解析后的子路径等于预期目标，也判 PASS | Windows 无管理员权限时不能给单个文件建符号链接（`WinError 1314`），改用 `agent/` 目录 junction 指向 `kernel/` 后仍应 PASS=23 FAIL=0 WARN=0 |

### 审计后确认「无需修改」的项

| 位置 | 结论 | 依据 |
|---|---|---|
| `runtime/**` | 基本不改（例外见 #14/#15） | 已有 `os.name == "nt"` / `sys.platform == "win32"` 分支：`proc_tree.py` 用 `taskkill /T /F`；`pathnorm.py` 大小写不敏感探测；`checkpoint.py` 加锁分支 |
| `skills/**` 文档中的 `python3 ...` 命令 | 不改 | 属「文档命令」而非运行时路径；`docs/installation.md` 已给出 `python` / `py -3` 替代。Agent 在 Windows 上执行时用 `python` 等价替换 |
| `backup/config.json`、`runtime/core/memory_store.py` | 不改 | 已声明 Windows 默认 `%USERPROFILE%\.delx-memory\db.sqlite` |
| `.opencode/context-dedup/**` | 基本不改（例外见上表 #10） | 仅用 `node:os.homedir()` / `node:path`，无 POSIX 绝对路径；token-usage 落在 `~/.config/opencode/token-usage` |
| 仓库内硬编码 `/Users/...` | 无 | 全仓 grep `/Users/[A-Za-z0-9_.-]+` 无命中（除审计脚本自身的脱敏正则） |

## 三、本机安装记录（不进入 git）

| 项 | 变更 |
|---|---|
| `~/.agents/skills/{vibe-coder-loop,delx-memory-protocol,skill-authoring}` | 旧 junction 指向 `D:\allen_\Documents\code\obsidian\raw\ai\skills\*`；已重建为本仓库 `skills\<name>`（只删 junction，未动目标目录） |
| `~/.config/opencode/skills/<name>` | 新建 junction → 本仓库 `skills\<name>` |
| `~/.config/opencode/agent/Vibe Coder.md` | 2026-11-11 用 `kernel/Vibe Coder.md` 复制替换并留备份 `Vibe Coder.md.bak-20261111`；2026-12-22 将整个 `agent/` 改为 junction → 本仓库 `kernel/`，实时跟随仓库最新版，旧目录（含 11-11 旧副本与 `.bak-20261111`）移入回收站，另留恢复备份 `~/.config/opencode/agent-prompt-backup-20261222/` |
| `~/.config/opencode/opencode.json` | 新增 `plugin` 数组，按 `file:///D:/...` 注册 `vibe-bridge.js` / `vibe-context-dedup.js`；改前备份 `opencode.json.bak-20261111` |

> 旧 junction 目标是本机历史副本（obsidian 目录），不属于本仓库资产；仅解除引用，未删除。

## 四、main 更新后的回填检查

`main`（macOS）合入新提交后，在 `windows` 分支执行：

```bash
git fetch origin
git log --oneline windows..origin/main      # 看 main 新增了什么
git merge origin/main                       # 有冲突优先保留平台相关补丁
```

逐项核对：

1. **`vibe-bridge.js` 启动器**：若 main 已改为跨平台启动器（`python`/`py` 探测），删除本分支补丁 #1，避免双份逻辑。
2. **`vibe-bridge.js` 子进程 env**：若 main 已注入 `PYTHONUTF8`/`PYTHONIOENCODING`，删除补丁 #2。
3. **`vibe-bridge.js` 工具返回值**：main 若引入宿主契约包装（`{ title, output, metadata }`），**用 main 的包装，丢弃本分支此前的 `JSON.stringify` 返回值补丁**——两者解决同一个 `undefined.split` 崩溃，main 版本还保留 `metadata` 供机器消费。
4. **`docs/installation.md`**：若 main 新增 Windows 段，合并去重；保持 junction 说明。
5. **本文件**：保留；每次合并后更新「二」表的适用版本（可在表头加 `main@<sha>` 备注）。
6. **运行时验证**（见下节）全部重跑，确认没有回归。

### 合并记录

| 日期 | main 基线 | 冲突文件 | 处理 |
|---|---|---|---|
| 2026-11-18 | `main@d2f664e`（context-dedup P0–P2 修复 7 提交 + demo 页） | `.opencode/plugins/vibe-bridge.js`、`tests/context-dedup/slim-edit.test.mjs` | 前者：保留 main 的 `toolResult` 宿主契约包装 + 本分支的 Python 启动器补丁（并修 #9 缓存缺陷、#12 绝对路径预检）；后者：期望值同时满足「平台分隔符」与「保留 EOF footer」两项。另修 #10 并补 #11 用例 |
| 2026-12-22 | `origin/main@53a83b7`（10 提交：规则去重、verify 门禁、runtime stages、提示词注入日志、统一 viewer、插件大重构） | `.opencode/context-dedup/core.js`、`.opencode/plugins/vibe-bridge.js`、`README.md` | core.js：保留 main 的 `key.slice(indexOf(\u0000)+1)`，叠加 #10 的 normalizePath 前缀；vibe-bridge.js：保留 main 的 `sanitizeError` / `timeoutMs` 参数 / `vc_state.injection_log` / `rec ?? {}` 包装，叠加 #1/#2/#9/#12 启动器与 UTF-8 补丁，并给 `spawnOnce` 透传 `timeoutMs`；README：采用 main 的目录树（`prompt-injection/`）。其余 6 处双方同改文件自动合并，#3/#6/#7/#11 与 smoke-check 补丁均保留。另修 #13/#14/#15 |

## 五、验证命令与结果

```powershell
# 1) 插件可导入、可真实调用 runtime.core（vc_state 返回 checkpoint）
node <临时脚本>   # 见下：import 插件 → plugin.tool.vc_state.execute({})

# 2) opencode 实际加载的插件 / agent / skill
opencode debug info
opencode debug agent "Vibe Coder"
opencode debug skill

# 3) 配置可解析（不启动 TUI）
opencode debug config

# 4) 仓库自检（Git Bash）
bash scripts/verify-symlinks.sh --host
```

验收基线（2026-11-11，分支 `windows`）：

- `vc_state` 返回真实 checkpoint（`mode=fresh_start`, `rev=0`），证明 Python 启动器与 `runtime/` 定位成功。
- `vc_transition` 非法清单在插件侧被拒（`CHECKLIST_INVALID`），未浪费 spawn。
- `opencode debug info` 的 `plugins:` 列表每项只出现一次（全局 `file:///` 注册与项目自动发现按同一路径去重）。
- 在 **仓库外**（`%TEMP%`）执行 `opencode debug info` 仍列出两个插件，`opencode debug skill` 仍列出三个仓库 Skill → 全局注册生效。
- `opencode agent list` → `Vibe Coder (primary)`；`opencode debug agent "Vibe Coder"` 可解析。
- `node --test tests/plugins/vibe-bridge.test.mjs` → 15/15 pass。
- `bash scripts/tests/test-context-dedup.sh` → 300 tests：299 pass / 0 fail / 1 skipped。
- `bash scripts/verify-symlinks.sh --host` → PASS=23 FAIL=0 WARN=1（WARN 为 agent 使用复制安装，属预期）。

合并后复验（2026-11-18，`main@d2f664e` 已合入）：

- `bash scripts/tests/test-context-dedup.sh` → **345 tests：344 pass / 0 fail / 1 skipped**（含 main 新增的 `triggerability.test.mjs`）。
- `node --test tests/context-dedup/*.test.mjs tests/plugins/*.test.mjs` → **365 tests：364 pass / 0 fail / 1 skipped**（含桥接宿主契约与 Windows 绝对路径用例）。
- 真插件 + 真 `runtime.core`：`vc_state` → `{ mode: "resume", phase: "S0 Idle", rev: <随会话推进> }`，`title=vibe S0 Idle`；证明 Windows 启动器（`python`）与宿主 `{title, output, metadata}` 契约同时成立。
- `node --check .opencode/plugins/vibe-bridge.js` → 0（冲突解决后语法有效，无残留标记）。

合并后复验（2026-12-22，`origin/main@53a83b7` 已合入）：

- `node --test tests/context-dedup/*.test.mjs tests/plugins/*.test.mjs tests/viewer/*.test.mjs` → **437 tests：436 pass / 1 fail**（失败项为 #13 跨盘符 `relpath`，修复后 437/437 通过）。
- `bash scripts/tests/test-context-dedup.sh` → **370 tests：370 pass / 0 fail**。
- `PYTHONPATH=. python -m unittest tests.core.test_verify` → **23/23 pass**（#14/#15 修复后；修复前 4 fail）。
- `PYTHONPATH=. python -m unittest discover -s tests/core -t .` → 298 tests：289 pass / 1 fail / 5 error / 3 skipped；`tests/memory` → 79 tests：70 pass / 1 fail / 8 error。残留失败已用合并前提交 `ef2d46c` 的 worktree 对照验证为**既有 Windows 环境问题**（见「六、已知边界」），非本次合并引入。
- 真插件 + 真 `runtime.core`：`vc_state` → `{ mode: "fresh_start", phase: "S0 Idle", rev: 0 }`，`title=vibe S0 Idle`，并带 main 新增的 `injection_log`（enabled=true、base_path 为 Windows 反斜杠路径）→ Windows 启动器与 main 新字段同时成立。
- `node --check .opencode/plugins/vibe-bridge.js` 与 `.opencode/context-dedup/core.js` → 0，无残留冲突标记。

宿主软链收尾（2026-12-22，`agent/` 改为 junction 后）：

- `bash scripts/verify-symlinks.sh --host` → **PASS=23 FAIL=0 WARN=0**（#16 识别父目录 junction，Agent Prompt 解析到 `/d/allen_/Documents/github/Vibe-Coder-Loop/kernel/Vibe Coder.md`）。
- `sha256sum "~/.config/opencode/agent/Vibe Coder.md"` 与 `kernel/Vibe Coder.md` 一致；`opencode debug agent "Vibe Coder"` 正常解析，插件列表仍为两个 `file:///` 路径。

## 六、已知边界

- `runtime/exec`（`vc_exec`/`vc_diff`）尚未接线到插件；其 Windows 兼容性只做了代码审计，未做真机验证。
- UWP / Store 版 Python 的 `python3.exe` 是别名 stub，可能返回 9009；插件已跳过该启动器。
- **`.cmd / .bat` 型 Python 启动器不可用（未修，按边界记录）**：`spawnOnce` 用 `shell:false` + argv 数组，Node 在 Windows 对 `.cmd/.bat` 直接抛 `EINVAL`（实测确认），被 `try/catch` 接住后 `resolve(null)` → 静默降级为 `BRIDGE_CLI_UNAVAILABLE`。
  - 影响面：**仅当 `python` / `py` 在 PATH 上解析到 `.bat`/`.cmd` shim 时**（典型：pyenv-win 的 `python.bat`、部分 conda / 便携版包装器）。本机 `where python` → 真实 `python.exe`，不受影响。
  - 绕过方式：显式指定解释器绝对路径，插件对该值优先且每次调用重读（见「二」表 #9）：
    ```powershell
    [Environment]::SetEnvironmentVariable("VIBE_KERNEL_PYTHON", "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe", "User")
    ```
  - 若将来需要原生支持：对 `.cmd/.bat` 候选改走 `%ComSpec% /d /s /c` 并逐参数引号转义；注意 cmd 的引号语义，需配独立测试后再合入。
- 插件侧 `looksVerifiable` 是**乐观预检**（只挡最明显的不可验证引用），权威判定在 core `_reference_verifiable`；不一致时表现为多花一次 spawn 后拿到 core 的错误，不会误放行。
- Git Bash 的 `$HOME` 与 PowerShell `$HOME` 指向同一目录（`C:\Users\allen_`），两条安装路径互不冲突。
- 本机为非提权的管理员组（deny-only SID），`New-Item -ItemType SymbolicLink` 建**文件**符号链接报「需要管理员权限」；`New-Item -ItemType Junction` 建**目录**联接无需提权，因此 `agent/` 采用目录 junction 指向 `kernel/`，等效于实时软链。
- **既有 Windows 测试失败（合并前 `ef2d46c` 已存在，2026-12-22 worktree 对照确认）**：
  - `tests/core/test_hardening.py` 5 项 error：测试用 `Path.symlink_to()` 建符号链接，Windows 无 Developer Mode / 管理员权限时报 `WinError 1314`。
  - `tests/core/test_recovery.py::test_v9_pending_strong_evidence_sha`：写 `hello\n` 在 Windows 文本模式变成 `hello\r\n`，与 `sha256(b"hello\n")` 不匹配。
  - `tests/memory/test_memory_layers.py` 8 项 error：SQLite 连接未关闭时 `tempfile.TemporaryDirectory()` 清理报 `WinError 32`（POSIX 允许删除已打开文件，Windows 不允许）。
  - `tests/memory/test_evolution_loop.py::test_generate_draft_with_required_sections`：本机私有规则库缺失导致自检 `fail`，草稿 `verification` 记为 `self-check-failed` 而非 `pending`。
  - 这些属于测试对 POSIX 语义的假设 / 本机环境状态，不影响 main 新增功能（verify 门禁、viewer、提示词注入）在 Windows 上的运行。
