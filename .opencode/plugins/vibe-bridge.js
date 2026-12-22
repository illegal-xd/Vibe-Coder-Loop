/**
 * OpenCode local plugin bridging host events/hooks to runtime.core CLI (MVP-3).
 * Every hook is best-effort: a failed CLI call degrades to Phase 0 and never
 * blocks the host. `tool.execute.before` denies DENY_TOOLS even when core is
 * unreachable. feed-exec only runs for execution-class tools (default
 * bash/task); snapshot reads are cached and pointer warm-up is detached so the
 * chat hot path never waits on a cold spawn. ExecResult exit codes come from
 * host metadata when present; otherwise only strict failure markers count,
 * and inspection-only shell commands never infer failure from data output.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { tool } from "@opencode-ai/plugin";

import { canonicalToolID } from "../context-dedup/core.js";
import { isReadOnlyShellCommand } from "../context-dedup/supersede-writes.js";
import {
  CATEGORY_CONTEXT,
  CATEGORY_MCP,
  CATEGORY_SKILL,
  CATEGORY_TOOL,
  CATEGORY_USER_INPUT,
  MCP_CALL_EVENT,
  SKILL_CALL_EVENT,
  SYSTEM_PROMPT_EVENT,
  TOOL_CALL_EVENT,
  USER_INPUT_EVENT,
  createInjectionLogger,
} from "../prompt-injection/log.js";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const PENDING_TTL_MS = 30 * 60 * 1000;
const CLI_TIMEOUT_MS = 10000;
// Transition may run S9 machine verification (tests/build); allow up to 10 min.
const TRANSITION_TIMEOUT_MS = Number(process.env.VIBE_BRIDGE_TRANSITION_TIMEOUT_MS || 600000);
const SNAPSHOT_FULL_TTL_MS = 5_000;
const SNAPSHOT_POINTER_TTL_MS = 60_000;

const envList = (name) =>
  (process.env[name] || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

function envFlag(name) {
  const v = process.env[name];
  return typeof v === "string" && v.trim() !== "" && v.trim() !== "0" && v.toLowerCase() !== "false";
}

const EXEC_CLASS_TOOLS = new Set(["bash", "task", ...envList("VIBE_BRIDGE_EXEC_TOOLS")]);
const EXTRA_MCP_TOOLS = envList("VIBE_BRIDGE_MCP_TOOLS");
const MCP_NAME_PATTERN = /^(?:mcp(?:[_.]|$)|delx-memory[_.]|codegraph[_.])/i;

function isMcpToolName(name) {
  const lower = String(name || "").toLowerCase();
  if (!lower) return false;
  if (MCP_NAME_PATTERN.test(lower)) return true;
  return EXTRA_MCP_TOOLS.some((item) => lower === item || lower.startsWith(item));
}

function clipText(value, max) {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function safeJsonText(value, max) {
  try {
    return clipText(JSON.stringify(value), max);
  } catch {
    return "<unserializable>";
  }
}

const DISABLED = envFlag("VIBE_BRIDGE_DISABLED");
const DEBUG = envFlag("VIBE_BRIDGE_DEBUG");
// Hoisted: tool.execute.before runs on every call, so do not re-parse env there.
const DENY_TOOLS = new Set(envList("VIBE_BRIDGE_DENY_TOOLS"));

function fsStatSync(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

/** Resolve spawn cwd (directory containing runtime/); "" when not found. */
function resolveRuntimeDir() {
  const candidates = [
    process.env.VIBE_KERNEL_HOME,
    path.resolve(PLUGIN_DIR, "..", ".."),
  ];
  try {
    candidates.push(path.resolve(os.homedir(), ".agents", "skills", "vibe-coder-loop", "..", ".."));
  } catch {
    // ignore
  }
  return (
    candidates.find(
      (dir) => dir && fsStatSync(path.join(dir, "runtime"))?.isDirectory(),
    ) || ""
  );
}

const RUNTIME_DIR = DISABLED ? "" : resolveRuntimeDir();
let bootDiagnosticEmitted = false;
function emitBootDiagnostic() {
  if (bootDiagnosticEmitted) return;
  bootDiagnosticEmitted = true;
  if (DISABLED) {
    console.warn("[vibe-bridge] disabled via VIBE_BRIDGE_DISABLED=1");
  } else if (!RUNTIME_DIR) {
    console.warn(
      "[vibe-bridge] degraded: runtime/ not found (set VIBE_KERNEL_HOME or install in repo); hooks will no-op, vc_* tools return BRIDGE_CLI_UNAVAILABLE"
    );
  } else if (DEBUG) {
    console.warn(`[vibe-bridge] runtime at ${RUNTIME_DIR}`);
  }
}

function debugWarn(message, detail) {
  if (!DEBUG) return;
  try {
    console.warn(`[vibe-bridge] ${message}`, detail ?? "");
  } catch {
    // ignore
  }
}

function sanitizeError(error, directory = "") {
  let text = error && typeof error.message === "string" ? error.message : String(error);
  if (directory) text = text.split(directory).join("<project>");
  return text.replace(/\s+/g, " ").trim().slice(0, 240);
}

/**
 * Platform default python launcher candidates. Windows normally has no
 * `python3` executable (only the `python` / `py` launchers; the Microsoft Store
 * `python3.exe` alias stub exits 9009 instead of running Python), so a
 * hard-coded `python3` makes every hook degrade on Windows even when Python is
 * installed. `VIBE_KERNEL_PYTHON` is read per call in `spawnCli`, so an
 * explicit override always wins over this list and over the probe cache.
 */
function pythonCandidates() {
  return process.platform === "win32" ? ["python", "py", "python3"] : ["python3", "python"];
}
const PYTHON_CANDIDATES = pythonCandidates();
let pythonLauncher = null; // first candidate that actually started a process
// cmd.exe reports "command not found" as 9009; the Microsoft Store `python3`
// alias stub surfaces this instead of failing to spawn.
const WINDOWS_STORE_ALIAS_EXIT = 9009;

/**
 * One launch attempt. Resolves null only when the process could not start at
 * all (ENOENT / spawn error); a non-zero exit still resolves with `out`.
 */
function spawnOnce(python, modulePath, args, timeoutMs = CLI_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(python, ["-m", modulePath, ...args], {
        cwd: RUNTIME_DIR,
        // The core CLI prints UTF-8 JSON / plain text. Without these, Windows
        // Python falls back to the ANSI code page (e.g. gbk) for pipes, which
        // corrupts the plain-text `snapshot-task-zone` channel.
        env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
      });
    } catch {
      return resolve(null);
    }
    let out = "";
    let err = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.stdout?.on("data", (d) => (out += d));
    child.stderr?.on("data", (d) => {
      if (DEBUG) err = (err + d).slice(-2000);
    });
    // `error` may be followed by `close`; the first outcome wins.
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (DEBUG && code !== 0) debugWarn(`core exit=${code}`, { modulePath, args, stderr: err.trim() });
      finish({ out, code });
    });
  });
}

/**
 * Run a CLI module as argv-array subprocess. Never throws.
 * Returns { out, code } or null when the CLI cannot run at all.
 * Exit code is NOT a gate: protocol rejections (2/3/4) still carry structured
 * JSON on stdout, and callers decide what a non-zero code means.
 *
 * The launcher is probed on first use and cached, so the candidate loop costs
 * nothing on the hot path.
 */
async function spawnCli(modulePath, args, timeoutMs = CLI_TIMEOUT_MS) {
  if (!RUNTIME_DIR) return null;
  // Re-read the override on every call: it must beat the probe cache (tests
  // swap it, and a user can repair a broken launcher without a restart).
  const explicit = (process.env.VIBE_KERNEL_PYTHON || "").trim();
  const candidates = explicit
    ? [explicit]
    : pythonLauncher
      ? [pythonLauncher]
      : PYTHON_CANDIDATES;
  for (const python of candidates) {
    const result = await spawnOnce(python, modulePath, args, timeoutMs);
    const storeStub =
      process.platform === "win32" &&
      result !== null &&
      result.code === WINDOWS_STORE_ALIAS_EXIT &&
      String(result.out).trim() === "";
    if (result !== null && !storeStub) {
      if (!explicit && !pythonLauncher) {
        pythonLauncher = python;
        debugWarn(`python launcher resolved: ${python}`);
      }
      return result;
    }
  }
  debugWarn("no usable python launcher", { candidates: PYTHON_CANDIDATES });
  return null;
}

/** JSON CLI call; null when unusable or stdout is not JSON (CLI truly unavailable). */
async function core(args, timeoutMs = CLI_TIMEOUT_MS) {
  const r = await spawnCli("runtime.core", args, timeoutMs);
  if (!r) return null;
  try {
    return JSON.parse(r.out);
  } catch {
    debugWarn("core returned non-JSON stdout", { args, tail: String(r.out).slice(-200) });
    return null;
  }
}

async function coreText(args) {
  const r = await spawnCli("runtime.core", args);
  if (!r || r.code !== 0 || typeof r.out !== "string" || r.out.trim() === "") return null;
  return r.out;
}

const snapshotCache = new Map();
function getCachedSnapshot(cwd, detail) {
  const key = `${cwd}|${detail}`;
  const entry = snapshotCache.get(key);
  if (!entry) return null;
  const ttl = detail === "full" ? SNAPSHOT_FULL_TTL_MS : SNAPSHOT_POINTER_TTL_MS;
  if (Date.now() - entry.at > ttl) {
    snapshotCache.delete(key);
    return null;
  }
  return entry.text;
}
const setCachedSnapshot = (cwd, detail, text) =>
  snapshotCache.set(`${cwd}|${detail}`, { text, at: Date.now() });

// Per-call metadata in args is not identity; fingerprint the semantic payload.
const FP_META_KEYS = new Set([
  "description", "title", "timeout", "workdir", "callID", "id", "sessionID",
]);

function fingerprintArgs(args) {
  if (typeof args === "string") return args;
  if (!args || typeof args !== "object") return "";
  if (typeof args.command === "string") return args.command;
  const picked = {};
  for (const key of Object.keys(args).sort()) if (!FP_META_KEYS.has(key)) picked[key] = args[key];
  try {
    return JSON.stringify(picked);
  } catch {
    return "<unserializable-args>";
  }
}

function hashFingerprint(tool, args, errors) {
  const h = createHash("sha256");
  h.update(String(tool ?? ""));
  h.update("\0");
  h.update(fingerprintArgs(args));
  // Failure mode (error lines) participates; the output body deliberately not.
  if (errors.length > 0) {
    h.update("\0");
    h.update(errors.join("\n"));
  }
  return h.digest("hex");
}

function exitCodeFromMetadata(metadata) {
  if (!metadata || typeof metadata !== "object") return null;
  for (const key of ["exitCode", "exit", "code", "status"]) {
    const v = metadata[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  }
  return null;
}

function extractExitCode(output) {
  if (typeof output !== "string" || output === "") return null;
  const m = output.match(/(?:exit[ _]?(?:code|status)?[=:]|\brc=)\s*(-?\d+)/i);
  return m ? Number(m[1]) : null;
}

// Strict failure markers: high precision, no bare "error"/"failed" substring.
const FAILURE_MARKERS = [
  /^\s*Traceback \(most recent call last\):/m,
  /^\s*(?:npm|pnpm|yarn) ERR!/m,
  /\bELIFECYCLE\b/,
  /^\s*BUILD FAILURE\b/m,
  /\bcommand not found\b/,
  /^\s*(?:fatal|panic):/m,
  /^\s*(?:FAILED|FAIL)\b.*\b(?:test|tests|assert|assertion)/im,
  /^\s*(?:ERROR|Error|error):/m,
  /^\s*(?:SyntaxError|TypeError|ReferenceError|ImportError|ModuleNotFoundError)\b/m,
  /\berror\[E\d+\]/,
  /^\s*Failed to\b/m,
  // Non-zero count only: a green run printing "0 failed" is not a failure.
  /\b[1-9]\d* (?:failed|errors?)\b/,
];

function extractErrors(output) {
  if (typeof output !== "string" || output === "") return [];
  const errs = [];
  for (const line of output.split("\n")) {
    if (line.length < 400 && FAILURE_MARKERS.some((re) => re.test(line))) {
      errs.push(line.trim().slice(0, 200));
      if (errs.length >= 5) break;
    }
  }
  return errs;
}

function isInspectionCommand(args) {
  return isReadOnlyShellCommand(typeof args === "string" ? args : args?.command);
}

function extractFilesModified(_tool, args) {
  if (!args || typeof args !== "object") return [];
  const p = args.filePath || args.path || args.file;
  return typeof p === "string" && p ? [p] : [];
}

/**
 * Build an ExecResult with real fields. ok=false requires a non-zero host exit
 * status or a strict failure marker in non-inspection output. Inspection
 * commands use exit status as a query result, not an execution verdict.
 */
function buildExecResult(hookInput, hookOutput) {
  const output = hookOutput?.output;
  const tool = canonicalToolID(hookInput?.tool || "");
  const metaExit = exitCodeFromMetadata(hookOutput?.metadata);
  const inspection = tool === "bash" && isInspectionCommand(hookInput?.args);
  const exitCode = metaExit ?? (inspection ? null : extractExitCode(output)) ?? 0;
  const errors = inspection ? [] : extractErrors(output);
  // Host exit status is authoritative: exit 0 wins over failure-looking text.
  const failed = metaExit !== null
    ? exitCode !== 0 && !inspection
    : (exitCode !== 0 && !inspection) || errors.length > 0;
  return {
    exec_id: `hook:${hookInput?.callID || Date.now()}`,
    ok: !failed,
    exit_code: exitCode,
    fingerprint: hashFingerprint(tool, hookInput?.args, errors),
    files_modified: extractFilesModified(tool, hookInput?.args),
    errors,
  };
}

const REF_SUFFIX_RE = /\.[A-Za-z0-9]{1,8}$/;
const REF_STEP_RE = /^(?:step\s+\d+|s\d{1,2})$/i;
// POSIX `/abs` and Windows `D:\abs` / `D:/abs` / `\\server\share` all fail
// core's `Path.is_absolute()` gate; catching them here keeps the pre-check
// honest instead of spending a spawn on a request core will reject.
const REF_ABSOLUTE_RE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

function looksVerifiable(item) {
  const text = String(item || "").trim();
  if (!text) return false;
  if (/^(?:path|user|sym|fn):/i.test(text)) return true;
  if (REF_STEP_RE.test(text)) return true;
  if (REF_ABSOLUTE_RE.test(text)) return false;
  if (text.includes("/") || text.includes("\\") || REF_SUFFIX_RE.test(text)) return true;
  return false;
}

function normalizeChecklist(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const stage = typeof raw.stage === "string" ? raw.stage : "";
  const strings = (value) =>
    Array.isArray(value) ? value.filter((x) => typeof x === "string" && x.trim() !== "") : [];
  const refs = strings(raw.referenced_outputs);
  const checks = strings(raw.checked_items);
  if (!stage || checks.length === 0 || refs.length === 0) return null;
  if (!refs.some(looksVerifiable)) return null;
  return { stage, referenced_outputs: refs, checked_items: checks };
}

function toolTitle(rec) {
  if (typeof rec.from === "string" && typeof rec.to === "string") return `vibe ${rec.from}→${rec.to}`;
  if (typeof rec.phase === "string") return `vibe ${rec.phase}`;
  if (typeof rec.code === "string") return `vibe ${rec.code}`;
  return "vibe state";
}

/** Host tool contract requires `{title, output: string, metadata}`. */
function toolResult(record) {
  const rec =
    record && typeof record === "object" && !Array.isArray(record)
      ? record
      : { ok: false, code: "BRIDGE_CLI_UNAVAILABLE" };
  return { title: toolTitle(rec), output: JSON.stringify(rec, null, 2), metadata: rec };
}

export const VibeBridgePlugin = async (input) => {
  emitBootDiagnostic();
  const directory = input?.directory || process.cwd();
  const cwd = input?.worktree || directory;
  let injectionLogFailureAt = 0;
  const injectionLog = createInjectionLogger({
    env: process.env,
    onFailure: (error) => {
      const now = Date.now();
      if (now - injectionLogFailureAt < 5 * 60 * 1000) return;
      injectionLogFailureAt = now;
      try {
        console.warn(
          "[vibe-bridge] prompt-injection log failed:",
          sanitizeError(error, directory),
        );
      } catch {
        // Diagnostics must not break a request.
      }
    },
  });
  const safeRecord = (fn) => (...args) => {
    try {
      fn(...args);
    } catch {
      // Best-effort: archive logging must never block hooks.
    }
  };
  function recordInjection(hookInput, fields) {
    try {
      injectionLog.record({
        sessionID: hookInput?.sessionID,
        model: hookInput?.model,
        project: directory,
        ...fields,
      });
    } catch {
      // record() is non-throwing; belt-and-braces.
    }
  }
  /** Record the user's own non-synthetic message text (category user_input). */
  const recordUserInput = safeRecord((hookInput, hookOutput) => {
    const parts = Array.isArray(hookOutput?.parts) ? hookOutput.parts : [];
    const content = parts
      .filter(
        (part) =>
          part &&
          part.type === "text" &&
          typeof part.text === "string" &&
          part.synthetic !== true &&
          part.ignored !== true,
      )
      .map((part) => part.text)
      .join("\n\n")
      .trim();
    if (!content) return;
    const message = hookOutput?.message;
    injectionLog.record({
      sessionID: hookInput?.sessionID || message?.sessionID,
      messageID: hookInput?.messageID || message?.id,
      model: hookInput?.model || message?.model,
      project: directory,
      event: USER_INPUT_EVENT,
      category: CATEGORY_USER_INPUT,
      hook: "chat.message",
      kind: "user_input",
      trigger: "user_message",
      target: "user_message",
      content,
    });
  });
  const lastSystemPrompt = new Map();
  const recordSystemPrompt = safeRecord((hookInput, hookOutput) => {
    const values = Array.isArray(hookOutput?.system)
      ? hookOutput.system
      : typeof hookOutput?.system === "string"
        ? [hookOutput.system]
        : [];
    const content = values
      .filter((item) => typeof item === "string" && item.trim() !== "")
      .join("\n\n")
      .trim();
    if (!content) return;
    const key = hookInput?.sessionID || "__unknown__";
    const hash = createHash("sha256").update(content).digest("hex");
    if (lastSystemPrompt.get(key) === hash) return;
    lastSystemPrompt.set(key, hash);
    if (lastSystemPrompt.size > 500) lastSystemPrompt.clear();
    injectionLog.record({
      sessionID: hookInput?.sessionID,
      model: hookInput?.model,
      project: directory,
      event: SYSTEM_PROMPT_EVENT,
      category: CATEGORY_CONTEXT,
      hook: "experimental.chat.system.transform",
      kind: "system_prompt",
      trigger: "session_start",
      target: "system",
      content,
    });
  });
  const recordToolCall = safeRecord((hookInput, hookOutput) => {
    const name = String(hookInput?.tool || "");
    if (!name) return;
    const lower = name.toLowerCase();
    let category = CATEGORY_TOOL;
    let event = TOOL_CALL_EVENT;
    if (isMcpToolName(name)) {
      category = CATEGORY_MCP;
      event = MCP_CALL_EVENT;
    } else if (lower === "skill" || lower === "skills") {
      category = CATEGORY_SKILL;
      event = SKILL_CALL_EVENT;
    }
    const args = safeJsonText(hookInput?.args ?? null, 8000);
    const output =
      typeof hookOutput?.output === "string"
        ? clipText(hookOutput.output, 8000)
        : safeJsonText(hookOutput?.output ?? "", 8000);
    const title = clipText(hookOutput?.title || "", 500);
    const lines = [`tool: ${name}`, `args: ${args}`];
    if (title) lines.push(`title: ${title}`);
    if (output) lines.push(`result: ${output}`);
    injectionLog.record({
      sessionID: hookInput?.sessionID,
      project: directory,
      event,
      category,
      hook: "tool.execute.after",
      kind: category,
      trigger: "tool_call",
      target: category,
      content: lines.join("\n"),
    });
  });
  function injectionDiagnostic() {
    try {
      const stats = injectionLog.stats();
      return {
        enabled: injectionLog.enabled,
        base_path: String(injectionLog.basePath || "")
          .split(directory)
          .join("<project>")
          .replace(os.homedir(), "~"),
        pending: stats.pending,
        dropped: stats.dropped,
        sequence: stats.sequence,
        failed: stats.failed,
        last_error: stats.lastError ? sanitizeError(stats.lastError, directory) : null,
      };
    } catch {
      return null;
    }
  }
  const pendingInject = new Map();
  function markPending(sid, mode) {
    if (!sid) return;
    const now = Date.now();
    for (const [k, v] of pendingInject) if (now - v.at > PENDING_TTL_MS) pendingInject.delete(k);
    pendingInject.set(sid, { mode, at: now });
  }
  function popPending(sid) {
    const v = pendingInject.get(sid);
    if (v) pendingInject.delete(sid);
    return v || null;
  }
  async function taskZoneText(detail) {
    const d = detail || "full";
    const cached = getCachedSnapshot(cwd, d);
    if (cached != null) return cached;
    const text = await coreText(["snapshot-task-zone", "--cwd", cwd, "--detail", d]);
    if (typeof text === "string" && text.trim() !== "") {
      setCachedSnapshot(cwd, d, text);
      return text;
    }
    return null;
  }
  let pointerWarmInFlight = false;
  let pointerWarmAt = 0;
  function warmPointer() {
    if (pointerWarmInFlight || getCachedSnapshot(cwd, "pointer")) return;
    if (Date.now() - pointerWarmAt < SNAPSHOT_POINTER_TTL_MS) return;
    pointerWarmInFlight = true;
    pointerWarmAt = Date.now();
    void taskZoneText("pointer")
      .catch(() => {})
      .finally(() => {
        pointerWarmInFlight = false;
      });
  }
  function wrapInject(text, kind) {
    if (typeof text !== "string" || text.trim() === "") return null;
    const tag = kind === "full" ? "VC checkpoint (full)" : "VC checkpoint (pointer)";
    return `<!-- ${tag} -->\n${text}\n<!-- /${tag} -->`;
  }
  function injectPhaseText(hookOutput, field, kind, trigger, hookInput, content) {
    const wrapped = wrapInject(content, kind);
    if (!wrapped || !hookOutput?.[field]) return false;
    hookOutput[field].push(wrapped);
    recordInjection(hookInput, {
      hook: field === "system" ? "experimental.chat.system.transform" : "experimental.session.compacting",
      kind: kind === "full" ? "checkpoint_full" : "checkpoint_pointer",
      trigger,
      target: field === "system" ? "system" : "compaction_context",
      content: wrapped,
    });
    return true;
  }
  return {
    event: async ({ event } = {}) => {
      if (!event || DISABLED) return;
      try {
        if (event.type === "session.created") {
          const rec = await core(["load-checkpoint", "--cwd", cwd]);
          if (rec && (rec.mode === "resume" || rec.mode === "resume_degraded")) markPending(event.properties?.info?.id, "resume");
        } else if (event.type === "session.compacted") {
          markPending(event.properties?.sessionID, "compacted");
        }
      } catch {
        // best-effort
      }
    },
    "chat.message": async (hookInput, hookOutput) => {
      if (!DISABLED) recordUserInput(hookInput, hookOutput);
    },
    "tool.execute.after": async (hookInput, hookOutput) => {
      if (DISABLED) return;
      recordToolCall(hookInput, hookOutput);
      if (!hookInput || !EXEC_CLASS_TOOLS.has(canonicalToolID(hookInput.tool))) return;
      try {
        const result = buildExecResult(hookInput, hookOutput);
        await core(["feed-exec", "--cwd", cwd, "--result", JSON.stringify(result)]);
      } catch {
        // best-effort
      }
    },
    "tool.execute.before": async (hookInput, _hookOutput) => {
      if (DISABLED) return;
      const tool = String(hookInput?.tool || "").toLowerCase();
      if (DENY_TOOLS.has(tool)) {
        throw new Error(
          `[SCOPE_DENIED] tool '${tool}' 在 VIBE_BRIDGE_DENY_TOOLS 中\n[next] 从环境变量移除该工具名，或改用宿主权限配置`,
        );
      }
    },
    "experimental.session.compacting": async (hookInput, hookOutput) => {
      if (DISABLED) return;
      try {
        const text = await taskZoneText("full");
        if (hookOutput?.context && typeof hookOutput.context.push === "function") injectPhaseText(hookOutput, "context", "full", "compaction", hookInput, text);
      } catch {
        // injection failure must not block compaction
      }
    },
    "experimental.compaction.autocontinue": async (_hookInput, hookOutput) => {
      if (DISABLED) return;
      try {
        if (hookOutput && typeof hookOutput === "object") hookOutput.enabled = true;
      } catch {
        // best-effort
      }
    },
    "experimental.chat.system.transform": async (hookInput, hookOutput) => {
      if (DISABLED) return;
      recordSystemPrompt(hookInput, hookOutput);
      try {
        const sid = hookInput?.sessionID;
        const pending = sid ? popPending(sid) : null;
        if (pending) {
          // Resume / post-compaction: bypass cache freshness and inject full zone.
          snapshotCache.delete(`${cwd}|full`);
          const text = await taskZoneText("full");
          if (injectPhaseText(hookOutput, "system", "full", pending.mode, hookInput, text)) return;
        }
        const cachedPtr = getCachedSnapshot(cwd, "pointer");
        if (cachedPtr) {
          injectPhaseText(hookOutput, "system", "pointer", "hot_pointer", hookInput, cachedPtr);
        } else {
          warmPointer();
        }
      } catch {
        // injection failure silent (design §6)
      }
    },
    tool: {
      vc_transition: tool({
        description:
          "Vibe Kernel 状态转换（唯一 mutation 入口）。在阶段出口调用，必须传 stage + 非空 referenced_outputs（至少一项可机械验证的引用）+ 非空 checked_items，否则插件侧直接拒绝（CHECKLIST_INVALID，不浪费 spawn）。合法转移见 engine/transition.md 转移表（如 S0→S1、S1→S2、S2→S3/S4、S4→S5/S7/S8、S8→S9、S9→S10、S12→S13；`to` 也接受 PAUSE/RESUME）。非法转移返回 STATE_ILLEGAL_TRANSITION。S4 出口必须传 level（0-4）记录复杂度分级。",
        args: {
          to: tool.schema.string().describe("目标阶段（S0–S14 / PAUSE / RESUME）"),
          loop: tool.schema.number().optional().describe("Loop 计数（回退边自动 +1；调用方不传则沿用）"),
          level: tool.schema.number().optional().describe("复杂度等级 0-4；S4 出口必须写入"),
          stage: tool.schema.string().describe("当前阶段码，必须等于状态里的当前阶段"),
          referenced_outputs: tool.schema
            .array(tool.schema.string())
            .describe("本阶段引用的产出（文件路径/行号/ref），至少一项可机械验证"),
          checked_items: tool.schema.array(tool.schema.string()).describe("出口条件逐项勾选证据"),
          expected_rev: tool.schema.number().optional().describe("乐观并发：当前 rev（不匹配则拒绝）"),
          force: tool.schema.boolean().optional().describe("强制转移（须传 reason；仅限升级到 S14 等场景）"),
          reason: tool.schema.string().optional().describe("force 时的原因"),
        },
        async execute(args, _ctx) {
          const argv = ["transition", "--cwd", cwd, "--to", args.to];
          if (args.loop != null) argv.push("--loop", String(args.loop));
          if (args.level != null) argv.push("--level", String(args.level));
          if (args.expected_rev != null) argv.push("--rev", String(args.expected_rev));
          const checklist = normalizeChecklist({
            stage: args.stage,
            referenced_outputs: args.referenced_outputs,
            checked_items: args.checked_items,
          });
          if (!checklist) {
            return toolResult({
              ok: false,
              code: "CHECKLIST_INVALID",
              next: "exit_checklist 需 stage 码 + 非空 checked_items + 非空 referenced_outputs（至少一项可机械验证的引用）；补齐后再调",
            });
          }
          argv.push("--checklist", JSON.stringify(checklist));
          if (args.force) argv.push("--force");
          if (args.reason) argv.push("--reason", args.reason);
          const rec = await core(argv, TRANSITION_TIMEOUT_MS);
          return toolResult(
            rec ?? {
              ok: false,
              code: "BRIDGE_CLI_UNAVAILABLE",
              next: "检查 Python 启动器（Windows: python / py）与 VIBE_KERNEL_HOME；本请求按 Phase 0（LLM 手动驱动）继续",
            },
          );
        },
      }),
      vc_state: tool({
        description: "查询 Vibe Kernel 当前状态快照（只读，不产生 mutation）。",
        args: {},
        async execute(_args, _ctx) {
          const rec = await core(["get-state", "--cwd", cwd]);
          const injection = injectionDiagnostic();
          if (!rec) {
            return toolResult({
              ok: false,
              code: "BRIDGE_CLI_UNAVAILABLE",
              next: "检查 Python 启动器（Windows: python/py）与 VIBE_KERNEL_HOME",
              injection_log: injection,
            });
          }
          return toolResult({ ...rec, injection_log: injection });
        },
      }),
    },
  };
};

export default VibeBridgePlugin;
