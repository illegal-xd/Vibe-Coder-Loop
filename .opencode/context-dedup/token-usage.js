/**
 * Token usage measurement and JSONL record schema (schema_version 4). Pure
 * module. Normalized accounting model: input_tokens = uncached + cache read +
 * cache write; output_tokens includes reasoning; total_tokens = runtime total
 * when present else derived input+output. Every measurement carries provenance;
 * prompts, tool outputs, raw responses, error text, paths and credentials are
 * never recorded.
 */

import { countCodePoints, textTokenUnits } from "./core.js";

export { countCodePoints };

export const TOKEN_USAGE_SCHEMA_VERSION = 4;
export const TOKEN_USAGE_EVENT_TYPE = "model_request_usage";
export const TOKEN_ESTIMATOR_ID = "char_weight_v1";

export const SOURCE = Object.freeze({
  PROVIDER_USAGE: "provider_usage",
  PROVIDER_DERIVED: "provider_usage_derived",
  TOKENIZER: "tokenizer_estimate",
  ESTIMATED_TOKENS_FROM_CHARS: "estimated_tokens_from_chars",
  CHAR_COUNT: "estimated_char_count",
  UNAVAILABLE: "unavailable",
});

export const USAGE_STATUS = Object.freeze([
  "actual",
  "partial",
  "missing",
  "unverified",
  "estimated",
]);

export function unavailableMeasure() {
  return { value: null, source: SOURCE.UNAVAILABLE };
}

/** Finite non-negative numbers only; anything else becomes unavailable, never zero. */
export function measure(value, source = SOURCE.UNAVAILABLE) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return unavailableMeasure();
  return { value: Math.round(value), source };
}

function safeJson(value) {
  if (value === undefined) return "";
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

export function estimateTextTokens(text) {
  return typeof text === "string" && text.length > 0 ? Math.ceil(textTokenUnits(text)) : 0;
}

export function estimateFromUnits(units) {
  if (typeof units !== "number" || !Number.isFinite(units) || units < 0) return unavailableMeasure();
  return measure(Math.ceil(units), SOURCE.ESTIMATED_TOKENS_FROM_CHARS);
}

function partTokenUnits(part) {
  if (!part || typeof part !== "object") return 0;
  if (part.type === "text") return typeof part.text === "string" ? textTokenUnits(part.text) : 0;
  if (part.type === "subtask") return typeof part.prompt === "string" ? textTokenUnits(part.prompt) : 0;
  if (part.type === "tool") {
    const state = part.state;
    if (!state || typeof state !== "object") return 0;
    let units = 0;
    if (typeof state.output === "string") units += textTokenUnits(state.output);
    if (typeof state.error === "string") units += textTokenUnits(state.error);
    if (state.input !== undefined) units += textTokenUnits(safeJson(state.input));
    return units;
  }
  return 0;
}

/** Weighted units of the message-visible request parts (not system/schema payloads). */
export function messagesTokenUnits(messages) {
  if (!Array.isArray(messages)) return null;
  let units = 0;
  for (const message of messages) {
    const parts = message && Array.isArray(message.parts) ? message.parts : [];
    for (const part of parts) units += partTokenUnits(part);
  }
  return units;
}

export function estimateMessagesTokens(messages) {
  const units = messagesTokenUnits(messages);
  return units === null ? null : estimateFromUnits(units);
}

function nonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Extract provider-reported usage from a runtime assistant message.
 * `tokens.input` is the uncached prompt portion; `tokens.output` is the visible
 * output (older runtimes: completion total); `tokens.total` is authoritative
 * when present, and `total - input_total` normalizes both runtime schemas.
 */
export function extractProviderUsage(info, options = {}) {
  const transport =
    typeof options.transport === "string" && options.transport.length > 0
      ? options.transport
      : SOURCE.UNAVAILABLE;
  const terminal = options.terminal !== false;
  const errors = [];
  const usage = {
    provider: null,
    model: null,
    transport,
    usage_status: "missing",
    input_tokens: unavailableMeasure(),
    output_tokens: unavailableMeasure(),
    total_tokens: unavailableMeasure(),
    cached_input_tokens: unavailableMeasure(),
    uncached_input_tokens: unavailableMeasure(),
    reasoning_tokens: unavailableMeasure(),
    errors,
  };
  if (!terminal) {
    errors.push("stream_ended_without_usage");
    return usage;
  }
  if (!info || typeof info !== "object") {
    errors.push("message_info_missing");
    return usage;
  }
  if (typeof info.providerID === "string" && info.providerID.length > 0) usage.provider = info.providerID;
  if (typeof info.modelID === "string" && info.modelID.length > 0) usage.model = info.modelID;
  const tokens = info.tokens;
  if (!tokens || typeof tokens !== "object") {
    errors.push("usage_missing");
    return usage;
  }
  const uncachedInput = nonNegativeNumber(tokens.input);
  const runtimeOutput = nonNegativeNumber(tokens.output);
  const reasoning = nonNegativeNumber(tokens.reasoning);
  const cache = tokens.cache;
  const cacheRead = cache && typeof cache === "object" ? nonNegativeNumber(cache.read) : null;
  const cacheWrite = cache && typeof cache === "object" ? nonNegativeNumber(cache.write) : null;
  const reportedTotal = nonNegativeNumber(tokens.total);
  if (uncachedInput !== null) usage.uncached_input_tokens = measure(uncachedInput, SOURCE.PROVIDER_USAGE);
  if (cacheRead !== null) usage.cached_input_tokens = measure(cacheRead, SOURCE.PROVIDER_USAGE);
  if (cacheWrite !== null) usage.cache_write_tokens = measure(cacheWrite, SOURCE.PROVIDER_USAGE);
  if (reasoning !== null) usage.reasoning_tokens = measure(reasoning, SOURCE.PROVIDER_USAGE);
  const inputTotal =
    uncachedInput !== null && cacheRead !== null && cacheWrite !== null
      ? uncachedInput + cacheRead + cacheWrite
      : null;
  let outputTotal = null;
  let consistency = "unavailable";
  let validationRule = null;
  if (reportedTotal !== null) {
    usage.total_tokens = measure(reportedTotal, SOURCE.PROVIDER_USAGE);
    if (inputTotal === null) {
      errors.push("input_total_unverified");
      consistency = "unverified";
      validationRule = "input_total_unverified";
    } else if (reportedTotal < inputTotal) {
      errors.push("total_lt_input_total");
      consistency = "mismatch";
      validationRule = "total_lt_input_total";
    } else {
      outputTotal = reportedTotal - inputTotal;
      if (runtimeOutput !== null && reasoning !== null) {
        const outputPlusReasoning = runtimeOutput + reasoning;
        if (outputTotal === outputPlusReasoning) {
          consistency = "total_equals_input_plus_output_plus_reasoning";
        } else if (outputTotal === runtimeOutput) {
          consistency = "total_equals_input_plus_output";
        } else {
          errors.push("total_component_mismatch");
          consistency = "mismatch";
          validationRule = "total_component_mismatch";
        }
      } else {
        errors.push("output_component_missing");
        consistency = "unverified";
        validationRule = "output_component_missing";
      }
    }
  } else if (inputTotal !== null && runtimeOutput !== null && reasoning !== null) {
    if (reasoning === 0) {
      outputTotal = runtimeOutput;
      usage.total_tokens = measure(inputTotal + outputTotal, SOURCE.PROVIDER_DERIVED);
      consistency = "derived_reasoning_zero";
    } else {
      errors.push("total_missing_reasoning_scope_unknown");
      consistency = "unverified";
      validationRule = "total_missing_reasoning_scope_unknown";
    }
  } else if (inputTotal === null) {
    errors.push("input_total_unverified");
    consistency = "unverified";
    validationRule = "input_total_unverified";
  } else {
    errors.push("total_missing");
    consistency = "missing";
  }
  if (inputTotal !== null) usage.input_tokens = measure(inputTotal, SOURCE.PROVIDER_DERIVED);
  if (outputTotal !== null) usage.output_tokens = measure(outputTotal, SOURCE.PROVIDER_DERIVED);
  // Keep raw values only for diagnostics when validation could not complete.
  const components = [uncachedInput, cacheRead, cacheWrite, runtimeOutput, reasoning].filter(
    (value) => value !== null,
  );
  if (validationRule !== null && components.length > 0) {
    usage.validation = {
      rule: validationRule,
      raw: {
        input: uncachedInput,
        output: runtimeOutput,
        reasoning,
        cache_read: cacheRead,
        cache_write: cacheWrite,
        total: reportedTotal,
      },
      derived: { input_total: inputTotal, output_total: outputTotal },
    };
  }
  const allZero =
    (components.length > 0 && components.every((value) => value === 0)) ||
    (components.length === 0 && reportedTotal === 0);
  const fullyClassified =
    inputTotal !== null &&
    outputTotal !== null &&
    runtimeOutput !== null &&
    reasoning !== null;
  if (allZero) {
    errors.push("usage_zero_unverified");
    usage.usage_status = "unverified";
  } else if (consistency === "mismatch") {
    usage.usage_status = "unverified";
  } else if (
    fullyClassified &&
    (consistency === "total_equals_input_plus_output_plus_reasoning" ||
      consistency === "total_equals_input_plus_output" ||
      consistency === "derived_reasoning_zero")
  ) {
    usage.usage_status = "actual";
  } else if (components.length > 0 || reportedTotal !== null) {
    usage.usage_status = "partial";
  } else {
    usage.usage_status = "missing";
    errors.push("usage_missing");
  }
  return usage;
}

function intOrNull(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

// Skip-reason buckets aligned one-to-one with a funnel boundary, so a reason
// can never describe a record the funnel has not reached yet.
const RECORD_SCAN_REASONS = new Set([
  "unsupported_tool", "not_completed", "empty_output", "shell_failure",
  "already_pruned", "invalid_args", "missing_environment", "invalid_order",
  "duplicate_call_id", "invalid_record", "invalid_tool", "invalid_call_id",
  "invalid_success", "invalid_input", "invalid_messages", "disabled",
  "protected_tool", "protected_path", "write_unresolved_path", "read_unresolved_path",
  "missing_description", "missing_output", "directory", "unparsed_output",
  "missing_args", "missing_old_string", "missing_file_path", "duplicate_definition",
]);

const ELIGIBILITY_REASONS = new Set([
  "unique_signature", "same_signature_different_output", "same_target_args_changed",
  "no_success_for_signature", "later_success_args_changed", "success_only_before_error",
  "no_superseding_read", "read_not_full", "read_before_write", "retained_latest_full_write",
  "already_slim", "no_change", "path_normalize_failed", "empty_relative_path",
  "not_line_range", "literal_match", "file_unreadable", "range_out_of_bounds",
  "empty_range", "ambiguous_range",
]);

const APPLICATION_REASONS = new Set([
  "apply_location_mismatch", "apply_state_mismatch", "apply_already_pruned",
  "apply_target_missing", "apply_no_change", "apply_validation_failed",
  "apply_array_mutation_failed", "preview", "output_read_only", "args_read_only",
]);

function partitionSkippedReasons(reasons) {
  const buckets = { record_scan: {}, eligible: {}, candidate: {}, application: {} };
  if (!reasons || typeof reasons !== "object") return buckets;
  for (const [key, value] of Object.entries(reasons)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    const rounded = Math.round(value);
    if (RECORD_SCAN_REASONS.has(key)) buckets.record_scan[key] = rounded;
    else if (ELIGIBILITY_REASONS.has(key)) buckets.eligible[key] = rounded;
    else if (APPLICATION_REASONS.has(key)) buckets.application[key] = rounded;
    else buckets.candidate[key] = rounded;
  }
  return buckets;
}

/** Prompt region each strategy's removals live in. */
export const STRATEGY_SCOPE = Object.freeze({
  deduplication: "messages",
  error_purge: "messages",
  supersede_writes: "messages",
  tool_descriptions: "tool_schema",
  compact_read: "tool_result",
  line_range_edit: "model_output",
});

const STRATEGY_ORDER = Object.freeze([
  "deduplication",
  "error_purge",
  "supersede_writes",
  "tool_descriptions",
  "compact_read",
  "line_range_edit",
]);

/** One strategy's funnel summary (counts share the records/decisions unit). */
function strategySummary(stats, fallbackEnabled, scope = null) {
  if (!stats || typeof stats !== "object") return null;
  const changedItems = intOrNull(stats.changedCount) ?? intOrNull(stats.prunedCount) ?? 0;
  const eligibleItems = intOrNull(stats.eligibleCount) ?? intOrNull(stats.candidateCount) ?? 0;
  const candidateItems =
    intOrNull(stats.prunableCount) ?? intOrNull(stats.candidateCount) ?? eligibleItems;
  const markedItems =
    intOrNull(stats.markedCount) ?? intOrNull(stats.plannedPruneCount) ?? changedItems;
  const removed = nonNegativeNumber(stats.tokenSavingsEstimated);
  const summary = {
    enabled: stats.enabled !== false && fallbackEnabled !== false,
    preview: stats.preview === true,
    scope,
    scanned_records: intOrNull(stats.recordsTotal) ?? 0,
    eligible_items: eligibleItems,
    candidate_items: candidateItems,
    marked_items: markedItems,
    changed_items: changedItems,
    removed_items: changedItems,
    preserved_items: Math.max(0, candidateItems - changedItems),
    removed_tokens:
      removed !== null
        ? measure(removed, SOURCE.ESTIMATED_TOKENS_FROM_CHARS)
        : unavailableMeasure(),
    skipped: partitionSkippedReasons(stats.skippedReasons),
  };
  if (stats.observedReadCount !== undefined || stats.fileMatchCount !== undefined) {
    summary.writes = {
      confirmed: intOrNull(stats.confirmedWriteCount) ?? 0,
      ambiguous: intOrNull(stats.ambiguousWriteCount) ?? 0,
      eligible: eligibleItems,
      file_matches: intOrNull(stats.fileMatchCount) ?? 0,
      version_verified: intOrNull(stats.versionVerifiedCount) ?? 0,
      marked: markedItems,
      changed: changedItems,
    };
    const writeChainMatches = intOrNull(stats.writeChainMatchCount) ?? 0;
    if (writeChainMatches > 0) summary.writes.write_chain_matches = writeChainMatches;
    const writeChainFallback = intOrNull(stats.writeChainOrderFallbackCount) ?? 0;
    if (writeChainFallback > 0) summary.writes.order_fallback_used = writeChainFallback;
    summary.reads = {
      observed: intOrNull(stats.observedReadCount) ?? 0,
      full: intOrNull(stats.fullReadCount) ?? 0,
      rejected_reasons: sanitizeReasonMap(stats.readRejectedReasons),
    };
    // Evidence gaps only appear when they occurred.
    const missingWriteEnd = intOrNull(stats.missingWriteEndCount) ?? 0;
    if (missingWriteEnd > 0) summary.writes.missing_end_time = missingWriteEnd;
    const missingReadStart = intOrNull(stats.missingReadStartCount) ?? 0;
    if (missingReadStart > 0) summary.reads.missing_start_time = missingReadStart;
    const missingEofProof = intOrNull(stats.readMissingEofProofCount) ?? 0;
    if (missingEofProof > 0) summary.reads.missing_eof_proof = missingEofProof;
    const orderFallbackUsed = intOrNull(stats.orderFallbackCount) ?? 0;
    if (orderFallbackUsed > 0) summary.reads.order_fallback_used = orderFallbackUsed;
  }
  return summary;
}

function sanitizeReasonMap(value) {
  const result = {};
  if (!value || typeof value !== "object") return result;
  for (const [key, count] of Object.entries(value)) {
    const rounded = intOrNull(count) ?? 0;
    if (rounded > 0) result[String(key).slice(0, 64)] = rounded;
  }
  return result;
}

/**
 * Attribute removals sequentially in execution order. The pruning domains are
 * disjoint, so summation never double counts; unattributed candidates
 * contribute nothing. `slim` carries hook-based strategy counters.
 */
export function summarizePruning(stats, slim = null) {
  if (!stats || typeof stats !== "object") {
    if (!slim) return null;
    stats = { deduplicationEnabled: false };
  }
  const deduplication = strategySummary(
    {
      enabled: stats.deduplicationEnabled,
      preview: stats.preview,
      recordsTotal: stats.recordsTotal,
      candidateCount: stats.candidateCount,
      eligibleCount: stats.eligibleCount,
      prunableCount: stats.duplicateCandidateCount,
      markedCount: stats.markedCount ?? stats.plannedPruneCount,
      prunedCount: stats.prunedCount,
      tokenSavingsEstimated: stats.tokenSavingsEstimated,
      skippedReasons: stats.skippedReasons,
    },
    stats.deduplicationEnabled,
    STRATEGY_SCOPE.deduplication,
  );
  const byKey = {
    deduplication,
    error_purge: strategySummary(stats.errorPurge, undefined, STRATEGY_SCOPE.error_purge),
    supersede_writes: strategySummary(
      stats.supersedeWrites,
      undefined,
      STRATEGY_SCOPE.supersede_writes,
    ),
    tool_descriptions: strategySummary(
      slim?.toolDescriptions,
      undefined,
      STRATEGY_SCOPE.tool_descriptions,
    ),
    compact_read: strategySummary(slim?.compactRead, undefined, STRATEGY_SCOPE.compact_read),
    line_range_edit: strategySummary(
      slim?.lineRangeEdit,
      undefined,
      STRATEGY_SCOPE.line_range_edit,
    ),
  };
  if (byKey.tool_descriptions && (slim?.toolDescriptions?.descriptionTokensBefore ?? 0) > 0) {
    byKey.tool_descriptions.description_tokens = {
      before: measure(
        slim.toolDescriptions.descriptionTokensBefore,
        SOURCE.ESTIMATED_TOKENS_FROM_CHARS,
      ),
      after: measure(
        slim.toolDescriptions.descriptionTokensAfter ?? 0,
        SOURCE.ESTIMATED_TOKENS_FROM_CHARS,
      ),
    };
  }
  const parts = STRATEGY_ORDER.map((key) => byKey[key]).filter(Boolean);
  if (parts.length === 0) return null;
  let total = 0;
  let measured = true;
  for (const part of parts) {
    if (part.removed_items > 0 && part.removed_tokens.value === null) {
      measured = false;
      break;
    }
    total += part.removed_tokens.value ?? 0;
  }
  const scopeTotals = {};
  for (const key of STRATEGY_ORDER) {
    const part = byKey[key];
    if (!part) continue;
    const scope = STRATEGY_SCOPE[key];
    const bucket = scopeTotals[scope] ?? { total: 0, measured: true };
    if (part.removed_items > 0 && part.removed_tokens.value === null) bucket.measured = false;
    bucket.total += part.removed_tokens.value ?? 0;
    scopeTotals[scope] = bucket;
  }
  const totalsByScope = {};
  for (const [scope, bucket] of Object.entries(scopeTotals)) {
    totalsByScope[scope] = bucket.measured
      ? measure(bucket.total, SOURCE.ESTIMATED_TOKENS_FROM_CHARS)
      : unavailableMeasure();
  }
  return {
    order: [...STRATEGY_ORDER],
    deduplication: byKey.deduplication ?? null,
    error_purge: byKey.error_purge ?? null,
    supersede_writes: byKey.supersede_writes ?? null,
    tool_descriptions: byKey.tool_descriptions ?? null,
    compact_read: byKey.compact_read ?? null,
    line_range_edit: byKey.line_range_edit ?? null,
    total_removed_tokens: measured
      ? measure(total, SOURCE.ESTIMATED_TOKENS_FROM_CHARS)
      : unavailableMeasure(),
    totals_by_scope: totalsByScope,
    measurement_source: SOURCE.ESTIMATED_TOKENS_FROM_CHARS,
    attribution: "incremental_sequential",
    token_unit: "estimated_tokens_char_weight_v1",
  };
}

function isoOrNull(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

const shortId = (value) => (typeof value === "string" && value.length > 0 ? value : null);

function knownErrors(errors) {
  if (!Array.isArray(errors)) return [];
  const result = [];
  for (const error of errors) {
    if (typeof error === "string" && error.length > 0 && !result.includes(error)) result.push(error.slice(0, 64));
  }
  return result;
}

function measureOrUnavailable(value) {
  if (!value || typeof value !== "object") return unavailableMeasure();
  return measure(value.value, typeof value.source === "string" ? value.source : SOURCE.UNAVAILABLE);
}

function contextEstimate(value) {
  if (!value || typeof value !== "object") return null;
  return {
    value: Number.isFinite(value.value) ? Math.round(value.value) : null,
    source: typeof value.source === "string" ? value.source : SOURCE.UNAVAILABLE,
  };
}

function normalizedValidation(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.rule !== "string" || value.rule.length === 0) return null;
  const raw = value.raw && typeof value.raw === "object" ? value.raw : {};
  const derived = value.derived && typeof value.derived === "object" ? value.derived : {};
  return {
    rule: value.rule.slice(0, 64),
    raw: {
      input: nonNegativeNumber(raw.input),
      output: nonNegativeNumber(raw.output),
      reasoning: nonNegativeNumber(raw.reasoning),
      cache_read: nonNegativeNumber(raw.cache_read),
      cache_write: nonNegativeNumber(raw.cache_write),
      total: nonNegativeNumber(raw.total),
    },
    derived: {
      input_total: nonNegativeNumber(derived.input_total),
      output_total: nonNegativeNumber(derived.output_total),
    },
  };
}

function schemaEstimates(value) {
  if (!value || typeof value !== "object") return null;
  const before = measure(value.before, SOURCE.ESTIMATED_TOKENS_FROM_CHARS);
  const after = measure(value.after, SOURCE.ESTIMATED_TOKENS_FROM_CHARS);
  if (before.value === null && after.value === null) return null;
  return { before, after };
}

/** Downgrade scopes whose claimed removal exceeds the measured region budget. */
function applyRemovalBudget(pruning, budgets) {
  const totals = pruning && typeof pruning === "object" ? pruning.totals_by_scope : null;
  if (!totals || typeof totals !== "object") return { pruning, errors: [] };
  const degraded = [];
  for (const [scope, holder] of Object.entries(totals)) {
    const budget = budgets[scope];
    if (!Number.isFinite(budget) || !holder || typeof holder.value !== "number") continue;
    if (holder.value > budget) degraded.push(scope);
  }
  if (degraded.length === 0) return { pruning, errors: [] };
  const next = { ...pruning, totals_by_scope: { ...totals } };
  for (const scope of degraded) next.totals_by_scope[scope] = unavailableMeasure();
  next.total_removed_tokens = unavailableMeasure();
  for (const key of pruning.order ?? []) {
    const summary = pruning[key];
    if (!summary || !degraded.includes(summary.scope) || !(summary.removed_items > 0)) continue;
    next[key] = { ...summary, removed_tokens: unavailableMeasure() };
  }
  return {
    pruning: next,
    errors: degraded.map((scope) => `removal_exceeds_${String(scope).slice(0, 32)}_budget`),
  };
}

/** Build the versioned record; unknown input keys never reach the log. */
export function buildUsageRecord(input = {}) {
  const usage = input.usage ?? {};
  const estimates = input.context_estimates ?? null;
  const before = estimates ? contextEstimate(estimates.before_pruning) : null;
  const after = estimates ? contextEstimate(estimates.after_pruning) : null;
  const schema = schemaEstimates(input.schema_estimates);
  const budgeted = applyRemovalBudget(input.pruning ?? null, {
    messages: before && Number.isFinite(before.value) ? before.value : null,
    tool_schema:
      schema && schema.before && Number.isFinite(schema.before.value) ? schema.before.value : null,
  });
  const pruning = budgeted.pruning;
  const record = {
    schema_version: TOKEN_USAGE_SCHEMA_VERSION,
    event_type: TOKEN_USAGE_EVENT_TYPE,
    timestamp: isoOrNull(input.timestamp) ?? new Date().toISOString(),
    session_id: shortId(input.session_id),
    request_id: shortId(input.request_id),
    provider: shortId(usage.provider),
    model: shortId(usage.model),
    transport:
      typeof usage.transport === "string" && usage.transport.length > 0
        ? usage.transport
        : SOURCE.UNAVAILABLE,
    usage_status: USAGE_STATUS.includes(usage.usage_status) ? usage.usage_status : "missing",
    input_tokens: measureOrUnavailable(usage.input_tokens),
    output_tokens: measureOrUnavailable(usage.output_tokens),
    total_tokens: measureOrUnavailable(usage.total_tokens),
    cached_input_tokens: measureOrUnavailable(usage.cached_input_tokens),
    uncached_input_tokens: measureOrUnavailable(usage.uncached_input_tokens),
    reasoning_tokens: measureOrUnavailable(usage.reasoning_tokens),
    context_estimates: {
      scope: "messages",
      before_pruning: before,
      after_pruning: after,
      schema,
    },
    pruning,
    errors: knownErrors([
      ...(Array.isArray(usage.errors) ? usage.errors : []),
      ...(input.errors ?? []),
      ...budgeted.errors,
    ]),
  };
  // An explicit cache_write 0 is preserved; an absent field stays absent.
  if (usage.cache_write_tokens) record.cache_write_tokens = measureOrUnavailable(usage.cache_write_tokens);
  if (Number.isInteger(input.attempt) && input.attempt > 1) record.attempt = input.attempt;
  if (typeof input.project === "string" && input.project.length > 0) record.project = input.project;
  if (usage.validation) {
    const validation = normalizedValidation(usage.validation);
    if (validation) record.validation = validation;
  }
  if (before || after || schema || (pruning && pruning.measurement_source)) record.estimator = TOKEN_ESTIMATOR_ID;
  return record;
}

/** One complete JSON object plus newline, or null when the record is unusable. */
export function serializeUsageRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  if (record.schema_version !== TOKEN_USAGE_SCHEMA_VERSION) return null;
  if (record.event_type !== TOKEN_USAGE_EVENT_TYPE) return null;
  if (isoOrNull(record.timestamp) === null) return null;
  try {
    const line = JSON.stringify(record);
    if (typeof line !== "string" || line.includes("\n") || line.includes("\r")) return null;
    return `${line}\n`;
  } catch {
    return null;
  }
}

/** Bounded TTL association between request pruning and the later usage report. */
export function createPendingPruneStore(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : 10 * 60 * 1000;
  const maxSessions = Number.isInteger(options.maxSessions) ? options.maxSessions : 64;
  const clock = typeof options.now === "function" ? options.now : () => Date.now();
  const map = new Map();
  function sweep() {
    const at = clock();
    for (const [key, entry] of map) if (at - entry.at > ttlMs) map.delete(key);
  }
  return {
    set(sessionID, value) {
      if (typeof sessionID !== "string" || sessionID.length === 0) return false;
      sweep();
      map.delete(sessionID);
      map.set(sessionID, { value, at: clock() });
      while (map.size > maxSessions) {
        const oldest = map.keys().next();
        if (oldest.done) break;
        map.delete(oldest.value);
      }
      return true;
    },
    take(sessionID) {
      if (typeof sessionID !== "string" || sessionID.length === 0) return null;
      const entry = map.get(sessionID);
      if (!entry) return null;
      map.delete(sessionID);
      return clock() - entry.at > ttlMs ? null : entry.value;
    },
    size() {
      sweep();
      return map.size;
    },
  };
}

/** Bounded insert-only set used to log each terminal message exactly once. */
export function createSeenIdSet(options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 2048;
  const seen = new Map();
  return {
    has: (id) => seen.has(id),
    add(id) {
      if (typeof id !== "string" || id.length === 0) return false;
      if (seen.has(id)) return false;
      seen.set(id, true);
      while (seen.size > limit) {
        const oldest = seen.keys().next();
        if (oldest.done) break;
        seen.delete(oldest.value);
      }
      return true;
    },
    size: () => seen.size,
  };
}
