/**
 * OpenCode message adapter: never mutates input messages; extracts normalized
 * records, plans strategies, applies replacements to cloned parts, validates
 * the result, and returns the original context on any uncertainty.
 */

import {
  DEFAULT_PLACEHOLDER,
  PRUNE_MARKER,
  byteLength,
  canonicalToolID,
  createStats,
  increment,
  isPlainObject,
  isPrunedOutput,
  planDeduplication,
  textTokenUnits,
} from "./core.js";
import { createErrorPurgeStats, planErrorPurge } from "./error-purge.js";
import {
  CONTENT_KEYS,
  DEFAULT_WRITE_TOOLS,
  createSupersedeWritesStats,
  planSupersedeWrites,
} from "./supersede-writes.js";
import { messagesTokenUnits } from "./token-usage.js";

const TOOL_PART = "tool";
const now =
  typeof performance === "object" && typeof performance.now === "function"
    ? () => performance.now()
    : () => Date.now();

function mergeReasons(target, source) {
  if (!source || typeof source !== "object") return;
  for (const [key, value] of Object.entries(source)) if (Number.isFinite(value) && value > 0) increment(target, key, value);
}

function countDecisionKinds(decisions) {
  const result = {};
  for (const decision of decisions) {
    const kind = typeof decision?.kind === "string" ? decision.kind : "unknown";
    result[kind] = (result[kind] ?? 0) + 1;
  }
  return result;
}

/** Why a later reference blocks this decision, or "" when it does not. */
function referenceSkipReason(index, callId, fromOrderExclusive, toOrderExclusive, mode) {
  if (!index || typeof callId !== "string" || callId.length === 0) return "";
  if (indexHasStrongReference(index, callId, fromOrderExclusive, toOrderExclusive)) return "referenced_later_strong";
  if (mode === "strong") return "";
  return indexHasReference(index, callId, fromOrderExclusive, toOrderExclusive)
    ? "referenced_later_text"
    : "";
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

// Unknown cwd is ambiguous and never falls back to the project directory.
function resolveEnvironment(info) {
  const pathInfo = info?.path && typeof info.path === "object" ? info.path : null;
  const cwd = typeof pathInfo?.cwd === "string" && pathInfo.cwd.length > 0 ? pathInfo.cwd : "";
  if (!cwd) return null;
  const root =
    typeof pathInfo.root === "string" && pathInfo.root.length > 0 ? pathInfo.root : cwd;
  return { cwd, root };
}

/** Extract normalized tool records; any malformed message/part sets structuralFailure. */
export function extractToolRecords(messages) {
  const records = [];
  const locations = new Map();
  const orderedParts = [];
  const skippedReasons = {};
  const unaddressableOrders = [];
  let structuralFailure = "";
  let order = 0;
  let userSegment = 0;
  let turn = 0;
  let hasStepStart = false;
  if (!Array.isArray(messages)) {
    return {
      records, locations, orderedParts, skippedReasons,
      structuralFailure: "invalid_messages", unaddressableOrders,
    };
  }
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    const info = message && typeof message === "object" ? message.info : null;
    if (
      !message || typeof message !== "object" || !info || typeof info !== "object" ||
      typeof info.id !== "string" || info.id.length === 0 ||
      (info.role !== "user" && info.role !== "assistant") || !Array.isArray(message.parts)
    ) {
      increment(skippedReasons, "invalid_message");
      structuralFailure = "invalid_message";
      continue;
    }
    if (info.role === "user") userSegment += 1;
    const environment = resolveEnvironment(info);
    for (let partIndex = 0; partIndex < message.parts.length; partIndex += 1) {
      const part = message.parts[partIndex];
      const partOrder = order;
      order += 1;
      orderedParts.push({ order: partOrder, messageIndex, partIndex, part, userSegment, turn });
      if (!part || typeof part !== "object") continue;
      if (part.type === "step-start") { hasStepStart = true; turn += 1; continue; }
      if (part.type !== TOOL_PART) continue;
      const state = part.state;
      if (
        typeof part.callID !== "string" || part.callID.length === 0 ||
        typeof part.tool !== "string" || part.tool.length === 0 ||
        !state || typeof state !== "object"
      ) {
        increment(skippedReasons, "invalid_tool_part");
        structuralFailure = "invalid_tool_part";
        continue;
      }
      const status = typeof state.status === "string" ? state.status : "unknown";
      const output = typeof state.output === "string" ? state.output : "";
      const error = typeof state.error === "string" ? state.error : "";
      const time =
        state.time && typeof state.time === "object" && !Array.isArray(state.time) ? state.time : null;
      // Host aliases resolve to canonical built-ins; location keeps the raw name.
      const tool = canonicalToolID(part.tool);
      if (locations.has(part.callID)) {
        increment(skippedReasons, "duplicate_call_id");
        if (Number.isFinite(partOrder)) unaddressableOrders.push({ order: partOrder, tool });
        continue;
      }
      records.push({
        id: part.callID, order: partOrder, tool, args: state.input,
        env: environment ?? { cwd: "" }, status, output, error,
        metadata: state.metadata, time, userSegment, turn,
      });
      locations.set(part.callID, {
        messageIndex, partIndex, messageID: info.id,
        partID: typeof part.id === "string" ? part.id : "",
        callID: part.callID, tool: part.tool, status, output, error,
        metadata: state.metadata, userSegment,
      });
    }
  }
  // Hosts without step-start parts age records by user turn instead.
  if (!hasStepStart) for (const record of records) record.turn = record.userSegment;
  return {
    records, locations, orderedParts, skippedReasons, structuralFailure,
    unaddressableOrders, turnFallback: !hasStepStart,
  };
}

export function referencesCallId(orderedParts, callId, fromOrderExclusive, toOrderExclusive) {
  if (!Array.isArray(orderedParts) || typeof callId !== "string" || callId.length === 0) return false;
  const index = buildReferenceIndex(orderedParts, [callId], fromOrderExclusive);
  return indexHasReference(index, callId, fromOrderExclusive, toOrderExclusive);
}

export function referencesCallIdAfter(orderedParts, callId, fromOrderExclusive) {
  return referencesCallId(orderedParts, callId, fromOrderExclusive, Number.POSITIVE_INFINITY);
}

const REGEX_ESCAPE = /[.*+?^${}()|[\]\\]/g;

function escapeRegex(text) {
  return text.replace(REGEX_ESCAPE, "\\$&");
}

/** Text a part contributes to the reference scan, tagged machine/prose. */
function searchableStrings(part, skipPayloadTools) {
  if (!part || typeof part !== "object") return null;
  const candidates = [];
  if (typeof part.text === "string") candidates.push({ text: part.text, machine: false });
  if (part.type === "subtask" && typeof part.prompt === "string") {
    candidates.push({ text: part.prompt, machine: false });
  }
  if (part.type === TOOL_PART) {
    // Write payloads are data, not references; skip serializing them.
    const skipPayload =
      skipPayloadTools instanceof Set &&
      typeof part.tool === "string" &&
      skipPayloadTools.has(canonicalToolID(part.tool));
    if (part.metadata !== undefined && !skipPayload) {
      candidates.push({ text: safeStringify(part.metadata), machine: true });
    }
    const state = part.state;
    if (state && typeof state === "object") {
      if (typeof state.output === "string") candidates.push({ text: state.output, machine: false });
      if (typeof state.error === "string") candidates.push({ text: state.error, machine: false });
      if (state.input !== undefined && !skipPayload) {
        candidates.push({ text: safeStringify(state.input), machine: true });
      }
      if (state.metadata !== undefined && !skipPayload) {
        candidates.push({ text: safeStringify(state.metadata), machine: true });
      }
    }
  }
  return candidates.length > 0 ? candidates : null;
}

/**
 * Map call id -> ascending part orders mentioning it. One alternation regex
 * scans each part once; longest ids first so `call_1` never hides `call_10`.
 */
export function buildReferenceIndex(
  orderedParts,
  callIds,
  startOrderExclusive = -Infinity,
  options = {},
) {
  const refsById = new Map();
  const strongById = new Map();
  const skipPayloadTools =
    options && options.skipPayloadTools instanceof Set ? options.skipPayloadTools : null;
  if (!Array.isArray(orderedParts) || !Array.isArray(callIds) || callIds.length === 0) {
    return { refsById, strongById };
  }
  const unique = new Set();
  for (const id of callIds) if (typeof id === "string" && id.length > 0) unique.add(id);
  if (unique.size === 0) return { refsById, strongById };
  const pattern = new RegExp(
    [...unique]
      .sort((left, right) => right.length - left.length)
      .map(escapeRegex)
      .join("|"),
    "g",
  );
  for (const item of orderedParts) {
    if (!item || !Number.isFinite(item.order) || item.order <= startOrderExclusive) continue;
    const strings = searchableStrings(item.part, skipPayloadTools);
    if (!strings) continue;
    for (const source of strings) {
      const text = source.text;
      if (typeof text !== "string" || text.length === 0) continue;
      pattern.lastIndex = 0;
      let match = pattern.exec(text);
      while (match !== null) {
        const matched = match[0];
        if (matched.length === 0) {
          pattern.lastIndex += 1;
          match = pattern.exec(text);
          continue;
        }
        pushOrder(refsById, matched, item.order);
        if (source.machine && text.includes(`"${matched}"`)) {
          pushOrder(strongById, matched, item.order);
        }
        match = pattern.exec(text);
      }
    }
  }
  return { refsById, strongById };
}

function pushOrder(map, key, order) {
  let orders = map.get(key);
  if (!orders) {
    orders = [];
    map.set(key, orders);
  }
  if (orders[orders.length - 1] !== order) orders.push(order);
}

function lowerBound(orders, target) {
  let low = 0;
  let high = orders.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (orders[mid] <= target) low = mid + 1;
    else high = mid;
  }
  return low;
}

function indexHas(index, key, callId, fromOrderExclusive, toOrderExclusive) {
  if (!index || !index[key]) return false;
  const orders = index[key].get(callId);
  if (!orders || orders.length === 0) return false;
  const position = lowerBound(orders, fromOrderExclusive);
  return position < orders.length && orders[position] < toOrderExclusive;
}

/** Does any part with `order` strictly inside (from, to) reference `callId`? */
export function indexHasReference(index, callId, fromOrderExclusive, toOrderExclusive) {
  return indexHas(index, "refsById", callId, fromOrderExclusive, toOrderExclusive);
}

export function indexHasStrongReference(index, callId, fromOrderExclusive, toOrderExclusive) {
  return indexHas(index, "strongById", callId, fromOrderExclusive, toOrderExclusive);
}

function sameValue(left, right) {
  return Object.is(left, right);
}

const PART_KEYS = ["id", "sessionID", "messageID", "type", "callID", "tool", "metadata"];
const STATE_KEYS = ["status", "title", "input", "output", "metadata", "time", "attachments", "error", "raw"];

/**
 * Shared structural validator: only target tool parts may be cloned and only
 * `spec.allowedStateKeys` may differ; strategy-specific value checks run through
 * spec.check.
 */
function validateTransform(before, after, appliedIds, locations, spec, changes) {
  const failures = [];
  if (before.length !== after.length) failures.push("message_count");
  const unchangedStateKeys = STATE_KEYS.filter((key) => !spec.allowedStateKeys.has(key));
  const limit = Math.min(before.length, after.length);
  for (let messageIndex = 0; messageIndex < limit; messageIndex += 1) {
    const beforeMessage = before[messageIndex];
    const afterMessage = after[messageIndex];
    if (!beforeMessage || !afterMessage) {
      failures.push(`message_missing:${messageIndex}`);
      continue;
    }
    if (beforeMessage.info?.id !== afterMessage.info?.id) {
      failures.push(`message_id:${messageIndex}`);
    }
    const beforeParts = Array.isArray(beforeMessage.parts) ? beforeMessage.parts : [];
    const afterParts = Array.isArray(afterMessage.parts) ? afterMessage.parts : [];
    if (beforeParts.length !== afterParts.length) {
      failures.push(`part_count:${messageIndex}`);
      continue;
    }
    for (let partIndex = 0; partIndex < beforeParts.length; partIndex += 1) {
      const beforePart = beforeParts[partIndex];
      const afterPart = afterParts[partIndex];
      const located =
        locations && typeof locations.get === "function"
          ? locations.get(beforePart?.callID)
          : null;
      const isTarget =
        beforePart?.type === TOOL_PART &&
        typeof beforePart.callID === "string" &&
        appliedIds.has(beforePart.callID) &&
        (!located || (located.messageIndex === messageIndex && located.partIndex === partIndex));
      const fail = (key) => failures.push(`${key}:${messageIndex}:${partIndex}`);
      if (beforePart === afterPart) {
        if (isTarget) fail("target_not_cloned");
        continue;
      }
      if (
        !beforePart ||
        !afterPart ||
        beforePart.type !== TOOL_PART ||
        afterPart.type !== TOOL_PART ||
        beforePart.callID !== afterPart.callID ||
        !isTarget
      ) {
        fail("unexpected_part_change");
        continue;
      }
      const beforeState = beforePart.state;
      const afterState = afterPart.state;
      if (!beforeState || !afterState) {
        fail("state_missing");
        continue;
      }
      spec.check(beforePart.callID, beforeState, afterState, fail, changes);
      for (const key of unchangedStateKeys) {
        if (!sameValue(beforeState[key], afterState[key])) fail(`state_${key}_changed`);
      }
      for (const key of PART_KEYS) {
        if (!sameValue(beforePart[key], afterPart[key])) fail(`part_${key}_changed`);
      }
    }
  }
  return { ok: failures.length === 0, failures };
}

/** Map parts lazily: unchanged messages keep their original array/object. */
function mapPartsLazily(parts, transform) {
  let result = null;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const next = transform(part, index);
    if (next !== part) {
      if (!result) result = parts.slice(0, index);
      result.push(next);
    } else if (result) {
      result.push(part);
    }
  }
  return result;
}

/** Shared decision application pipeline; spec.apply returns {drop} or {state, appliedExtra, change}. */
function applyTransform(messages, decisions, locations, spec) {
  const byId = new Map();
  for (const decision of decisions) {
    if (!decision || typeof decision.id !== "string" || !spec.accept(decision)) continue;
    if (!byId.has(decision.id)) byId.set(decision.id, decision);
  }
  if (byId.size === 0) {
    return { messages, changed: false, applied: [], dropped: [], validation: null };
  }
  const applied = [];
  const dropped = [];
  const droppedIds = new Set();
  const appliedIds = new Set();
  const changes = new Map();
  const drop = (id, reason) => {
    dropped.push({ id, reason });
    droppedIds.add(id);
  };
  const result = messages.map((message, messageIndex) => {
    if (!message || !Array.isArray(message.parts)) return message;
    const parts = mapPartsLazily(message.parts, (part, partIndex) => {
      if (!part || part.type !== TOOL_PART || typeof part.callID !== "string") return part;
      const decision = byId.get(part.callID);
      if (!decision) return part;
      const location = locations.get(part.callID);
      if (
        !location ||
        location.messageIndex !== messageIndex ||
        location.partIndex !== partIndex ||
        location.tool !== part.tool
      ) {
        drop(part.callID, "location_mismatch");
        return part;
      }
      const outcome = spec.apply(part, location, decision);
      if (outcome.drop) {
        drop(part.callID, outcome.drop);
        return part;
      }
      applied.push({ ...decision, ...outcome.appliedExtra });
      appliedIds.add(part.callID);
      changes.set(part.callID, outcome.change);
      return { ...part, state: outcome.state };
    });
    return parts ? { ...message, parts } : message;
  });
  for (const id of byId.keys()) if (!appliedIds.has(id) && !droppedIds.has(id)) drop(id, "target_missing");
  if (applied.length === 0) {
    return { messages, changed: false, applied, dropped, validation: null };
  }
  const validation = validateTransform(messages, result, appliedIds, locations, spec, changes);
  if (!validation.ok) {
    return { messages, changed: false, applied: [], dropped, validation };
  }
  return { messages: result, changed: true, applied, dropped, validation };
}

const DEDUP_SPEC = {
  accept: (decision) => decision.field === "output",
  apply(part, location, decision) {
    const field = "output";
    const expected =
      decision.expectedValue !== undefined ? decision.expectedValue : location[field];
    const expectedStatus = decision.expectedStatus ?? "completed";
    if (
      !part.state ||
      part.state.status !== expectedStatus ||
      typeof part.state[field] !== "string" ||
      part.state[field] !== expected ||
      typeof decision.replacement !== "string"
    ) {
      return { drop: "state_mismatch" };
    }
    if (isPrunedOutput(part.state[field])) return { drop: "already_pruned" };
    if (part.state[field] === decision.replacement) return { drop: "no_change" };
    const previousValue = part.state[field];
    return {
      state: { ...part.state, [field]: decision.replacement },
      appliedExtra: { previousValue, replacement: decision.replacement },
      change: decision.replacement,
    };
  },
  allowedStateKeys: new Set(["output"]),
  check(callId, _beforeState, afterState, fail, changes) {
    if (afterState.output !== changes.get(callId)) fail("replacement_missing");
  },
};

/** Dedup compatibility wrapper: output-field decisions. */
export function applyDecisions(messages, decisions, locations, placeholder) {
  const normalized = decisions.map((decision) => ({
    ...decision,
    field: "output",
    expectedStatus: decision.expectedStatus ?? "completed",
    expectedValue:
      decision.expectedValue !== undefined
        ? decision.expectedValue
        : locations.get(decision.id)?.output,
    replacement: decision.replacement ?? placeholder,
  }));
  return applyTransform(messages, normalized, locations, DEDUP_SPEC);
}

const ERROR_SPEC = {
  accept: (decision) => decision.field === "error" || decision.field === "output",
  apply(part, location, decision) {
    const field = decision.field === "output" ? "output" : "error";
    const requiredStatus = field === "output" ? "completed" : "error";
    if (!part.state || part.state.status !== requiredStatus) return { drop: "state_mismatch" };
    const currentText = field === "output" ? part.state.output : part.state.error;
    const locationValue = field === "output" ? location.output : location.error;
    const replaceError = decision.replaceError !== false;
    if (replaceError) {
      const expected =
        decision.expectedValue !== undefined ? decision.expectedValue : locationValue;
      if (
        typeof currentText !== "string" ||
        currentText !== expected ||
        typeof decision.replacement !== "string"
      ) {
        return { drop: "state_mismatch" };
      }
      if (isPrunedOutput(currentText)) return { drop: "already_pruned" };
    }
    let redactedInput;
    if (decision.redactedInput !== undefined) {
      const inputMatches =
        decision.expectedInput !== undefined
          ? part.state.input === decision.expectedInput
          : safeStringify(part.state.input) === decision.expectedInputJson;
      if (!inputMatches) return { drop: "state_mismatch" };
      redactedInput = decision.redactedInput;
    }
    const nextText = replaceError ? decision.replacement : currentText;
    const nextInput = redactedInput !== undefined ? redactedInput : part.state.input;
    if (nextText === currentText && nextInput === part.state.input) return { drop: "no_change" };
    const nextState = { ...part.state };
    if (replaceError) nextState[field] = decision.replacement;
    if (redactedInput !== undefined) nextState.input = redactedInput;
    return {
      state: nextState,
      appliedExtra: { previousValue: currentText, previousInput: part.state.input },
      change: { [field]: replaceError ? decision.replacement : undefined, input: redactedInput },
    };
  },
  allowedStateKeys: new Set(["error", "output", "input"]),
  check(callId, beforeState, afterState, fail, changes) {
    const change = changes.get(callId);
    if (!change) {
      fail("change_missing");
      return;
    }
    if (change.error !== undefined && afterState.error !== change.error) fail("error_replacement");
    if (change.output !== undefined && afterState.output !== change.output) fail("output_replacement");
    if (change.input !== undefined && !sameValue(afterState.input, change.input)) fail("input_redaction");
    if (change.error === undefined && !sameValue(beforeState.error, afterState.error)) fail("state_error_changed");
    if (change.output === undefined && !sameValue(beforeState.output, afterState.output)) fail("state_output_changed");
    if (change.input === undefined && !sameValue(beforeState.input, afterState.input)) fail("state_input_changed");
  },
};

/** Error Purge decisions: replace error/output text and optionally redact failed input. */
export function applyErrorPurgeDecisions(messages, decisions, locations) {
  return applyTransform(messages, decisions, locations, ERROR_SPEC);
}

const SUPERSEDE_SPEC = {
  accept: (decision) => decision.field === "input+output",
  apply(part, _location, decision) {
    if (!part.state || part.state.status !== "completed") return { drop: "state_mismatch" };
    const inputMatches =
      decision.expectedInput !== undefined
        ? part.state.input === decision.expectedInput
        : safeStringify(part.state.input) === decision.expectedInputJson;
    if (
      typeof part.state.output !== "string" ||
      part.state.output !== decision.expectedOutput ||
      !inputMatches
    ) {
      return { drop: "state_mismatch" };
    }
    if (
      isPrunedOutput(part.state.output) &&
      isPrunedInput(part.state.input, decision.replacement)
    ) {
      return { drop: "already_pruned" };
    }
    if (
      part.state.output === decision.replacement &&
      safeStringify(part.state.input) === safeStringify(decision.redactedInput)
    ) {
      return { drop: "no_change" };
    }
    return {
      state: {
        ...part.state,
        input: decision.redactedInput,
        output: decision.replacement,
      },
      appliedExtra: {
        previousOutput: part.state.output,
        previousInput: part.state.input,
      },
      change: { redactedInput: decision.redactedInput, replacement: decision.replacement },
    };
  },
  allowedStateKeys: new Set(["input", "output"]),
  check(callId, _beforeState, afterState, fail, changes) {
    const change = changes.get(callId);
    if (!change) {
      fail("redaction_missing");
      return;
    }
    if (!sameValue(afterState.input, change.redactedInput)) fail("input_redaction");
    if (afterState.output !== change.replacement) fail("output_replacement");
  },
};

/** Supersede Writes decisions: redact write input payload and replace its output. */
export function applySupersedeWriteDecisions(messages, decisions, locations) {
  return applyTransform(messages, decisions, locations, SUPERSEDE_SPEC);
}

/** Removal metrics for an applied Error Purge decision. */
function errorRemovalMetrics(decision) {
  const errorBytes = Math.max(
    0,
    byteLength(decision.previousValue) - byteLength(decision.replacement),
  );
  const errorUnits = Math.max(
    0,
    textTokenUnits(decision.previousValue) - textTokenUnits(decision.replacement),
  );
  if (decision.redactedInput === undefined) return { bytes: errorBytes, units: errorUnits };
  const previousInputJson = safeStringify(decision.previousInput);
  const redactedInputJson = safeStringify(decision.redactedInput);
  return {
    bytes:
      errorBytes + Math.max(0, byteLength(previousInputJson) - byteLength(redactedInputJson)),
    units:
      errorUnits + Math.max(0, textTokenUnits(previousInputJson) - textTokenUnits(redactedInputJson)),
  };
}

function supersedeRemovalMetrics(decision) {
  if (Number.isFinite(decision.bytesRemoved) && Number.isFinite(decision.tokenUnitsRemoved)) {
    return {
      bytes: Math.max(0, decision.bytesRemoved),
      units: Math.max(0, decision.tokenUnitsRemoved),
    };
  }
  // Legacy decision shape without precomputed metrics.
  const previousInputJson = safeStringify(decision.previousInput);
  const redactedInputJson = safeStringify(decision.redactedInput);
  return {
    bytes: Math.max(
      0,
      byteLength(decision.previousOutput) +
        byteLength(previousInputJson) -
        byteLength(decision.replacement) -
        byteLength(redactedInputJson),
    ),
    units:
      textTokenUnits(previousInputJson) -
      textTokenUnits(redactedInputJson) +
      textTokenUnits(decision.previousOutput) -
      textTokenUnits(decision.replacement),
  };
}

function isPrunedInput(input, placeholder) {
  if (!isPlainObject(input)) return false;
  for (const key of CONTENT_KEYS) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && (value === placeholder || value.startsWith(PRUNE_MARKER))) continue;
    return false;
  }
  return true;
}

const sumSavings = (decisions) =>
  decisions.reduce((total, decision) => total + decision.estimatedTokensSaved, 0);
const appliedSavings = (decisions) =>
  decisions.reduce((total, decision) => total + Math.max(0, decision.estimatedTokensSaved ?? 0), 0);
const countConfidence = (decisions, level) =>
  decisions.filter((decision) => decision.confidence === level).length;

/** Filter plan decisions through cross-strategy attribution and reference guards. */
function protectDecisions(decisions, strategyStats, options) {
  const kept = [];
  for (const decision of decisions) {
    if (options.attributedIds && options.attributedIds.has(decision.id)) {
      increment(strategyStats.skippedReasons, "cross_strategy_conflict");
      continue;
    }
    if (options.protect) {
      const endOrder = options.endOrder
        ? options.endOrder(decision)
        : Number.POSITIVE_INFINITY;
      const reason = referenceSkipReason(
        options.referenceIndex,
        decision.id,
        decision.order,
        endOrder,
        options.referenceMode,
      );
      if (reason) {
        increment(strategyStats.skippedReasons, reason);
        continue;
      }
    }
    kept.push(decision);
  }
  return kept;
}

/** Merge apply_* skip counters and validation errors into a strategy's stats. */
function mergeApplicationReasons(strategyStats, application) {
  for (const item of application.dropped ?? []) {
    increment(strategyStats.skippedReasons, `apply_${item.reason}`);
  }
  if (application.validation && !application.validation.ok) {
    increment(
      strategyStats.skippedReasons,
      "apply_validation_failed",
      application.validation.failures.length,
    );
    strategyStats.error = "apply_validation_failed";
  }
}

/** Copy applied-decision outcomes into a strategy's stats. */
function recordApplication(application, target, metricsOf, addUnits) {
  mergeApplicationReasons(target, application);
  target.prunedCount = application.applied.length;
  target.changedCount = application.applied.length;
  target.changed = application.changed;
  target.tokenSavingsEstimated = appliedSavings(application.applied);
  let bytesRemoved = 0;
  for (const decision of application.applied) {
    const metrics = metricsOf(decision);
    bytesRemoved += Math.max(0, metrics.bytes);
    if (addUnits) addUnits(metrics.units);
  }
  target.outputBytesRemovedActual = bytesRemoved;
  return application.changed;
}

/**
 * Full request transformation: extract once, plan all strategies against the
 * immutable records, guard references with one shared index, then apply in
 * dedup -> error purge -> supersede order. Never mutates the input.
 */
export function transformMessages(messages, config = {}) {
  config = config ?? {};
  const started = now();
  const stats = createStats();
  stats.enabled = config.enabled !== false;
  stats.preview = config.preview === true;
  const measureContext = config.measureContext === true;
  const contextUnits = measureContext
    ? { before: messagesTokenUnits(messages) ?? 0, after: 0 }
    : null;
  let removedUnits = 0;
  const dedupEnabled = stats.enabled && config.deduplication?.enabled !== false;
  const errorPurgeConfig = config.errorPurge ?? {};
  const errorPurgeEnabled = stats.enabled && errorPurgeConfig.enabled !== false;
  const previewOf = (strategyConfig) =>
    strategyConfig.preview !== undefined && strategyConfig.preview !== null
      ? strategyConfig.preview === true
      : stats.preview;
  const errorPurgePreview = previewOf(errorPurgeConfig);
  stats.deduplicationEnabled = dedupEnabled;
  stats.errorPurge = createErrorPurgeStats();
  stats.errorPurge.enabled = errorPurgeEnabled;
  stats.errorPurge.preview = errorPurgePreview;
  const supersedeConfig = config.supersedeWrites ?? {};
  const supersedeEnabled = stats.enabled && supersedeConfig.enabled !== false;
  const supersedePreview = previewOf(supersedeConfig);
  stats.supersedeWrites = createSupersedeWritesStats();
  stats.supersedeWrites.enabled = supersedeEnabled;
  stats.supersedeWrites.preview = supersedePreview;
  // Write payload content is data, not a conversational reference.
  const writePayloadTools = new Set(
    Array.isArray(supersedeConfig.writeTools)
      ? supersedeConfig.writeTools
      : DEFAULT_WRITE_TOOLS,
  );
  const placeholder =
    typeof config.placeholder === "string" && config.placeholder.startsWith(PRUNE_MARKER)
      ? config.placeholder
      : DEFAULT_PLACEHOLDER;
  const finish = () => {
    stats.durationMs = Number((now() - started).toFixed(3));
    stats.errorPurge.durationMs = stats.durationMs;
    stats.supersedeWrites.durationMs = stats.durationMs;
    return stats;
  };
  const unchangedResult = () => ({
    messages,
    changed: false,
    stats,
    decisions: [],
    errorPurgeDecisions: [],
    supersedeWritesDecisions: [],
  });
  if (!Array.isArray(messages)) {
    increment(stats.skippedReasons, "invalid_messages");
    finish();
    return unchangedResult();
  }
  if (!stats.enabled) {
    increment(stats.skippedReasons, "disabled", messages.length);
    stats.errorPurge.skippedReasons.disabled = messages.length;
    stats.supersedeWrites.skippedReasons.disabled = messages.length;
    finish();
    return unchangedResult();
  }
  if (messages.length === 0) {
    finish();
    return unchangedResult();
  }
  const extraction = extractToolRecords(messages);
  mergeReasons(stats.skippedReasons, extraction.skippedReasons);
  stats.turnFallback = extraction.turnFallback === true;
  if (extraction.structuralFailure) {
    stats.error = extraction.structuralFailure;
    stats.errorPurge.error = extraction.structuralFailure;
    stats.supersedeWrites.error = extraction.structuralFailure;
    finish();
    return unchangedResult();
  }
  // Plan everything before applying; the plans only read extracted records.
  const commonPlanOptions = {
    extraBarrierOrders: extraction.unaddressableOrders,
    protectedTools: config.protectedTools,
    protectedFilePatterns: config.protectedFilePatterns,
  };
  const errorPlan = planErrorPurge(extraction.records, {
    ...errorPurgeConfig,
    ...commonPlanOptions,
    enabled: errorPurgeEnabled,
    readOnlyTools: config.tools,
    mutationTools: config.mutationTools,
    writeTools: supersedeConfig.writeTools ?? DEFAULT_WRITE_TOOLS,
  });
  const supersedePlan = planSupersedeWrites(extraction.records, {
    ...supersedeConfig,
    ...commonPlanOptions,
    enabled: supersedeEnabled,
    mutationTools: config.mutationTools,
    readOnlyTools: config.tools,
  });
  const dedupPlan = planDeduplication(extraction.records, {
    ...config,
    enabled: dedupEnabled,
    // Deduplication has its own scope; top-level `tools` belongs to the other strategies.
    tools: config.deduplication?.tools,
    placeholder,
  });
  for (const field of [
    "recordsTotal",
    "candidateCount",
    "eligibleCount",
    "duplicateGroupCount",
    "duplicateCandidateCount",
    "uniqueSignatureCount",
    "sameSignatureDifferentOutputCount",
    "sameSignatureDifferentOutputGroups",
    "plannedPruneCount",
    "readWindowCandidateCount",
    "readWindowCollapseCount",
    "repeatedTargets",
  ]) {
    stats[field] = dedupPlan.stats[field];
  }
  mergeReasons(stats.skippedReasons, dedupPlan.stats.skippedReasons);
  const protectCallIds = config.protectCallIdReferences !== false;
  const protectErrorReferences = errorPurgeConfig.protectReferences !== false;
  const protectSupersedeReferences = supersedeConfig.protectReferences !== false;
  const referenceMode = config.referenceProtection === "strong" ? "strong" : "any";
  // One reference index shared by all three strategies.
  const referenceIds = [];
  let referenceStartOrder = Number.POSITIVE_INFINITY;
  const addReferenceIds = (decisions) => {
    for (const decision of decisions) {
      if (typeof decision.id !== "string" || decision.id.length === 0) continue;
      referenceIds.push(decision.id);
      if (Number.isFinite(decision.order) && decision.order < referenceStartOrder) referenceStartOrder = decision.order;
    }
  };
  if (protectCallIds) addReferenceIds(dedupPlan.decisions);
  if (protectErrorReferences) addReferenceIds(errorPlan.decisions);
  if (protectSupersedeReferences) addReferenceIds(supersedePlan.decisions);
  if (!Number.isFinite(referenceStartOrder)) referenceStartOrder = -Infinity;
  const referenceIndex =
    referenceIds.length > 0
      ? buildReferenceIndex(extraction.orderedParts, referenceIds, referenceStartOrder, {
          skipPayloadTools: writePayloadTools,
        })
      : null;
  const guardOptions = { referenceIndex, referenceMode };
  const attributedIds = new Set();
  // Strategy 1: deduplication.
  const dedupDecisions = protectDecisions(dedupPlan.decisions, stats, {
    ...guardOptions,
    protect: protectCallIds,
    endOrder: (decision) => decision.keeperOrder,
  });
  stats.markedCount = dedupDecisions.length;
  for (const decision of dedupDecisions) if (typeof decision.id === "string") attributedIds.add(decision.id);
  stats.wouldPruneCount = dedupDecisions.length;
  stats.tokenSavingsEstimatedIfApplied = sumSavings(dedupDecisions);
  let currentMessages = messages;
  let dedupChanged = false;
  const addUnits = measureContext ? (units) => { removedUnits += units; } : null;
  if (!stats.preview) {
    const application = applyDecisions(currentMessages, dedupDecisions, extraction.locations, placeholder);
    dedupChanged = recordApplication(
      application,
      stats,
      (decision) => ({
        bytes: byteLength(decision.previousValue) - byteLength(placeholder),
        units: textTokenUnits(decision.previousValue) - textTokenUnits(decision.replacement),
      }),
      addUnits,
    );
    currentMessages = application.messages;
  }
  // Strategy 2: Error Purge.
  stats.errorPurge = {
    ...errorPlan.stats,
    enabled: errorPurgeEnabled,
    preview: errorPurgePreview,
    tokenSavingsEstimated: errorPurgePreview ? 0 : errorPlan.stats.tokenSavingsEstimated,
  };
  const errorDecisions = protectDecisions(errorPlan.decisions, stats.errorPurge, {
    ...guardOptions,
    protect: protectErrorReferences,
    attributedIds,
  });
  stats.errorPurge.markedCount = errorDecisions.length;
  for (const decision of errorDecisions) if (typeof decision.id === "string") attributedIds.add(decision.id);
  stats.errorPurge.wouldPruneCount = errorDecisions.length;
  stats.errorPurge.preservedCount = Math.max(
    0,
    stats.errorPurge.candidateCount - errorDecisions.length,
  );
  stats.errorPurge.highConfidencePruneCount = countConfidence(errorDecisions, "high");
  stats.errorPurge.mediumConfidencePruneCount = countConfidence(errorDecisions, "medium");
  stats.errorPurge.decisionKinds = countDecisionKinds(errorDecisions);
  stats.errorPurge.tokenSavingsEstimatedIfApplied = sumSavings(errorDecisions);
  let errorChanged = false;
  if (!errorPurgePreview) {
    const application = applyErrorPurgeDecisions(currentMessages, errorDecisions, extraction.locations);
    errorChanged = recordApplication(application, stats.errorPurge, errorRemovalMetrics, addUnits);
    const applied = application.applied;
    stats.errorPurge.preservedCount = Math.max(0, stats.errorPurge.candidateCount - applied.length);
    stats.errorPurge.highConfidencePruneCount = countConfidence(applied, "high");
    stats.errorPurge.mediumConfidencePruneCount = countConfidence(applied, "medium");
    stats.errorPurge.inputRedactedCount = applied.filter((d) => d.redactedInput !== undefined).length;
    stats.errorPurge.decisionKinds = countDecisionKinds(applied);
    currentMessages = application.messages;
  }
  // Strategy 3: Supersede Writes.
  stats.supersedeWrites = {
    ...supersedePlan.stats,
    enabled: supersedeEnabled,
    preview: supersedePreview,
    tokenSavingsEstimated: supersedePreview ? 0 : supersedePlan.stats.tokenSavingsEstimated,
  };
  const supersedeDecisions = protectDecisions(supersedePlan.decisions, stats.supersedeWrites, {
    ...guardOptions,
    protect: protectSupersedeReferences,
    attributedIds,
  });
  stats.supersedeWrites.markedCount = supersedeDecisions.length;
  stats.supersedeWrites.wouldPruneCount = supersedeDecisions.length;
  stats.supersedeWrites.preservedCount = Math.max(
    0,
    stats.supersedeWrites.candidateCount - supersedeDecisions.length,
  );
  stats.supersedeWrites.highConfidencePruneCount = countConfidence(supersedeDecisions, "high");
  stats.supersedeWrites.decisionKinds = countDecisionKinds(supersedeDecisions);
  stats.supersedeWrites.tokenSavingsEstimatedIfApplied = sumSavings(supersedeDecisions);
  let supersedeChanged = false;
  if (!supersedePreview) {
    const application = applySupersedeWriteDecisions(
      currentMessages,
      supersedeDecisions,
      extraction.locations,
    );
    supersedeChanged = recordApplication(
      application,
      stats.supersedeWrites,
      supersedeRemovalMetrics,
      addUnits,
    );
    const applied = application.applied;
    stats.supersedeWrites.preservedCount = Math.max(
      0,
      stats.supersedeWrites.candidateCount - applied.length,
    );
    stats.supersedeWrites.highConfidencePruneCount = countConfidence(applied, "high");
    stats.supersedeWrites.decisionKinds = countDecisionKinds(applied);
    currentMessages = application.messages;
  }
  stats.changed = dedupChanged || errorChanged || supersedeChanged;
  if (contextUnits) contextUnits.after = contextUnits.before - removedUnits;
  finish();
  return {
    messages: currentMessages,
    changed: stats.changed,
    stats,
    decisions: dedupDecisions,
    errorPurgeDecisions: errorDecisions,
    supersedeWritesDecisions: supersedeDecisions,
    contextUnits,
  };
}
