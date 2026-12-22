/**
 * Host-neutral Error Purge core. A failure is confirmed only by structured
 * failure state (`status: "error"`), a non-zero shell exit, or (default
 * `shellFailureDetection: "error"`) a hard-failure marker for non-inspection
 * shell commands. An earlier error is pruned only after a later equivalent
 * success with no blocking turn/state-change/reference guard, when the
 * placeholder is smaller. Repeated identical failures keep the newest copy;
 * the opt-in turn-age rule redacts old failed inputs while keeping the error.
 */

import {
  DEFAULT_MUTATION_TOOLS,
  DEFAULT_READ_ONLY_TOOLS,
  DEFAULT_WRITE_TOOLS,
  PRUNE_MARKER,
  TOKEN_COUNTING,
  buildOperationSignature,
  estimateTokens,
  hasFailureMetadata,
  hasHardFailureMetadata,
  increment,
  isConfirmedSuccess,
  isPlainObject,
  isPrunedOutput,
  protectedReason,
  textTokenUnits,
  validPlaceholder,
} from "./core.js";
import { isReadOnlyShellCommand } from "./supersede-writes.js";

export const DEFAULT_ERROR_PLACEHOLDER =
  `${PRUNE_MARKER} Error output omitted: a later equivalent successful ` +
  "result superseded it. The failure status is retained.";

export const DUPLICATE_ERROR_PLACEHOLDER =
  `${PRUNE_MARKER} Earlier duplicate failure output omitted; ` +
  "the latest equivalent failure is retained.";

export const DEFAULT_ERROR_INPUT_PLACEHOLDER =
  `${PRUNE_MARKER} Failed call input omitted: an equivalent newer call ` +
  "retains the same arguments. The failure status is retained.";

export const DEFAULT_STALE_INPUT_PLACEHOLDER =
  `${PRUNE_MARKER} Failed call input omitted: the failure is older than the ` +
  "retention window. The failure status and error message are retained.";

export const SHELL_TOOLS = Object.freeze(["bash"]);
export const DEFAULT_SHELL_FAILURE_DETECTION = "error";
export const SHELL_FAILURE_DETECTION_MODES = Object.freeze(["off", "ambiguous", "error"]);

/** Conservative hard-failure markers for completed shell output. */
export const DEFAULT_SHELL_FAILURE_PATTERNS = Object.freeze([
  /(?:^|\r?\n)(?:\/bin\/)?(?:ba|z|k|fi)?sh: [^\n]*: command not found(?:\r?\n|$)/,
  /(?:^|\r?\n)grep: [^\n]*: No such file or directory(?:\r?\n|$)/,
  /(?:^|\r?\n)Error: Cannot find module /,
  /(?:^|\r?\n)npm ERR!/,
  /(?:^|\r?\n)ERROR\s+Build failed(?: with errors)?/,
  /(?:^|\r?\n)exit(?: code)?[=:]\s*[1-9]\d*(?:\r?\n|$)/i,
  /(?:^|\r?\n)(?:[^\n]*\s)?error TS\d+:/,
  /(?:^|\r?\n)(?:[^\n]*\s)?SyntaxError: /,
  /(?:^|\r?\n)(?:[^\n]*\s)?ModuleNotFoundError: /,
  /(?:^|\r?\n)Traceback \(most recent call last\):/,
  /(?:^|\r?\n)FAIL\s+[\w/\\.-]+\.(?:test|spec)\./,
  /(?:^|\r?\n)✕\s+[^\n]+/,
  /(?:^|\r?\n)AssertionError(?: \[ERR_ASSERTION\])?:/,
  /(?:^|\r?\n)(?:[^\n]*\s)?error\[E\d+\]/,
  /(?:^|\r?\n)FAILED: /,
  /(?:^|\r?\n)fatal: [^\n]+/,
]);

/** Identifying input keys that are small and diagnostically useful; never redacted. */
const ERROR_INPUT_KEEP_KEYS = new Set([
  "filePath",
  "path",
  "file",
  "filename",
  "fileName",
  "cwd",
  "directory",
  "dir",
  "root",
  "worktree",
  "pattern",
  "glob",
  "include",
  "exclude",
  "query",
  "url",
  "name",
  "id",
  "description",
  "command",
]);

/** Redact top-level bulky strings of a failed call input; null when nothing changes. */
export function redactErrorInput(input, placeholder) {
  if (!isPlainObject(input)) return null;
  const placeholderUnits = textTokenUnits(placeholder);
  const redacted = Object.create(null);
  let savedUnits = 0;
  let changed = false;
  for (const key of Object.keys(input)) {
    const value = input[key];
    if (
      typeof value === "string" &&
      !ERROR_INPUT_KEEP_KEYS.has(key) &&
      textTokenUnits(value) > placeholderUnits
    ) {
      redacted[key] = placeholder;
      savedUnits += textTokenUnits(value) - placeholderUnits;
      changed = true;
      continue;
    }
    redacted[key] = value;
  }
  return changed ? { input: redacted, savedTokens: Math.ceil(savedUnits) } : null;
}

export const HIGH_CONFIDENCE = "high";
export const MEDIUM_CONFIDENCE = "medium";

export function createErrorPurgeStats() {
  return {
    enabled: true,
    preview: false,
    recordsTotal: 0,
    confirmedErrorCount: 0,
    ambiguousResultCount: 0,
    unverifiedShellCount: 0,
    shellFailureCount: 0,
    shellExitReliable: true,
    shellFailureDetection: DEFAULT_SHELL_FAILURE_DETECTION,
    candidateCount: 0,
    eligibleCount: 0,
    potentialSupersedeCount: 0,
    markedCount: 0,
    plannedPruneCount: 0,
    wouldPruneCount: 0,
    prunedCount: 0,
    preservedCount: 0,
    highConfidencePruneCount: 0,
    mediumConfidencePruneCount: 0,
    decisionKinds: {},
    inputRedactedCount: 0,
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

function normalizeOptions(config = {}) {
  const list = (value, fallback) =>
    (Array.isArray(value) ? value : fallback).filter(
      (tool) => typeof tool === "string" && tool.trim().length > 0,
    );
  const rawMutation = list(config.mutationTools, DEFAULT_MUTATION_TOOLS);
  const mutationTools = new Set(rawMutation);
  const readOnlyTools = new Set(
    list(config.readOnlyTools, DEFAULT_READ_ONLY_TOOLS)
      .map((tool) => tool.trim())
      .filter((tool) => !mutationTools.has(tool)),
  );
  const keepStrings = (value) =>
    Array.isArray(value)
      ? value.filter((item) => typeof item === "string" && item.trim().length > 0)
      : [];
  return {
    enabled: config.enabled !== false,
    placeholder: validPlaceholder(config.placeholder, DEFAULT_ERROR_PLACEHOLDER),
    duplicatePlaceholder: validPlaceholder(
      config.duplicatePlaceholder,
      DUPLICATE_ERROR_PLACEHOLDER,
    ),
    inputPlaceholder: validPlaceholder(config.inputPlaceholder, DEFAULT_ERROR_INPUT_PLACEHOLDER),
    staleInputPlaceholder: validPlaceholder(
      config.staleInputPlaceholder,
      DEFAULT_STALE_INPUT_PLACEHOLDER,
    ),
    readOnlyTools,
    writeTools: new Set(list(config.writeTools, DEFAULT_WRITE_TOOLS)),
    barrierWriteTools: config.barrierWriteTools !== false,
    preserveAcrossUserTurns: config.preserveAcrossUserTurns === true,
    preserveRepeatedFailuresAcrossUserTurns:
      config.preserveRepeatedFailuresAcrossUserTurns === true,
    preserveOnStateChanges: config.preserveOnStateChanges !== false,
    pruneRepeatedFailures: config.pruneRepeatedFailures !== false,
    minSuccesses:
      Number.isInteger(config.minSuccesses) && config.minSuccesses >= 1
        ? config.minSuccesses
        : 1,
    redactInputPayload: config.redactInputPayload !== false,
    staleInputAfterTurns:
      Number.isInteger(config.staleInputAfterTurns) && config.staleInputAfterTurns > 0
        ? config.staleInputAfterTurns
        : 0,
    shellExitReliable: config.shellExitReliable !== false,
    shellFailureDetection: SHELL_FAILURE_DETECTION_MODES.includes(config.shellFailureDetection)
      ? config.shellFailureDetection
      : DEFAULT_SHELL_FAILURE_DETECTION,
    extraBarrierOrders: Array.isArray(config.extraBarrierOrders)
      ? config.extraBarrierOrders
          .filter(
            (item) => item && Number.isFinite(item.order) && !readOnlyTools.has(item.tool),
          )
          .map((item) => item.order)
      : [],
    protectedTools: keepStrings(config.protectedTools),
    protectedFilePatterns: keepStrings(config.protectedFilePatterns),
  };
}

function hasCancellationMetadata(record) {
  const metadata = record?.metadata;
  return (
    isPlainObject(metadata) &&
    (metadata.cancelled === true || metadata.canceled === true || metadata.aborted === true)
  );
}

const isShellTool = (tool) => typeof tool === "string" && SHELL_TOOLS.includes(tool);

function isConfirmedError(record) {
  return (
    record?.status === "error" &&
    typeof record.error === "string" &&
    record.error.trim().length > 0
  );
}

/** Completed shell call with structured non-zero exit (cancellation excluded). */
function isShellExitError(record) {
  return (
    !!record &&
    isShellTool(record.tool) &&
    record.status === "completed" &&
    !hasCancellationMetadata(record) &&
    hasHardFailureMetadata(record.metadata)
  );
}

/** Hard failure encoded only in output; inspection-only commands are data, not verdicts. */
function detectShellFailure(record) {
  if (!record || !isShellTool(record.tool) || record.status !== "completed") return false;
  const output = typeof record.output === "string" ? record.output : "";
  if (!output || isReadOnlyShellCommand(record.args?.command)) return false;
  return DEFAULT_SHELL_FAILURE_PATTERNS.some((pattern) => pattern.test(output));
}

/** Completed shell result is not proof of success when exit status is unreliable. */
function isUnverifiedShellSuccess(record, options) {
  return (
    !options.shellExitReliable &&
    record?.status === "completed" &&
    isShellTool(record.tool) &&
    !hasFailureMetadata(record.metadata) &&
    !(typeof record.error === "string" && record.error.trim().length > 0)
  );
}

/** Count orders with lowerExclusive < order < upperExclusive in O(log n). */
function countBetween(sortedOrders, lowerExclusive, upperExclusive) {
  const firstGreater = (target) => {
    let low = 0;
    let high = sortedOrders.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (sortedOrders[mid] <= target) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const start = firstGreater(lowerExclusive);
  let low = start;
  let high = sortedOrders.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sortedOrders[mid] < upperExclusive) low = mid + 1;
    else high = mid;
  }
  return low - start;
}

/** Completed write success: diagnostics don't veto it, hard failures do. */
function isVerifiedWriteSuccess(record) {
  if (!record || record.status !== "completed") return false;
  if (typeof record.error === "string" && record.error.trim().length > 0) return false;
  return !hasHardFailureMetadata(record.metadata);
}

/** Precompute state-change/write-success timelines once. */
function buildBarrierTimeline(records, options) {
  const stateChangeOrders = [];
  const writeSuccessOrders = [];
  const ordersBySignature = new Map();
  let invalidRecord = false;
  for (const record of records) {
    if (!record || typeof record !== "object") {
      invalidRecord = true;
      continue;
    }
    if (!Number.isFinite(record.order)) continue;
    if (typeof record.tool !== "string" || record.tool.length === 0) {
      stateChangeOrders.push(record.order);
      continue;
    }
    if (options.readOnlyTools.has(record.tool)) continue;
    if (options.writeTools.has(record.tool) && isVerifiedWriteSuccess(record)) {
      writeSuccessOrders.push(record.order);
      if (!options.barrierWriteTools) continue;
    }
    stateChangeOrders.push(record.order);
  }
  for (const order of options.extraBarrierOrders ?? []) stateChangeOrders.push(order);
  stateChangeOrders.sort((left, right) => left - right);
  writeSuccessOrders.sort((left, right) => left - right);
  return { stateChangeOrders, writeSuccessOrders, ordersBySignature, invalidRecord };
}

function barrierReason(candidate, newer, options, timeline) {
  if (!options.preserveOnStateChanges) return "";
  if (timeline.invalidRecord) return "unknown_intervening_record";
  const all = countBetween(timeline.stateChangeOrders, candidate.order, newer.order);
  if (all === 0) return "";
  const retries = timeline.ordersBySignature.get(candidate.signature) ?? [];
  let sameOperation = countBetween(retries, candidate.order, newer.order);
  // For a read-only candidate, a confirmed write in between is the repair itself.
  if (options.readOnlyTools.has(candidate.record?.tool)) sameOperation += countBetween(timeline.writeSuccessOrders, candidate.order, newer.order);
  return all > sameOperation ? "intervening_state_change" : "";
}

const validCommon = (record) =>
  typeof record.tool === "string" &&
  record.tool.length > 0 &&
  typeof record.id === "string" &&
  record.id.length > 0 &&
  Number.isFinite(record.order) &&
  isPlainObject(record.args) &&
  record.env &&
  typeof record.env.cwd === "string" &&
  record.env.cwd.length > 0;

function candidateError(record, stats, signature, options, source) {
  const field = source?.field === "output" ? "output" : "error";
  if (typeof record.tool !== "string" || record.tool.length === 0) {
    increment(stats.skippedReasons, "invalid_tool");
    return null;
  }
  if (typeof record.id !== "string" || record.id.length === 0) {
    increment(stats.skippedReasons, "invalid_call_id");
    return null;
  }
  if (!Number.isFinite(record.order)) {
    increment(stats.skippedReasons, "invalid_order");
    return null;
  }
  if (!isPlainObject(record.args)) {
    increment(stats.skippedReasons, "invalid_args");
    return null;
  }
  if (!record.env || typeof record.env.cwd !== "string" || record.env.cwd.length === 0) {
    increment(stats.skippedReasons, "missing_environment");
    return null;
  }
  const text = field === "output" ? record.output : record.error;
  if (typeof text !== "string" || text.length === 0) {
    increment(stats.skippedReasons, "empty_output");
    return null;
  }
  if (isPrunedOutput(text)) {
    increment(stats.skippedReasons, "already_pruned");
    return null;
  }
  const protectReason = protectedReason(record, options);
  if (protectReason) {
    increment(stats.skippedReasons, protectReason);
    return null;
  }
  if (!signature) {
    increment(stats.skippedReasons, "invalid_args");
    return null;
  }
  return {
    record,
    signature,
    field,
    errorText: text,
    userSegment: Number.isFinite(record?.userSegment) ? record.userSegment : 0,
    turn: Number.isFinite(record.turn) ? record.turn : 0,
    order: record.order,
    blockedReason: "",
    rule1Reason: "",
    decided: false,
  };
}

function successRecord(record, stats, signature) {
  if (!validCommon(record) || !signature) {
    increment(stats.skippedReasons, "invalid_success");
    return null;
  }
  return {
    record,
    signature,
    order: record.order,
    userSegment: Number.isFinite(record?.userSegment) ? record.userSegment : 0,
  };
}

/** Pure Error Purge rule engine. */
export function planErrorPurge(records, config = {}) {
  config = config ?? {};
  const options = normalizeOptions(config);
  const stats = createErrorPurgeStats();
  stats.enabled = options.enabled;
  stats.shellExitReliable = options.shellExitReliable;
  stats.shellFailureDetection = options.shellFailureDetection;
  if (!Array.isArray(records)) {
    increment(stats.skippedReasons, "invalid_input");
    return { decisions: [], stats };
  }
  stats.recordsTotal = records.length;
  if (!options.enabled) {
    increment(stats.skippedReasons, "disabled", records.length);
    return { decisions: [], stats };
  }
  // First pass: classify and collect tools that actually have confirmed errors.
  const classifications = new Array(records.length);
  const shellExitFlags = new Array(records.length).fill(false);
  const shellFailureFlags = new Array(records.length).fill(false);
  const candidateTools = new Set();
  const addCandidateTool = (record) => {
    if (typeof record.tool === "string" && record.tool.length > 0) candidateTools.add(record.tool);
  };
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record || typeof record !== "object") {
      classifications[index] = "invalid";
      increment(stats.skippedReasons, "invalid_record");
      continue;
    }
    if (isConfirmedError(record) && !hasCancellationMetadata(record)) {
      classifications[index] = "error";
      stats.confirmedErrorCount += 1;
      addCandidateTool(record);
      continue;
    }
    const shellFailure = detectShellFailure(record);
    const shellExit = isShellExitError(record);
    shellFailureFlags[index] = shellFailure;
    shellExitFlags[index] = shellExit;
    // Structured exit status is stronger evidence than output text.
    if (shellExit) {
      classifications[index] = "error";
      stats.confirmedErrorCount += 1;
      stats.shellFailureCount += 1;
      addCandidateTool(record);
      continue;
    }
    if (shellFailure && options.shellFailureDetection === "error" && !hasCancellationMetadata(record)) {
      classifications[index] = "error";
      stats.confirmedErrorCount += 1;
      stats.shellFailureCount += 1;
      addCandidateTool(record);
      continue;
    }
    if (isConfirmedSuccess(record)) {
      if (shellFailure && options.shellFailureDetection === "ambiguous") {
        classifications[index] = "ambiguous";
        stats.shellFailureCount += 1;
        continue;
      }
      if (isUnverifiedShellSuccess(record, options)) {
        classifications[index] = "unverified_shell";
        stats.unverifiedShellCount += 1;
        continue;
      }
      classifications[index] = "success";
      continue;
    }
    if (shellFailure) stats.shellFailureCount += 1;
    classifications[index] = "ambiguous";
  }
  const timeline = buildBarrierTimeline(records, options);
  const candidates = [];
  const successesBySignature = new Map();
  const successOrdersByTool = new Map();
  // Register signatures of barriers too so retries of the candidate's own
  // operation are subtracted from "intervening state change" counts.
  const registerSignature = (record) => {
    if (
      !Number.isFinite(record.order) ||
      !isPlainObject(record.args) ||
      !record.env ||
      typeof record.env.cwd !== "string" ||
      record.env.cwd.length === 0
    ) {
      return "";
    }
    let signature = "";
    try {
      signature = buildOperationSignature(record);
    } catch {
      return "";
    }
    if (signature && !options.readOnlyTools.has(record.tool)) {
      const list = timeline.ordersBySignature.get(signature);
      if (list) list.push(record.order);
      else timeline.ordersBySignature.set(signature, [record.order]);
    }
    return signature;
  };
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const kind = classifications[index];
    if (kind === "invalid") continue;
    if (kind === "unverified_shell" || kind === "ambiguous") {
      if (candidateTools.has(record.tool)) registerSignature(record);
      if (kind === "unverified_shell") continue;
      stats.ambiguousResultCount += 1;
      continue;
    }
    if (kind === "success" && !candidateTools.has(record.tool)) continue;
    if (kind === "error" && (typeof record.tool !== "string" || record.tool.length === 0)) {
      const candidate = candidateError(record, stats, "", options);
      if (candidate) candidates.push(candidate);
      continue;
    }
    if (!candidateTools.has(record.tool)) continue;
    const signature = registerSignature(record);
    if (kind === "error") {
      const source =
        shellExitFlags[index] || shellFailureFlags[index] ? { field: "output" } : undefined;
      const candidate = candidateError(record, stats, signature, options, source);
      if (candidate) candidates.push(candidate);
      continue;
    }
    const success = successRecord(record, stats, signature);
    if (!success) continue;
    const list = successesBySignature.get(success.signature);
    if (list) list.push(success);
    else successesBySignature.set(success.signature, [success]);
    const orders = successOrdersByTool.get(record.tool);
    if (orders) orders.push(success.order);
    else successOrdersByTool.set(record.tool, [success.order]);
  }
  for (const list of timeline.ordersBySignature.values()) list.sort((a, b) => a - b);
  const decisions = [];
  const prunableOrders = new Set();
  const decide = (
    candidate,
    keeper,
    kind,
    confidence,
    replacement,
    redactionOverride,
    inputPlaceholderOverride,
  ) => {
    const errorSaved = estimateTokens(candidate.errorText) - estimateTokens(replacement);
    const replaceError = errorSaved > 0;
    const inputPlaceholder = inputPlaceholderOverride ?? options.inputPlaceholder;
    const redaction =
      redactionOverride !== undefined
        ? redactionOverride
        : options.redactInputPayload
          ? redactErrorInput(candidate.record.args, inputPlaceholder)
          : null;
    const inputSaved = redaction ? redaction.savedTokens : 0;
    const estimatedTokensSaved = (replaceError ? errorSaved : 0) + inputSaved;
    if (estimatedTokensSaved <= 0) {
      if (!candidate.blockedReason) candidate.blockedReason = "no_token_benefit";
      return false;
    }
    const decision = {
      id: candidate.record.id,
      kind,
      confidence,
      tool: candidate.record.tool,
      order: candidate.order,
      keeperId: keeper?.record?.id,
      keeperOrder: keeper?.order,
      field: candidate.field ?? "error",
      expectedValue: candidate.errorText,
      replacement: replaceError ? replacement : candidate.errorText,
      replaceError,
      estimatedTokensSaved,
    };
    if (redaction) {
      decision.expectedInput = candidate.record.args;
      decision.redactedInput = redaction.input;
      decision.inputPlaceholder = inputPlaceholder;
      stats.inputRedactedCount += 1;
    }
    decisions.push(decision);
    candidate.decided = true;
    stats.tokenSavingsEstimated += estimatedTokensSaved;
    if (confidence === HIGH_CONFIDENCE) stats.highConfidencePruneCount += 1;
    else stats.mediumConfidencePruneCount += 1;
    increment(stats.decisionKinds, kind);
    return true;
  };
  // Rule 1: a later equivalent success supersedes an earlier failure.
  for (const candidate of candidates) {
    const allSuccesses = successesBySignature.get(candidate.signature);
    if (!allSuccesses || allSuccesses.length === 0) {
      if (!candidate.rule1Reason) {
        const orders = successOrdersByTool.get(candidate.record.tool) ?? [];
        candidate.rule1Reason = orders.some((order) => order > candidate.order)
          ? "later_success_args_changed"
          : "no_success_for_signature";
      }
      continue;
    }
    const laterSuccesses = allSuccesses.filter((success) => success.order > candidate.order);
    if (laterSuccesses.length === 0) {
      if (!candidate.rule1Reason) candidate.rule1Reason = "success_only_before_error";
      continue;
    }
    stats.potentialSupersedeCount += 1;
    prunableOrders.add(candidate.order);
    let blockedReason = "";
    const qualifying = [];
    for (const success of laterSuccesses) {
      if (options.preserveAcrossUserTurns && success.userSegment !== candidate.userSegment) {
        if (!blockedReason) blockedReason = "across_user_turn";
        continue;
      }
      const barrier = barrierReason(candidate, success.record, options, timeline);
      if (barrier) {
        if (!blockedReason) blockedReason = barrier;
        continue;
      }
      qualifying.push(success);
    }
    if (qualifying.length >= options.minSuccesses) {
      decide(
        candidate,
        qualifying[qualifying.length - 1],
        "superseded_by_success",
        HIGH_CONFIDENCE,
        options.placeholder,
      );
    } else if (!blockedReason) {
      blockedReason = "insufficient_successes";
    }
    if (!candidate.decided && blockedReason && !candidate.blockedReason) candidate.blockedReason = blockedReason;
  }
  // Rule 2: repeated identical failures keep the newest equivalent failure.
  if (options.pruneRepeatedFailures) {
    const groups = new Map();
    for (const candidate of candidates) {
      if (candidate.decided) continue;
      let byError = groups.get(candidate.signature);
      if (!byError) {
        byError = new Map();
        groups.set(candidate.signature, byError);
      }
      const list = byError.get(candidate.errorText);
      if (list) list.push(candidate);
      else byError.set(candidate.errorText, [candidate]);
    }
    for (const byError of groups.values()) {
      for (const group of byError.values()) {
        if (group.length < 2) continue;
        for (const member of group) prunableOrders.add(member.order);
        group.sort((left, right) => left.order - right.order);
        const keeper = group[group.length - 1];
        for (const candidate of group.slice(0, -1)) {
          if (candidate.decided) continue;
          if (
            options.preserveRepeatedFailuresAcrossUserTurns &&
            candidate.userSegment !== keeper.userSegment
          ) {
            if (!candidate.blockedReason) candidate.blockedReason = "across_user_turn";
            continue;
          }
          const barrier = barrierReason(candidate, keeper.record, options, timeline);
          if (barrier) {
            if (!candidate.blockedReason) candidate.blockedReason = barrier;
            continue;
          }
          decide(candidate, keeper, "duplicate_failure", MEDIUM_CONFIDENCE, options.duplicatePlaceholder);
        }
        if (!keeper.decided && !keeper.blockedReason) keeper.blockedReason = "latest_failure_retained";
      }
    }
  } else {
    const seen = new Map();
    for (const candidate of candidates) {
      if (candidate.decided) continue;
      let byError = seen.get(candidate.signature);
      if (!byError) {
        byError = new Set();
        seen.set(candidate.signature, byError);
      }
      if (byError.has(candidate.errorText) && !candidate.blockedReason) candidate.blockedReason = "repeated_failures_disabled";
      byError.add(candidate.errorText);
    }
  }
  // Optional turn-age rule: redact old failed inputs while keeping the error.
  if (options.redactInputPayload && options.staleInputAfterTurns > 0) {
    let latestTurn = 0;
    for (const record of records) {
      if (record && Number.isFinite(record.turn)) latestTurn = Math.max(latestTurn, record.turn);
    }
    for (const candidate of candidates) {
      if (candidate.decided) continue;
      if (latestTurn - candidate.turn < options.staleInputAfterTurns) continue;
      const redaction = redactErrorInput(candidate.record.args, options.staleInputPlaceholder);
      if (!redaction) continue;
      if (
        decide(
          candidate,
          null,
          "stale_failure_input",
          MEDIUM_CONFIDENCE,
          candidate.errorText,
          redaction,
          options.staleInputPlaceholder,
        )
      ) {
        prunableOrders.add(candidate.order);
      }
    }
  }
  for (const candidate of candidates) {
    if (candidate.decided) continue;
    increment(
      stats.skippedReasons,
      candidate.blockedReason || candidate.rule1Reason || "no_superseding_evidence",
    );
  }
  decisions.sort((left, right) => left.order - right.order);
  stats.candidateCount = candidates.length;
  stats.eligibleCount = candidates.length;
  stats.markedCount = decisions.length;
  stats.prunableCount = prunableOrders.size;
  stats.plannedPruneCount = decisions.length;
  stats.preservedCount = Math.max(0, candidates.length - decisions.length);
  return { decisions, stats };
}
