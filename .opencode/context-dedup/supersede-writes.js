/**
 * Host-neutral Supersede Writes core. After a confirmed write, a later full
 * fresh read of the same file or a later full write defines the file's current
 * state, so the earlier write's bulky content/input may be replaced with a
 * placeholder while identity, status, metadata and history stay. Reads must
 * prove completeness and happens-before; mutations between write and read are
 * barriers for the read path; the write-chain path needs no barrier because
 * the later full write's input overwrites everything in between. References
 * and protected tools/paths are guarded by the adapter/shared helpers.
 */

import {
  DEFAULT_BARRIER_EXEMPT_TOOLS,
  DEFAULT_READ_ONLY_TOOLS,
  DEFAULT_WRITE_TOOLS,
  PRUNE_MARKER,
  TOKEN_COUNTING,
  byteLength,
  hasFailureMetadata,
  hasOrderInRange,
  increment,
  isConfirmedSuccess,
  isPlainObject,
  isPrunedOutput,
  normalizePath,
  protectedReason,
  recordFilePaths,
  textTokenUnits,
  validPlaceholder,
} from "./core.js";

export const DEFAULT_SUPERSEDE_PLACEHOLDER =
  `${PRUNE_MARKER} Write context omitted: a later full read or write of the same file ` +
  "superseded it. The write's success status and file path are retained.";

export const HIGH_CONFIDENCE = "high";
export { DEFAULT_WRITE_TOOLS };

/** Write tools whose input carries the file's complete new content. */
export const DEFAULT_FULL_WRITE_TOOLS = Object.freeze(["write"]);

/** Tools that can return a file's full current content. */
export const DEFAULT_SUPERSEDE_READ_TOOLS = Object.freeze(["read"]);
export { DEFAULT_BARRIER_EXEMPT_TOOLS };

/** Shell heads that only print data. `cd`/`echo`/`test` never write files. */
const READ_ONLY_SHELL_HEADS = new Set([
  "cat", "bat", "head", "tail", "less", "more", "grep", "rg", "ag", "ls", "find",
  "tree", "wc", "stat", "file", "jq", "diff", "sort", "uniq", "cut", "du", "df",
  "pwd", "which", "type", "echo", "printf", "cd", "true", "test", "[",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "log", "show", "diff", "status", "blame", "rev-parse", "ls-files",
  "describe", "grep", "cat-file",
]);

/** Flags that turn an otherwise read-only head into a writer. */
const WRITE_FLAGS_BY_HEAD = Object.freeze({
  find: ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls"],
  sort: ["-o", "--output"],
  tree: ["-o", "--output"],
  file: ["-C", "--compile"],
});

/** Command/process substitution and background jobs can hide any command. */
const SHELL_INJECTION_RE = /\$\(|`|<(?=\()|>(?=\()|\s&\s|&$/;
const SHELL_SEGMENT_RE = /\|\||&&|[;&|\n]/;

function hasWriteFlag(head, tokens, startIndex) {
  const flags = WRITE_FLAGS_BY_HEAD[head];
  if (!flags) return false;
  for (let index = startIndex; index < tokens.length; index += 1) {
    const token = tokens[index];
    for (const flag of flags) {
      if (token === flag || token.startsWith(`${flag}=`)) return true;
      // Short flags may be clustered (`-oFILE`, `-roFILE`).
      if (flag.length === 2 && token.startsWith(flag) && token.length > flag.length) return true;
    }
  }
  return false;
}

/** True only for chains of inspection calls with no file redirection. */
export function isReadOnlyShellCommand(command) {
  if (typeof command !== "string" || command.trim().length === 0) return false;
  if (SHELL_INJECTION_RE.test(command)) return false;
  // fd duplication (2>&1) and discarding to /dev/null are not file writes.
  const normalized = command.replace(/\d?>&\d/g, " ").replace(/\d?>\s*\/dev\/null/g, " ");
  let sawCommand = false;
  for (const rawSegment of normalized.split(SHELL_SEGMENT_RE)) {
    const segment = rawSegment.trim();
    if (!segment) continue;
    if (segment.includes(">")) return false;
    const tokens = segment.split(/\s+/);
    let index = 0;
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1;
    let head = tokens[index] || "";
    if (head.includes("/")) head = head.slice(head.lastIndexOf("/") + 1);
    if (head.length === 0) return false;
    if (hasWriteFlag(head, tokens, index + 1)) return false;
    if (tokens.some((token) => token.startsWith("--output"))) return false;
    if (head === "git") {
      if (!READ_ONLY_GIT_SUBCOMMANDS.has(tokens[index + 1] || "")) return false;
      sawCommand = true;
      continue;
    }
    if (head === "uniq") {
      // `uniq in out` writes `out`; two positional arguments are a write.
      const positional = tokens.slice(index + 1).filter((token) => !token.startsWith("-"));
      if (positional.length >= 2) return false;
    }
    if (!READ_ONLY_SHELL_HEADS.has(head)) return false;
    sawCommand = true;
  }
  return sawCommand;
}

/** Argument keys that carry the bulk write payload. */
export const CONTENT_KEYS = Object.freeze([
  "content", "text", "value", "oldString", "newString", "old_string", "new_string",
  "edits", "patch", "patchText", "diff", "input",
]);

const PATH_ARG_KEYS = new Set(["filePath", "path", "file", "filename", "fileName"]);

const TRUNCATION_HINTS = [
  "output capped",
  "output truncated",
  "file is too large",
  "showing the first",
  "showing the last",
  "... show more",
  "… show more",
];

const EOF_NOTICE_RE = /\(End of file - total (\d+) lines\)[ \t]*(?:\n?<\/content>[\s\S]*)?$/;
/** One runtime metadata line (`<path>`, `<type>`, `<file>`, `<content>`). */
const HEADER_LINE_RE = /\s*<(?:path|type|file|content)\b[^>]*>[^\n]*(?:\n|$)/iy;

const isSpaceCode = (code) => code === 32 || code === 10 || code === 13 || code === 9;

/** Content lines preceding an EOF notice; index-first to avoid copying output. */
function contentLineCount(output, noticeIndex) {
  let start = 0;
  for (let guard = 0; guard < 4; guard += 1) {
    HEADER_LINE_RE.lastIndex = start;
    const match = HEADER_LINE_RE.exec(output);
    if (!match || match.index !== start || match[0].length === 0) break;
    start = HEADER_LINE_RE.lastIndex;
    if (start >= noticeIndex) return 0;
  }
  let end = noticeIndex;
  while (end > start && isSpaceCode(output.charCodeAt(end - 1))) end -= 1;
  if (end <= start) return 0;
  let count = 1;
  for (let index = output.indexOf("\n", start); index !== -1 && index < end; ) {
    count += 1;
    index = output.indexOf("\n", index + 1);
  }
  return count;
}

function asStringSet(list) {
  const set = new Set();
  if (Array.isArray(list)) {
    for (const item of list) if (typeof item === "string" && item.trim().length > 0) set.add(item.trim());
  }
  return set;
}

function normalizeOptions(config = {}) {
  const readTools = asStringSet(config.readTools ?? DEFAULT_SUPERSEDE_READ_TOOLS);
  const readOnlyTools = asStringSet(config.readOnlyTools ?? DEFAULT_READ_ONLY_TOOLS);
  const keepStrings = (value) =>
    Array.isArray(value)
      ? value.filter((item) => typeof item === "string" && item.trim().length > 0)
      : [];
  return {
    enabled: config.enabled !== false,
    placeholder: validPlaceholder(config.placeholder, DEFAULT_SUPERSEDE_PLACEHOLDER),
    writeTools: asStringSet(config.writeTools ?? DEFAULT_WRITE_TOOLS),
    fullWriteTools: asStringSet(config.fullWriteTools ?? DEFAULT_FULL_WRITE_TOOLS),
    readTools,
    readOnlyTools,
    barrierExemptTools: asStringSet(config.barrierExemptTools ?? DEFAULT_BARRIER_EXEMPT_TOOLS),
    barrierExemptShellCommands: config.barrierExemptShellCommands !== false,
    preserveAcrossUserTurns: config.preserveAcrossUserTurns === true,
    barrierOnBroadMutations: config.barrierOnBroadMutations !== false,
    protectReferences: config.protectReferences !== false,
    requireFullRead: config.requireFullRead !== false,
    allowOrderFallback: config.allowOrderFallback !== false,
    protectedTools: keepStrings(config.protectedTools),
    protectedFilePatterns: keepStrings(config.protectedFilePatterns),
    extraBarrierOrders: Array.isArray(config.extraBarrierOrders)
      ? config.extraBarrierOrders
          .filter(
            (item) =>
              item &&
              Number.isFinite(item.order) &&
              !readTools.has(item.tool) &&
              !readOnlyTools.has(item.tool),
          )
          .map((item) => item.order)
      : [],
  };
}

export function createSupersedeWritesStats() {
  return {
    enabled: true,
    preview: false,
    recordsTotal: 0,
    observedReadCount: 0,
    readCandidateCount: 0,
    confirmedReadCount: 0,
    fullReadCount: 0,
    ambiguousWriteCount: 0,
    ambiguousResultCount: 0,
    confirmedWriteCount: 0,
    missingWriteEndCount: 0,
    missingReadStartCount: 0,
    readMissingEofProofCount: 0,
    orderFallbackCount: 0,
    writeChainOrderFallbackCount: 0,
    orderFallbackAvailableCount: 0,
    _orderFallbackSeen: null,
    eligibleCount: 0,
    candidateCount: 0,
    fileMatchCount: 0,
    writeChainMatchCount: 0,
    versionVerifiedCount: 0,
    markedCount: 0,
    plannedPruneCount: 0,
    wouldPruneCount: 0,
    prunedCount: 0,
    preservedCount: 0,
    highConfidencePruneCount: 0,
    decisionKinds: {},
    skippedReasons: {},
    readRejectedReasons: {},
    tokenSavingsEstimated: 0,
    tokenSavingsEstimatedIfApplied: 0,
    tokenCounting: TOKEN_COUNTING,
    actualTokenSavings: null,
    outputBytesRemovedActual: 0,
    durationMs: null,
    changed: false,
  };
}

const userSegmentOf = (record) =>
  Number.isFinite(record?.userSegment) ? record.userSegment : 0;

function timeField(record, field) {
  const time = record?.time;
  if (!isPlainObject(time)) return null;
  const value = time[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
const timeStart = (record) => timeField(record, "start");
const timeEnd = (record) => timeField(record, "end");

function rawPathArg(args) {
  if (!isPlainObject(args)) return "";
  for (const key of PATH_ARG_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return "";
}

/** Canonical file identity: normalized path + workspace (cwd/root). */
export function fileIdentityOf(record) {
  if (!record || !isPlainObject(record.args)) return "";
  const env = record.env ?? {};
  const cwd = typeof env.cwd === "string" && env.cwd.length > 0 ? env.cwd : "";
  const root = typeof env.root === "string" && env.root.length > 0 ? env.root : "";
  if (!cwd) return "";
  let raw = rawPathArg(record.args);
  if (!raw) {
    // apply_patch carries targets inside patchText; only a single-target patch
    // has an unambiguous identity.
    const paths = recordFilePaths(record);
    if (paths.length !== 1) return "";
    raw = paths[0];
  }
  const normalized = normalizePath(raw, cwd);
  if (!normalized) return "";
  return [normalized, normalizePath(cwd, null), normalizePath(root, null)].join("\u0000");
}

/** Normalized path component only, for logging. Never logs raw content. */
function safePathLabel(identity) {
  return typeof identity === "string" && identity.length > 0
    ? identity.split("\u0000")[0]
    : "";
}

function contentString(value) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

/** Replace every content key with the placeholder; preserve paths and other fields. */
export function redactWriteInput(input, placeholder) {
  if (!isPlainObject(input)) return input;
  const out = Object.create(null);
  for (const key of Object.keys(input)) out[key] = CONTENT_KEYS.includes(key) ? placeholder : input[key];
  return out;
}

function isPrunedOrPlaceholderOutput(output) {
  return typeof output !== "string" || output.length === 0 || isPrunedOutput(output);
}

function isConfirmedWrite(record, options) {
  return (
    !!record &&
    typeof record.tool === "string" &&
    options.writeTools.has(record.tool) &&
    isConfirmedSuccess(record) &&
    isPlainObject(record.args)
  );
}

function isReadCandidate(record, options) {
  return (
    !!record &&
    typeof record.tool === "string" &&
    options.readTools.has(record.tool) &&
    isConfirmedSuccess(record) &&
    !isPrunedOrPlaceholderOutput(record.output) &&
    isPlainObject(record.args)
  );
}

/** Structured line range reported by the runtime for a file read, if any. */
function readLineRange(metadata) {
  const display = isPlainObject(metadata) ? metadata.display : null;
  if (!isPlainObject(display)) return null;
  const { lineStart, lineEnd, totalLines } = display;
  if (![lineStart, lineEnd, totalLines].every((value) => Number.isFinite(value))) return null;
  if (totalLines <= 0) return null;
  return { lineStart, lineEnd, totalLines };
}

/**
 * Classify a read record for supersession; returns {full, reason}. Completeness
 * evidence order: metadata.truncated === false, metadata.display range, EOF
 * notice matching actual line count and limit, legacy no-offset/no-limit.
 */
function inspectRead(record, options, isCandidate) {
  if (!(isCandidate ?? isReadCandidate(record, options))) {
    return { full: false, reason: "read_invalid_candidate" };
  }
  const args = record.args;
  const rawOffset = args.offset ?? args.line ?? args.startLine ?? args.from;
  if (rawOffset !== undefined && rawOffset !== null) {
    const numeric = Number(rawOffset);
    if (!Number.isFinite(numeric) || numeric < 0) {
      return { full: false, reason: "read_invalid_offset" };
    }
    if (numeric > 1) return { full: false, reason: "read_partial_offset" };
  }
  const limit = args.limit ?? args.lines ?? args.count ?? args.maxLines;
  const metadata = isPlainObject(record.metadata) ? record.metadata : {};
  if (metadata.truncated === true) return { full: false, reason: "read_truncated" };
  if (metadata.loaded === false) return { full: false, reason: "read_not_loaded" };
  if (metadata.partial === true) return { full: false, reason: "read_partial" };
  if (metadata.complete === false) return { full: false, reason: "read_incomplete" };
  if (isPlainObject(metadata.display) && metadata.display.truncated === true) {
    return { full: false, reason: "read_truncated" };
  }
  // Text sniff only rejects, never accepts; inspect both ends for cap notices.
  const output = record.output;
  if (typeof output === "string") {
    const head = output.slice(0, 512).toLowerCase();
    const tail = output.slice(-512).toLowerCase();
    if (TRUNCATION_HINTS.some((hint) => head.includes(hint) || tail.includes(hint))) {
      return { full: false, reason: "read_truncated_hint" };
    }
  }
  // Header-only reads prove nothing about file content.
  if (typeof output !== "string" || contentLineCount(output, output.length) === 0) {
    return { full: false, reason: "read_unverified" };
  }
  // Proof 1: runtime reports the read was not truncated.
  if (metadata.truncated === false) return { full: true, reason: "" };
  // Proof 2: structured range is authoritative when present.
  const range = readLineRange(metadata);
  if (range) {
    return range.lineStart <= 1 && range.lineEnd >= range.totalLines
      ? { full: true, reason: "" }
      : { full: false, reason: "read_partial_range" };
  }
  const startsAtBeginning = rawOffset === undefined || rawOffset === null || Number(rawOffset) <= 1;
  // Proof 3: EOF notice must match the returned text and fit within limit.
  if (startsAtBeginning && typeof output === "string") {
    const notice = output.trimEnd().match(EOF_NOTICE_RE);
    if (notice) {
      const totalLines = Number(notice[1]);
      const linesRead = contentLineCount(output, notice.index);
      if (
        !Number.isFinite(totalLines) ||
        totalLines <= 0 ||
        linesRead === 0 ||
        linesRead !== totalLines
      ) {
        return { full: false, reason: "read_unverified" };
      }
      const cap = limit === undefined || limit === null ? Number.POSITIVE_INFINITY : Number(limit);
      return totalLines <= cap
        ? { full: true, reason: "" }
        : { full: false, reason: "read_limited" };
    }
  }
  // Legacy fallback: no explicit slice at all.
  if (startsAtBeginning && (limit === undefined || limit === null)) {
    return { full: true, reason: "" };
  }
  return {
    full: false,
    reason: limit !== undefined && limit !== null ? "read_limited" : "read_unverified",
  };
}

/** Precompute barrier orders, confirmed writes, and their identities once. */
function buildBarrierTimeline(records, options) {
  const barrierOrders = [];
  const confirmedWrites = new Set();
  const identityByOrder = new Map();
  const collectBarriers = options.barrierOnBroadMutations;
  let invalidRecord = false;
  for (const record of records) {
    if (!record || typeof record !== "object") {
      if (collectBarriers) invalidRecord = true;
      continue;
    }
    if (!Number.isFinite(record.order)) continue;
    if (typeof record.tool !== "string") {
      if (collectBarriers) barrierOrders.push(record.order);
      continue;
    }
    if (options.readTools.has(record.tool) || options.readOnlyTools.has(record.tool)) continue;
    if (options.writeTools.has(record.tool)) {
      if (!isConfirmedWrite(record, options)) {
        if (collectBarriers) barrierOrders.push(record.order);
        continue;
      }
      confirmedWrites.add(record.order);
      const identity = fileIdentityOf(record);
      if (identity) identityByOrder.set(record.order, identity);
      else if (collectBarriers) barrierOrders.push(record.order);
      continue;
    }
    // Inspection-only calls cannot change the file. Applied after the write
    // branch so a misconfigured exemption can never hide a real write.
    if (options.barrierExemptTools.has(record.tool)) continue;
    if (
      options.barrierExemptShellCommands &&
      record.tool === "bash" &&
      isReadOnlyShellCommand(record.args?.command)
    ) {
      continue;
    }
    if (collectBarriers) barrierOrders.push(record.order);
  }
  if (collectBarriers) {
    for (const order of options.extraBarrierOrders ?? []) barrierOrders.push(order);
    barrierOrders.sort((left, right) => left - right);
  }
  return { barrierOrders, confirmedWrites, identityByOrder, invalidRecord };
}

const timestampsMissing = (write, read) => timeEnd(write) === null || timeStart(read) === null;

/** Real happens-before (or emission-order fallback when enabled and timestamps missing). */
function readCoversWrite(write, read, options = {}) {
  const writeStart = timeStart(write);
  const writeEnd = timeEnd(write);
  const readStart = timeStart(read);
  const readEnd = timeEnd(read);
  if (writeEnd === null || readStart === null) {
    if (options.allowOrderFallback && Number.isFinite(write.order) && Number.isFinite(read.order)) return read.order > write.order;
    return false;
  }
  if (writeStart !== null && writeEnd < writeStart) return false;
  if (readEnd !== null && readEnd < readStart) return false;
  return readStart >= writeEnd;
}

function sameFileWriteOverlapsRead(write, read) {
  const writeEnd = timeEnd(write);
  const readStart = timeStart(read);
  if (writeEnd === null || readStart === null) return false;
  return writeEnd > readStart;
}

/** Pure Supersede Writes rule engine. */
export function planSupersedeWrites(records, config = {}) {
  config = config ?? {};
  const options = normalizeOptions(config);
  const stats = createSupersedeWritesStats();
  stats.enabled = options.enabled;
  if (!Array.isArray(records)) {
    increment(stats.skippedReasons, "invalid_input");
    return { decisions: [], stats };
  }
  stats.recordsTotal = records.length;
  if (!options.enabled) {
    increment(stats.skippedReasons, "disabled", records.length);
    return { decisions: [], stats };
  }
  const timeline = buildBarrierTimeline(records, options);
  const writesByFile = new Map();
  const readsByFile = new Map();
  const allReadsByFile = new Map();
  const placeholderTokens = textTokenUnits(options.placeholder);
  const rememberRead = (map, identity, read) => {
    const list = map.get(identity);
    if (list) list.push(read);
    else map.set(identity, [read]);
  };
  for (const record of records) {
    if (!record || typeof record !== "object") {
      increment(stats.skippedReasons, "invalid_record");
      continue;
    }
    if (!Number.isFinite(record.order)) {
      increment(stats.skippedReasons, "invalid_order");
      continue;
    }
    if (typeof record.tool === "string" && options.writeTools.has(record.tool)) {
      if (!timeline.confirmedWrites.has(record.order)) {
        stats.ambiguousWriteCount += 1;
        stats.ambiguousResultCount += 1;
        continue;
      }
      stats.confirmedWriteCount += 1;
      if (timeEnd(record) === null) stats.missingWriteEndCount += 1;
      const protectReason = protectedReason(record, options);
      if (protectReason) {
        increment(stats.skippedReasons, protectReason);
        continue;
      }
      const identity = timeline.identityByOrder.get(record.order) ?? fileIdentityOf(record);
      if (!identity) {
        increment(stats.skippedReasons, "write_unresolved_path");
        continue;
      }
      const candidate = {
        record,
        identity,
        order: record.order,
        userSegment: userSegmentOf(record),
        blockedReason: "",
        decided: false,
      };
      const list = writesByFile.get(identity);
      if (list) list.push(candidate);
      else writesByFile.set(identity, [candidate]);
      continue;
    }
    if (typeof record.tool === "string" && options.readTools.has(record.tool)) {
      stats.observedReadCount += 1;
      const readCandidate = isReadCandidate(record, options);
      if (readCandidate) stats.readCandidateCount += 1;
      const inspection = options.requireFullRead
        ? inspectRead(record, options, readCandidate)
        : { full: readCandidate, reason: "read_partial" };
      const identity = fileIdentityOf(record);
      if (!inspection.full) {
        stats.ambiguousResultCount += 1;
        const reason = inspection.reason || "read_incomplete";
        if (reason === "read_limited" || reason === "read_unverified") stats.readMissingEofProofCount += 1;
        increment(stats.readRejectedReasons, reason);
        if (identity && readCandidate) {
          rememberRead(allReadsByFile, identity, {
            record,
            identity,
            order: record.order,
            userSegment: userSegmentOf(record),
          });
        }
        continue;
      }
      stats.confirmedReadCount += 1;
      stats.fullReadCount += 1;
      if (timeStart(record) === null) stats.missingReadStartCount += 1;
      if (!identity) {
        increment(stats.skippedReasons, "read_unresolved_path");
        continue;
      }
      const read = {
        record,
        identity,
        order: record.order,
        userSegment: userSegmentOf(record),
      };
      rememberRead(readsByFile, identity, read);
      rememberRead(allReadsByFile, identity, read);
    }
  }
  stats.candidateCount = 0;
  for (const [identity, list] of writesByFile.entries()) {
    stats.candidateCount += list.length;
    if ((readsByFile.get(identity)?.length ?? 0) > 0) stats.fileMatchCount += list.length;
  }
  stats.eligibleCount = stats.candidateCount;
  const decisions = [];
  const verifiedIds = new Set();
  const noteOrderFallbackAvailable = (record) => {
    if (!(stats._orderFallbackSeen instanceof Set)) stats._orderFallbackSeen = new Set();
    if (stats._orderFallbackSeen.has(record.id)) return;
    stats._orderFallbackSeen.add(record.id);
    stats.orderFallbackAvailableCount += 1;
  };
  const markVerified = (record) => {
    if (verifiedIds.has(record.id)) return;
    verifiedIds.add(record.id);
    stats.versionVerifiedCount += 1;
  };
  const decide = (candidate, keeper, kind = "superseded_by_read") => {
    const originalInput = candidate.record.args;
    const redactedInput = redactWriteInput(originalInput, options.placeholder);
    const originalInputJson = contentString(originalInput);
    const redactedInputJson = contentString(redactedInput);
    const outputTokens =
      typeof candidate.record.output === "string" ? textTokenUnits(candidate.record.output) : 0;
    const savedTokens =
      textTokenUnits(originalInputJson) -
      textTokenUnits(redactedInputJson) +
      outputTokens -
      placeholderTokens;
    if (savedTokens <= 0) {
      if (!candidate.blockedReason) candidate.blockedReason = "no_token_benefit";
      return false;
    }
    const bytesRemoved =
      byteLength(originalInputJson) -
      byteLength(redactedInputJson) +
      byteLength(candidate.record.output) -
      byteLength(options.placeholder);
    const estimatedTokensSaved = Math.ceil(savedTokens);
    decisions.push({
      id: candidate.record.id,
      kind,
      confidence: HIGH_CONFIDENCE,
      tool: candidate.record.tool,
      order: candidate.order,
      keeperId: keeper.record.id,
      keeperOrder: keeper.order,
      keeperTool: keeper.record.tool,
      field: "input+output",
      fileIdentity: candidate.identity,
      filePath: safePathLabel(candidate.identity),
      expectedInput: originalInput,
      expectedOutput: candidate.record.output,
      redactedInput,
      replacement: options.placeholder,
      estimatedTokensSaved,
      tokenUnitsRemoved: savedTokens,
      bytesRemoved: Math.max(0, bytesRemoved),
    });
    candidate.decided = true;
    stats.tokenSavingsEstimatedIfApplied += estimatedTokensSaved;
    increment(stats.decisionKinds, kind);
    return true;
  };
  /** Does the write still carry real (non-placeholder) content? */
  function hasAuthoritativePayload(record) {
    const input = record.args;
    if (!input || typeof input !== "object") return false;
    for (const key of CONTENT_KEYS) {
      const value = input[key];
      if (typeof value === "string" && value.length > 0 && !value.startsWith(PRUNE_MARKER)) return true;
    }
    return false;
  }
  /** Supersede earlier writes via a later full write (no barrier needed). */
  const applyFullWriteChain = (writes) => {
    if (options.fullWriteTools.size === 0) return;
    let nextFullWrite = null;
    for (let index = writes.length - 1; index >= 0; index -= 1) {
      const candidate = writes[index];
      const isFullWrite = options.fullWriteTools.has(candidate.record.tool);
      if (nextFullWrite && !candidate.decided) {
        const usedOrderFallback = options.allowOrderFallback &&
          timestampsMissing(candidate.record, nextFullWrite.record);
        if (!readCoversWrite(candidate.record, nextFullWrite.record, options)) {
          if (!candidate.blockedReason) candidate.blockedReason = "write_not_after_write";
          if (
            !options.allowOrderFallback &&
            timestampsMissing(candidate.record, nextFullWrite.record) &&
            Number.isFinite(candidate.order) &&
            Number.isFinite(nextFullWrite.order) &&
            nextFullWrite.order > candidate.order
          ) {
            noteOrderFallbackAvailable(candidate.record);
          }
        } else if (
          options.preserveAcrossUserTurns &&
          candidate.userSegment !== nextFullWrite.userSegment
        ) {
          if (!candidate.blockedReason) candidate.blockedReason = "across_user_turn";
        } else {
          if (usedOrderFallback) stats.writeChainOrderFallbackCount += 1;
          markVerified(candidate.record);
          if (decide(candidate, nextFullWrite, "superseded_by_write")) stats.writeChainMatchCount += 1;
        }
      }
      // Only a retained full write may keep earlier payloads superseded.
      if (isFullWrite && !candidate.decided && hasAuthoritativePayload(candidate.record)) nextFullWrite = candidate;
    }
  };
  if (!timeline.invalidRecord) {
    for (const [identity, writes] of writesByFile.entries()) {
      writes.sort((left, right) => left.order - right.order);
      const reads = readsByFile.get(identity) ?? [];
      if (reads.length > 0) {
        reads.sort((left, right) => left.order - right.order);
        for (const read of reads) {
          const pendingWrites = writes.filter(
            (candidate) => !candidate.decided && candidate.order < read.order,
          );
          if (pendingWrites.length === 0) continue;
          if (pendingWrites.some((candidate) => sameFileWriteOverlapsRead(candidate.record, read.record))) {
            increment(stats.skippedReasons, "concurrent_write_overlap");
            continue;
          }
          for (const candidate of pendingWrites) {
            if (candidate.decided || candidate.order >= read.order) continue;
            const usedOrderFallback = options.allowOrderFallback &&
              timestampsMissing(candidate.record, read.record);
            if (!readCoversWrite(candidate.record, read.record, options)) {
              if (!candidate.blockedReason) candidate.blockedReason = "read_not_after_write";
              if (
                !options.allowOrderFallback &&
                timestampsMissing(candidate.record, read.record) &&
                Number.isFinite(candidate.order) &&
                Number.isFinite(read.order) &&
                read.order > candidate.order
              ) {
                noteOrderFallbackAvailable(candidate.record);
              }
              continue;
            }
            if (usedOrderFallback) stats.orderFallbackCount += 1;
            if (options.preserveAcrossUserTurns && candidate.userSegment !== read.userSegment) {
              if (!candidate.blockedReason) candidate.blockedReason = "across_user_turn";
              continue;
            }
            if (hasOrderInRange(timeline.barrierOrders, candidate.order, read.order)) {
              if (!candidate.blockedReason) candidate.blockedReason = "intervening_broad_mutation";
              continue;
            }
            markVerified(candidate.record);
            decide(candidate, read);
          }
        }
      }
      applyFullWriteChain(writes);
    }
  } else {
    for (const writes of writesByFile.values()) {
      for (const candidate of writes) if (!candidate.blockedReason) candidate.blockedReason = "unknown_intervening_record";
    }
  }
  // Count every preserved candidate exactly once and classify evidence gaps.
  for (const writes of writesByFile.values()) {
    for (const candidate of writes) {
      if (candidate.decided) continue;
      let reason = candidate.blockedReason;
      if (!reason) {
        const fullReads = readsByFile.get(candidate.identity) ?? [];
        const anyReads = allReadsByFile.get(candidate.identity) ?? [];
        if (fullReads.length > 0) {
          reason = fullReads.some((read) => read.order > candidate.order)
            ? "no_superseding_read"
            : "read_before_write";
        } else if (anyReads.length > 0) {
          reason = "read_not_full";
        } else {
          reason = options.fullWriteTools.has(candidate.record.tool)
            ? "retained_latest_full_write"
            : "no_superseding_read";
        }
      }
      increment(stats.skippedReasons, reason);
    }
  }
  decisions.sort((left, right) => left.order - right.order);
  stats.markedCount = decisions.length;
  stats.prunableCount = verifiedIds.size;
  stats.plannedPruneCount = decisions.length;
  stats.preservedCount = Math.max(0, stats.candidateCount - decisions.length);
  stats.highConfidencePruneCount = decisions.length;
  return { decisions, stats };
}
