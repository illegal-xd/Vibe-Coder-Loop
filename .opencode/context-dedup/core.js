/**
 * Host-neutral deduplication core: receives normalized tool records and returns
 * prune decisions plus aggregate statistics. Safety policy: only whitelisted
 * tools, successful completed non-empty non-placeholder outputs, failed shell
 * calls excluded, and pruning only when a newer call has identical tool,
 * canonical arguments, environment and byte-identical output (or a covering
 * read window with no intervening mutation). Protection rules and call-id
 * reference guards are enforced through the shared helpers below.
 */

export const PRUNE_MARKER = "[vibe-context-dedup]";

export const DEFAULT_PLACEHOLDER =
  `${PRUNE_MARKER} Duplicate tool result omitted; ` +
  "an identical newer result is retained later in the conversation.";

export const DEFAULT_READ_ONLY_TOOLS = Object.freeze(["read", "grep", "glob"]);

/** Tools that cannot modify the workspace; shared with Supersede Writes and window collapse. */
export const DEFAULT_BARRIER_EXEMPT_TOOLS = Object.freeze([
  "todowrite",
  "question",
  "webfetch",
  "websearch",
  "list",
]);

const NON_FILE_MUTATION_TOOLS = new Set([
  ...DEFAULT_READ_ONLY_TOOLS,
  ...DEFAULT_BARRIER_EXEMPT_TOOLS,
]);

export const DEFAULT_DEDUP_TOOLS = Object.freeze([...DEFAULT_READ_ONLY_TOOLS]);
export const DEFAULT_SHELL_TOOLS = Object.freeze(["bash"]);

export const DEFAULT_MUTATION_TOOLS = Object.freeze([
  "bash",
  "edit",
  "write",
  "patch",
  "multiedit",
  "apply_patch",
  "task",
  "skill",
  "webfetch",
  "websearch",
  "todowrite",
  "question",
]);

export const DEFAULT_WRITE_TOOLS = Object.freeze([
  "write",
  "edit",
  "multiedit",
  "patch",
  "apply_patch",
]);

/** Host tool-name aliases mapped onto the canonical built-in names. */
export const TOOL_ALIASES = Object.freeze({
  read_file: "read",
  readFile: "read",
  Read: "read",
  write_file: "write",
  writeFile: "write",
  Write: "write",
  edit_file: "edit",
  editFile: "edit",
  Edit: "edit",
  shell: "bash",
  Bash: "bash",
  run_command: "bash",
  search_files: "grep",
  Grep: "grep",
  find_files: "glob",
  Glob: "glob",
});

/** Map a host tool name onto the canonical built-in name (own-property lookup only). */
export function canonicalToolID(toolID) {
  if (typeof toolID !== "string" || toolID.length === 0) return "";
  return Object.hasOwn(TOOL_ALIASES, toolID) ? TOOL_ALIASES[toolID] : toolID;
}

export const TOKEN_COUNTING = "estimate_heuristic_v1";
export const DEDUP_RULES_REVISION = "2026-11-12.3";

const PATH_KEYS = new Set(["filePath", "path", "cwd", "directory", "dir", "root", "worktree"]);
const NON_SEMANTIC_ARGS = Object.freeze({ bash: Object.freeze(["description"]) });
const textEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
// Buffer.byteLength computes UTF-8 length without allocating a Uint8Array.
const nodeByteLength =
  typeof Buffer === "function" && typeof Buffer.byteLength === "function"
    ? (text) => Buffer.byteLength(text, "utf8")
    : null;

export function createStats() {
  return {
    enabled: true,
    preview: false,
    recordsTotal: 0,
    candidateCount: 0,
    eligibleCount: 0,
    duplicateGroupCount: 0,
    duplicateCandidateCount: 0,
    uniqueSignatureCount: 0,
    sameSignatureDifferentOutputCount: 0,
    sameSignatureDifferentOutputGroups: 0,
    readWindowCandidateCount: 0,
    readWindowCollapseCount: 0,
    repeatedTargets: [],
    markedCount: 0,
    plannedPruneCount: 0,
    wouldPruneCount: 0,
    prunedCount: 0,
    skippedReasons: {},
    tokenSavingsEstimated: 0,
    tokenSavingsEstimatedIfApplied: 0,
    tokenCounting: TOKEN_COUNTING,
    actualTokenSavings: null,
    outputBytesRemovedActual: 0,
    durationMs: null,
    changed: false,
  };
}

export function isPrunedOutput(output) {
  return typeof output === "string" && output.startsWith(PRUNE_MARKER);
}

// ASCII ~4 chars/token, non-ASCII ~1 token/code point.
const ASCII_WEIGHT = 0.25;
const NON_ASCII_WEIGHT = 1;
const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;
const LOW_SURROGATE_START = 0xdc00;
const LOW_SURROGATE_END = 0xdfff;

const isHighSurrogate = (code) => code >= HIGH_SURROGATE_START && code <= HIGH_SURROGATE_END;
const isLowSurrogate = (code) => code >= LOW_SURROGATE_START && code <= LOW_SURROGATE_END;

/** Weighted, unrounded token estimate units; UTF-16 iteration avoids string-iterator allocation. */
export function textTokenUnits(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let units = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      units += ASCII_WEIGHT;
      continue;
    }
    if (isHighSurrogate(code) && isLowSurrogate(text.charCodeAt(index + 1))) index += 1;
    units += NON_ASCII_WEIGHT;
  }
  return units;
}

export function countCodePoints(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (isHighSurrogate(text.charCodeAt(index)) && isLowSurrogate(text.charCodeAt(index + 1))) index += 1;
    count += 1;
  }
  return count;
}

/** Conservative estimate (not a tokenizer): ASCII ~4 chars/token, non-ASCII ~1 char/token. */
export function estimateTokens(text) {
  return typeof text === "string" && text.length > 0 ? Math.ceil(textTokenUnits(text)) : 0;
}

export function byteLength(text) {
  if (typeof text !== "string") return 0;
  if (nodeByteLength) return nodeByteLength(text);
  if (textEncoder) return textEncoder.encode(text).length;
  return text.length;
}

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Lexical path normalization; never resolves symlinks or guesses case. */
export function normalizePath(value, base) {
  if (typeof value !== "string" || value.length === 0) return value;
  let pathText = value.replace(/\\/g, "/");
  const unc = pathText.startsWith("//");
  const driveMatch = /^([A-Za-z]:)(?:\/|$)/.exec(pathText);
  const drive = driveMatch ? driveMatch[1] : "";
  if (drive) pathText = pathText.slice(drive.length);
  if (!pathText.startsWith("/") && typeof base === "string" && base.length > 0) {
    pathText = `${base.replace(/\\/g, "/").replace(/\/+$/, "")}/${pathText}`;
  }
  const absolute = pathText.startsWith("/");
  const out = [];
  for (const segment of pathText.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
    } else {
      out.push(segment);
    }
  }
  const joined = out.join("/");
  if (drive) return `${drive}/${joined}`;
  if (unc) return `//${joined}`;
  return absolute ? `/${joined}` : joined || ".";
}

const REGEXP_SPECIALS = /[.*+?^${}()|[\]\\]/;
const escapeRegExpChar = (character) =>
  REGEXP_SPECIALS.test(character) ? `\\${character}` : character;

// Bounded regex cache: protection checks run repeatedly against the same
// configured glob patterns.
const globRegexCache = new Map();

function compileGlob(glob) {
  if (globRegexCache.has(glob)) return globRegexCache.get(glob);
  let source = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === "*") {
      if (glob[index + 1] === "*") {
        if (glob[index + 2] === "/") {
          source += "(?:.*/)?";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }
    source += character === "?" ? "[^/]" : escapeRegExpChar(character);
  }
  let compiled = null;
  try {
    compiled = new RegExp(`${source}$`);
  } catch {
    compiled = null;
  }
  if (globRegexCache.size >= 256) globRegexCache.clear();
  globRegexCache.set(glob, compiled);
  return compiled;
}

/** Shell-style glob matching (`**`, `*`, `?`); invalid patterns fail closed. */
export function matchesGlob(inputPath, pattern) {
  if (typeof inputPath !== "string" || typeof pattern !== "string" || pattern.length === 0) return false;
  const compiled = compileGlob(pattern.replace(/\\/g, "/"));
  return compiled !== null && compiled.test(inputPath.replace(/\\/g, "/"));
}

export const PATH_ARGUMENT_KEYS = Object.freeze([
  "filePath",
  "path",
  "file",
  "filename",
  "fileName",
]);

const PATCH_PATH_PATTERN = /^\*\*\* (?:Add|Delete|Update) File: (.+)$/gm;

function collectPathArgs(target, value) {
  if (!isPlainObject(value)) return;
  for (const key of PATH_ARGUMENT_KEYS) {
    const raw = value[key];
    if (typeof raw === "string" && raw.trim().length > 0) target.push(raw.trim());
  }
}

/** Every structured file path a record names (direct, multiedit edits[], apply_patch, V2 toolCalls). */
export function recordFilePaths(record) {
  const paths = [];
  const args = record && isPlainObject(record.args) ? record.args : null;
  if (args) {
    collectPathArgs(paths, args);
    if (Array.isArray(args.edits)) for (const edit of args.edits) collectPathArgs(paths, edit);
    if (
      typeof args.patchText === "string" &&
      (record.tool === "apply_patch" || record.tool === "patch")
    ) {
      const pattern = new RegExp(PATCH_PATH_PATTERN.source, "gm");
      let match = pattern.exec(args.patchText);
      while (match !== null) {
        const value = match[1].trim();
        if (value.length > 0) paths.push(value);
        match = pattern.exec(args.patchText);
      }
    }
  }
  const metadata = record && isPlainObject(record.metadata) ? record.metadata : null;
  if (metadata && Array.isArray(metadata.toolCalls)) {
    for (const call of metadata.toolCalls) if (isPlainObject(call)) collectPathArgs(paths, call.input);
  }
  return [...new Set(paths)];
}

function isToolNameProtected(tool, patterns) {
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.length === 0) continue;
    if (pattern === tool) return true;
    if (/[*?]/.test(pattern) && matchesGlob(tool, pattern)) return true;
  }
  return false;
}

/** Shared protection guard; returns the skip-reason key or "" when prunable. */
export function protectedReason(record, options = {}) {
  if (!record || typeof record !== "object") return "";
  const tool = typeof record.tool === "string" ? record.tool : "";
  const protectedTools = Array.isArray(options.protectedTools) ? options.protectedTools : [];
  const toolProtected = (name) =>
    typeof name === "string" && protectedTools.length > 0 && isToolNameProtected(name, protectedTools);
  if (tool && toolProtected(tool)) return "protected_tool";
  const metadata = isPlainObject(record.metadata) ? record.metadata : null;
  if (protectedTools.length > 0 && metadata && Array.isArray(metadata.toolCalls)) {
    for (const call of metadata.toolCalls) if (isPlainObject(call) && toolProtected(call.tool)) return "protected_tool";
  }
  const patterns = Array.isArray(options.protectedFilePatterns) ? options.protectedFilePatterns : [];
  if (patterns.length === 0) return "";
  const paths = recordFilePaths(record);
  if (paths.length === 0) return "";
  const cwd =
    record.env && typeof record.env.cwd === "string" && record.env.cwd.length > 0 ? record.env.cwd : "";
  const normalizedCwd = cwd ? normalizePath(cwd, null) : "";
  const cwdPrefix = normalizedCwd ? `${normalizedCwd.replace(/\/+$/, "")}/` : "";
  for (const rawPath of paths) {
    const resolved = cwd ? normalizePath(rawPath, cwd) : rawPath;
    const candidates = [rawPath, resolved];
    if (cwdPrefix && resolved.startsWith(cwdPrefix)) candidates.push(resolved.slice(cwdPrefix.length));
    for (const pattern of patterns) if (candidates.some((candidate) => matchesGlob(candidate, pattern))) return "protected_path";
  }
  return "";
}

function canonicalize(value, key, cwd, seen = new WeakSet()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string") return PATH_KEYS.has(key) ? normalizePath(value, cwd) : value;
  if (type === "number") return Number.isFinite(value) ? value : String(value);
  if (type === "boolean") return value;
  if (type === "undefined") return undefined;
  if (Array.isArray(value) || isPlainObject(value)) {
    if (seen.has(value)) throw new Error("circular tool arguments");
    seen.add(value);
    const result = Array.isArray(value)
      ? value.map((item) => canonicalize(item, key, cwd, seen) ?? null)
      : Object.keys(value)
          .sort()
          .reduce((out, childKey) => {
            if (value[childKey] === undefined) return out;
            const normalized = canonicalize(value[childKey], childKey, cwd, seen);
            if (normalized !== undefined) out[childKey] = normalized;
            return out;
          }, Object.create(null));
    seen.delete(value);
    return result;
  }
  return String(value);
}

export function buildOperationSignature(record) {
  const env = record.env ?? {};
  const cwd = typeof env.cwd === "string" ? env.cwd : "";
  const root = typeof env.root === "string" ? env.root : "";
  const args = canonicalize(record.args, "", cwd) ?? {};
  const ignoredArgs = NON_SEMANTIC_ARGS[record.tool];
  if (ignoredArgs && isPlainObject(args)) for (const key of ignoredArgs) delete args[key];
  const argCwd =
    isPlainObject(record.args) && typeof record.args.cwd === "string"
      ? normalizePath(record.args.cwd, cwd)
      : "";
  return [
    record.tool,
    JSON.stringify(args),
    normalizePath(cwd, null),
    normalizePath(root, null),
    argCwd,
  ].join("\u0000");
}

/** True when any order in the sorted array falls strictly inside (lower, upper) — O(log n). */
export function hasOrderInRange(sortedOrders, lowerExclusive, upperExclusive) {
  let low = 0;
  let high = sortedOrders.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sortedOrders[mid] <= lowerExclusive) low = mid + 1;
    else high = mid;
  }
  return low < sortedOrders.length && sortedOrders[low] < upperExclusive;
}

function normalizeOptions(config = {}) {
  const trimList = (value, fallback) =>
    (Array.isArray(value) ? value : fallback)
      .filter((tool) => typeof tool === "string" && tool.trim().length > 0)
      .map((tool) => tool.trim());
  const keepStrings = (value) =>
    Array.isArray(value)
      ? value.filter((item) => typeof item === "string" && item.trim().length > 0)
      : [];
  const collapse =
    config.collapseReadWindows ?? config.deduplication?.collapseReadWindows;
  return {
    enabled: config.enabled !== false,
    toolSet: new Set(trimList(config.tools, DEFAULT_DEDUP_TOOLS)),
    shellTools: new Set(trimList(config.shellTools, DEFAULT_SHELL_TOOLS)),
    placeholder: validPlaceholder(config.placeholder, DEFAULT_PLACEHOLDER),
    protectedTools: keepStrings(config.protectedTools),
    protectedFilePatterns: keepStrings(config.protectedFilePatterns),
    normalizeReadOutput:
      config.normalizeReadOutput === true || config.deduplication?.normalizeReadOutput === true,
    collapseReadWindows:
      collapse === undefined
        ? true
        : config.collapseReadWindows === true || config.deduplication?.collapseReadWindows === true,
  };
}

/**
 * The runtime's own EOF notice; OpenCode may append `</content>` or a
 * `<system-reminder>` block after it.
 */
const EOF_TOTAL_RE = /\(End of file - total (\d+) lines\)[ \t]*(?:\n?<\/content>[\s\S]*)?$/;

function eofTotalLines(output) {
  if (typeof output !== "string") return null;
  const match = output.trimEnd().match(EOF_TOTAL_RE);
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

/** Highest rendered line number in a read output; tail scan keeps this O(1). */
function maxLineNumberInOutput(output) {
  if (typeof output !== "string" || output.length === 0) return null;
  const tail = output.length > 200_000 ? output.slice(-200_000) : output;
  const re = /^[ \t]*(\d+): /gm;
  let max = null;
  let match = re.exec(tail);
  while (match !== null) {
    const numeric = Number(match[1]);
    if (Number.isFinite(numeric) && (max === null || numeric > max)) max = numeric;
    match = re.exec(tail);
  }
  return max;
}

function claimsPartialRead(record) {
  const metadata = isPlainObject(record.metadata) ? record.metadata : {};
  return (
    metadata.partial === true ||
    metadata.complete === false ||
    metadata.truncated === true ||
    (isPlainObject(metadata.display) && metadata.display.truncated === true)
  );
}

/** Line window covered by a `read` call, or null when it cannot be determined. */
function readWindowOf(record) {
  const args = record && isPlainObject(record.args) ? record.args : null;
  if (!args) return null;
  const rawStart = args.offset ?? args.line ?? args.startLine ?? args.from;
  let start = 1;
  if (rawStart !== undefined && rawStart !== null) {
    const numeric = Number(rawStart);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    start = numeric <= 1 ? 1 : numeric;
  }
  const rawLimit = args.limit ?? args.lines ?? args.count ?? args.maxLines;
  const actualEnd = maxLineNumberInOutput(record.output);
  let end;
  if (rawLimit !== undefined && rawLimit !== null) {
    const numeric = Number(rawLimit);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    end = start + numeric - 1;
  } else {
    end = eofTotalLines(record.output) ?? actualEnd;
    if (end === null) return null;
  }
  if (actualEnd !== null) end = Math.min(end, actualEnd);
  else if (claimsPartialRead(record)) return null;
  if (end < start) return null;
  return { start, end, rendered: actualEnd !== null };
}

function windowCovers(later, earlier) {
  return !!later && !!earlier && later.start <= earlier.start && later.end >= earlier.end;
}

/** Collapse windowed reads of the same file when a later read covers the earlier range. */
function collapseCoveredReads(records, eligible, stats, decisions, placeholderTokens) {
  const collapsedIds = new Set();
  const groups = new Map();
  for (const entry of eligible) {
    if (entry.record.tool !== "read") continue;
    const window = readWindowOf(entry.record);
    if (!window) continue;
    const key = targetKeyOf(entry.record);
    if (!key) continue;
    stats.readWindowCandidateCount += 1;
    const list = groups.get(key);
    if (list) list.push({ entry, window });
    else groups.set(key, [{ entry, window }]);
  }
  if (groups.size === 0) return collapsedIds;
  const mutationOrders = [];
  for (const record of records) {
    if (!record || !Number.isFinite(record.order)) continue;
    if (typeof record.tool !== "string" || NON_FILE_MUTATION_TOOLS.has(record.tool)) continue;
    mutationOrders.push(record.order);
  }
  mutationOrders.sort((left, right) => left - right);
  const decided = new Set(decisions.map((decision) => decision.id));
  for (const group of groups.values()) {
    group.sort((left, right) => left.entry.order - right.entry.order);
    for (let index = 0; index < group.length; index += 1) {
      const earlier = group[index];
      if (decided.has(earlier.entry.record.id)) continue;
      for (let next = index + 1; next < group.length; next += 1) {
        const later = group[next];
        if (!windowCovers(later.window, earlier.window)) continue;
        const sameWindow =
          later.window.start === earlier.window.start && later.window.end === earlier.window.end;
        if (sameWindow || !later.window.rendered || !earlier.window.rendered) if (earlier.entry.output !== later.entry.output) continue;
        if (hasOrderInRange(mutationOrders, earlier.entry.order, later.entry.order)) continue;
        const estimatedTokensSaved = keeperTokens(earlier.entry) - placeholderTokens;
        if (estimatedTokensSaved <= 0) break;
        decisions.push({
          id: earlier.entry.record.id,
          keeperId: later.entry.record.id,
          tool: earlier.entry.record.tool,
          order: earlier.entry.order,
          keeperOrder: later.entry.order,
          kind: "read_window_subsumed",
          estimatedTokensSaved,
        });
        decided.add(earlier.entry.record.id);
        collapsedIds.add(earlier.entry.record.id);
        stats.readWindowCollapseCount += 1;
        break;
      }
    }
  }
  return collapsedIds;
}

function keeperTokens(entry) {
  if (entry.estimatedTokens === undefined) entry.estimatedTokens = estimateTokens(entry.output);
  return entry.estimatedTokens;
}

/** Cheap same-target key (tool + first explicit path arg) for near-miss diagnostics. */
function targetKeyOf(record) {
  const args = record && isPlainObject(record.args) ? record.args : null;
  if (!args) return "";
  for (const key of PATH_ARGUMENT_KEYS) {
    const raw = args[key];
    if (typeof raw === "string" && raw.trim().length > 0) {
      const cwd = record.env && typeof record.env.cwd === "string" ? record.env.cwd : "";
      return `${record.tool}\u0000${normalizePath(raw.trim(), cwd)}`;
    }
  }
  return "";
}

export function increment(map, key, amount = 1) {
  if (!key || amount <= 0) return;
  map[key] = (map[key] ?? 0) + amount;
}

/** Pure deduplication rule engine. */
export function planDeduplication(records, config = {}) {
  config = config ?? {};
  const options = normalizeOptions(config);
  const stats = createStats();
  stats.enabled = options.enabled;
  const skip = (reason) => increment(stats.skippedReasons, reason);
  if (!Array.isArray(records)) {
    skip("invalid_input");
    return { decisions: [], stats };
  }
  stats.recordsTotal = records.length;
  if (!options.enabled) {
    increment(stats.skippedReasons, "disabled", records.length);
    return { decisions: [], stats };
  }
  const eligible = [];
  const seenIds = new Set();
  for (const record of records) {
    if (!record || typeof record !== "object") {
      skip("invalid_record");
      continue;
    }
    if (typeof record.id !== "string" || record.id.length === 0) {
      skip("invalid_call_id");
      continue;
    }
    if (typeof record.tool !== "string" || !options.toolSet.has(record.tool)) {
      skip("unsupported_tool");
      continue;
    }
    if (record.status !== "completed") {
      skip("not_completed");
      continue;
    }
    if (typeof record.output !== "string" || record.output.length === 0) {
      skip("empty_output");
      continue;
    }
    if (isPrunedOutput(record.output)) {
      skip("already_pruned");
      continue;
    }
    if (options.shellTools.has(record.tool) && hasFailureMetadata(record.metadata)) {
      skip("shell_failure");
      continue;
    }
    if (!isPlainObject(record.args)) {
      skip("invalid_args");
      continue;
    }
    if (!record.env || typeof record.env.cwd !== "string" || record.env.cwd.length === 0) {
      skip("missing_environment");
      continue;
    }
    if (!Number.isFinite(record.order)) {
      skip("invalid_order");
      continue;
    }
    if (seenIds.has(record.id)) {
      skip("duplicate_call_id");
      continue;
    }
    seenIds.add(record.id);
    const protectReason = protectedReason(record, options);
    if (protectReason) {
      skip(protectReason);
      continue;
    }
    let signature;
    try {
      signature = buildOperationSignature(record);
    } catch {
      skip("invalid_args");
      continue;
    }
    // Token estimation is deferred until a record is inside a duplicate group.
    eligible.push({
      record,
      signature,
      output: record.output,
      order: record.order,
      estimatedTokens: undefined,
    });
  }
  stats.candidateCount = eligible.length;
  stats.eligibleCount = eligible.length;
  const bySignature = new Map();
  for (const entry of eligible) {
    const group = bySignature.get(entry.signature);
    if (group) group.push(entry);
    else bySignature.set(entry.signature, [entry]);
  }
  const decisions = [];
  const uniqueEntries = [];
  const sameSignatureTargets = [];
  const placeholderTokens = estimateTokens(options.placeholder);
  const outputKey = (entry) =>
    options.normalizeReadOutput && entry.record?.tool === "read"
      ? normalizeReadOutput(entry.output)
      : entry.output;
  for (const signatureGroup of bySignature.values()) {
    if (signatureGroup.length === 1) {
      stats.uniqueSignatureCount += 1;
      uniqueEntries.push(signatureGroup[0]);
      continue;
    }
    const byOutput = new Map();
    for (const entry of signatureGroup) {
      const key = outputKey(entry);
      const group = byOutput.get(key);
      if (group) group.push(entry);
      else byOutput.set(key, [entry]);
    }
    if (byOutput.size > 1) stats.sameSignatureDifferentOutputGroups += 1;
    for (const outputGroup of byOutput.values()) {
      if (outputGroup.length < 2) {
        stats.sameSignatureDifferentOutputCount += outputGroup.length;
        increment(stats.skippedReasons, "same_signature_different_output", outputGroup.length);
        if (outputGroup.length > 0) {
          sameSignatureTargets.push({ entry: outputGroup[0], count: outputGroup.length });
        }
        continue;
      }
      stats.duplicateGroupCount += 1;
      stats.duplicateCandidateCount += outputGroup.length;
      outputGroup.sort((left, right) => left.order - right.order);
      let keeper = outputGroup[0];
      for (let index = 1; index < outputGroup.length; index += 1) {
        const next = outputGroup[index];
        const estimatedTokensSaved = keeperTokens(keeper) - placeholderTokens;
        if (estimatedTokensSaved <= 0) {
          skip("no_token_benefit");
          keeper = next;
          continue;
        }
        decisions.push({
          id: keeper.record.id,
          keeperId: next.record.id,
          tool: keeper.record.tool,
          order: keeper.record.order,
          keeperOrder: next.record.order,
          estimatedTokensSaved,
        });
        keeper = next;
      }
    }
  }
  const collapsedReadIds = options.collapseReadWindows
    ? collapseCoveredReads(records, eligible, stats, decisions, placeholderTokens)
    : new Set();
  decisions.sort((left, right) => left.order - right.order);
  stats.markedCount = decisions.length;
  const repeatedEntries = [];
  if (uniqueEntries.length > 0) {
    const byTarget = new Map();
    for (const entry of uniqueEntries) {
      if (collapsedReadIds.has(entry.record.id)) {
        skip("read_window_subsumed");
        continue;
      }
      const key = targetKeyOf(entry.record);
      if (!key) {
        skip("unique_signature");
        continue;
      }
      const group = byTarget.get(key);
      if (group) group.push(entry);
      else byTarget.set(key, [entry]);
    }
    for (const [key, group] of byTarget.entries()) {
      increment(
        stats.skippedReasons,
        group.length > 1 ? "same_target_args_changed" : "unique_signature",
        group.length,
      );
      if (group.length > 1) {
        repeatedEntries.push({ key, count: group.length, cwd: group[0]?.record?.env?.cwd ?? "" });
      }
    }
  }
  for (const item of sameSignatureTargets) {
    const key = targetKeyOf(item.entry.record);
    if (!key) continue;
    repeatedEntries.push({
      key,
      count: item.count,
      cwd: item.entry.record?.env?.cwd ?? "",
    });
  }
  if (repeatedEntries.length > 0) {
    const merged = new Map();
    for (const item of repeatedEntries) {
      const previous = merged.get(item.key);
      if (previous) previous.count += item.count;
      else merged.set(item.key, { count: item.count, cwd: item.cwd });
    }
    const repeated = [];
    for (const [key, info] of merged.entries()) {
      let target = key.slice(key.indexOf("\u0000") + 1);
      // Report project-relative paths so logs never embed the home directory.
      // Both sides go through `normalizePath` so a Windows cwd (`D:\repo`)
      // still matches the normalized target (`D:/repo/...`) instead of being
      // reported as external.
      const normalizedCwd = info.cwd ? normalizePath(info.cwd) : "";
      const prefix =
        normalizedCwd && normalizedCwd !== "." ? `${normalizedCwd.replace(/\/+$/, "")}/` : "";
      if (prefix && target.startsWith(prefix)) {
        target = target.slice(prefix.length);
      } else if (target.startsWith("/") || /^[A-Za-z]:\//.test(target)) {
        target = `<external>/${target.split("/").pop() || target}`;
      }
      repeated.push({ target, count: info.count });
    }
    repeated.sort((left, right) => right.count - left.count);
    stats.repeatedTargets = repeated.slice(0, 5);
  }
  stats.prunableCount = stats.duplicateCandidateCount + collapsedReadIds.size;
  stats.plannedPruneCount = decisions.length;
  stats.tokenSavingsEstimated = decisions.reduce(
    (total, decision) => total + decision.estimatedTokensSaved,
    0,
  );
  return { decisions, stats };
}

/** Unified completion outcome: completed status, no error, and no failure metadata. */
export function isConfirmedSuccess(record) {
  if (
    !record ||
    record.status !== "completed" ||
    (typeof record.error === "string" && record.error.trim().length > 0)
  ) {
    return false;
  }
  if (!hasFailureMetadata(record.metadata)) return true;
  return hasExplicitSuccessMetadata(record.metadata) && !hasHardFailureMetadata(record.metadata);
}

export function validPlaceholder(value, fallback) {
  return typeof value === "string" && value.startsWith(PRUNE_MARKER) ? value : fallback;
}

const FAILURE_STATUSES = new Set(["error", "failed"]);

/** Hard failure signals (exit code, timeout, cancellation, error status) always win. */
export function hasHardFailureMetadata(metadata) {
  if (!isPlainObject(metadata)) return false;
  const rawExit = metadata.exitCode ?? metadata.exit_code ?? metadata.exit ?? metadata.code;
  if (typeof rawExit === "number" && Number.isFinite(rawExit) && rawExit !== 0) return true;
  if (typeof rawExit === "string" && /^-?\d+$/.test(rawExit.trim()) && Number(rawExit) !== 0) return true;
  return (
    metadata.success === false ||
    metadata.ok === false ||
    metadata.failed === true ||
    metadata.isError === true ||
    metadata.timedOut === true ||
    metadata.timeout === true ||
    metadata.aborted === true ||
    metadata.cancelled === true ||
    metadata.canceled === true ||
    FAILURE_STATUSES.has(metadata.status)
  );
}

/** Diagnostic text on a completed call; never overrides an explicit success marker. */
export function hasDiagnosticFailureMetadata(metadata) {
  return (
    isPlainObject(metadata) &&
    ["error", "exception"].some(
      (key) => typeof metadata[key] === "string" && metadata[key].trim().length > 0,
    )
  );
}

export function hasFailureMetadata(metadata) {
  return hasHardFailureMetadata(metadata) || hasDiagnosticFailureMetadata(metadata);
}

export function hasExplicitSuccessMetadata(metadata) {
  return isPlainObject(metadata) && (metadata.success === true || metadata.ok === true);
}

/** Strip wrapper metadata from tool read outputs for normalized comparison. */
export function normalizeReadOutput(output) {
  if (typeof output !== "string") return output;
  return output
    .replace(/<path>.*?<\/path>\n?/g, "")
    .replace(/<type>file<\/type>\n?/g, "")
    .replace(/\n*\(End of file - total \d+ lines\)\n?/g, "")
    .trim();
}
