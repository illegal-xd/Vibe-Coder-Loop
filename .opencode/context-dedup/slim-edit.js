/**
 * Definition/output slimming strategies adapted from OpenSlimedit (MIT; see
 * slim-edit.LICENSE): toolDescriptions, compactRead, lineRangeEdit. All hooks
 * are fail-open and share the message-pruning funnel schema.
 */

import fs from "node:fs";
import path from "node:path";

import {
  TOOL_ALIASES,
  byteLength,
  canonicalToolID,
  estimateTokens,
  isPlainObject,
} from "./core.js";

export { TOOL_ALIASES, canonicalToolID };

/** Minimal descriptions; only existing tools are touched. */
export const DEFAULT_SLIM_TOOL_DESCRIPTIONS = Object.freeze({
  read: "Read file content.",
  edit: "Edit file. oldString can be line range '55-64'.",
  apply_patch: "Apply a patch to files.",
  write: "Write file.",
  bash: "Run shell command.",
  glob: "Find files.",
  grep: "Search in files.",
  list: "List directory.",
  fetch: "Fetch URL.",
  webfetch: "Fetch URL.",
});

/** Parameter-level hints paired with the tool descriptions above. */
export const DEFAULT_SLIM_PARAM_DESCRIPTIONS = Object.freeze({
  edit: Object.freeze({
    oldString:
      "The exact text to replace (must be unique), or a line range like '55-64' using line numbers from read output.",
  }),
});

export const SLIM_EDIT_STRATEGIES = Object.freeze([
  "toolDescriptions",
  "compactRead",
  "lineRangeEdit",
]);

export const DEFAULT_SLIM_EDIT = Object.freeze({
  enabled: true,
  preview: null,
  toolDescriptions: true,
  compactRead: true,
  lineRangeEdit: true,
});

const LINE_RANGE_RE = /^(\d+)(?:\s*-\s*(\d+))?$/;

function skip(stats, reason) {
  stats.skippedReasons[reason] = (stats.skippedReasons[reason] ?? 0) + 1;
}

export function createSlimStats({ enabled = true, preview = false } = {}) {
  return {
    enabled,
    preview,
    recordsTotal: 0,
    eligibleCount: 0,
    candidateCount: 0,
    markedCount: 0,
    changedCount: 0,
    tokenSavingsEstimated: 0,
    tokenSavingsEstimatedIfApplied: 0,
    outputBytesRemovedActual: 0,
    descriptionTokensBefore: 0,
    descriptionTokensAfter: 0,
    skippedReasons: {},
  };
}

export function createSlimEditState(config = DEFAULT_SLIM_EDIT) {
  const enabled = config?.enabled !== false;
  const preview = config?.preview === true;
  const stats = (key) =>
    createSlimStats({ enabled: enabled && config?.[key] !== false, preview });
  return {
    // tool.definition carries no request id; the round boundary is the only
    // observable scope, reset together with the definitions bucket.
    seenToolIDs: new Set(),
    toolDescriptions: stats("toolDescriptions"),
    compactRead: stats("compactRead"),
    lineRangeEdit: stats("lineRangeEdit"),
  };
}

const SLIM_NUMERIC_KEYS = [
  "recordsTotal",
  "eligibleCount",
  "candidateCount",
  "markedCount",
  "changedCount",
  "tokenSavingsEstimated",
  "tokenSavingsEstimatedIfApplied",
  "outputBytesRemovedActual",
  "descriptionTokensBefore",
  "descriptionTokensAfter",
];

/** Add source counters into target; used to attach definition savings. */
export function mergeSlimStats(target, source) {
  if (!target || !source) return target;
  for (const key of SLIM_EDIT_STRATEGIES) {
    const from = source[key];
    const to = target[key];
    if (!from || !to) continue;
    for (const field of SLIM_NUMERIC_KEYS) to[field] = (to[field] ?? 0) + (from[field] ?? 0);
    for (const [reason, count] of Object.entries(from.skippedReasons ?? {})) {
      to.skippedReasons[reason] = (to.skippedReasons[reason] ?? 0) + count;
    }
  }
  return target;
}

export function hasSlimActivity(state) {
  return (
    !!state &&
    typeof state === "object" &&
    SLIM_EDIT_STRATEGIES.some((key) => state[key] && state[key].recordsTotal > 0)
  );
}

/** Bounded per-session store plus one process-wide definitions bucket. */
export function createSlimEditStore(config = DEFAULT_SLIM_EDIT, options = {}) {
  const maxSessions = Number.isInteger(options.maxSessions) ? options.maxSessions : 64;
  const sessions = new Map();
  let definitions = createSlimEditState(config);
  const keyOf = (sessionID) =>
    typeof sessionID === "string" && sessionID.length > 0 ? sessionID : "__anonymous__";
  function session(sessionID) {
    const key = keyOf(sessionID);
    let state = sessions.get(key);
    if (!state) {
      state = createSlimEditState(config);
      sessions.set(key, state);
      while (sessions.size > maxSessions) {
        const oldest = sessions.keys().next();
        if (oldest.done) break;
        sessions.delete(oldest.value);
      }
    }
    return state;
  }
  return {
    definitions: () => definitions,
    resetDefinitions() {
      definitions = createSlimEditState(config);
    },
    session,
    takeSession(sessionID) {
      const key = keyOf(sessionID);
      const state = sessions.get(key) ?? createSlimEditState(config);
      sessions.delete(key);
      return state;
    },
  };
}

/** Live parameter property objects this module would rewrite; unreadable schemas fail open. */
function planParameterSlimming(output, paramSlims) {
  if (!paramSlims) return [];
  const parameters = output && isPlainObject(output.parameters) ? output.parameters : null;
  const properties =
    parameters && isPlainObject(parameters.properties) ? parameters.properties : null;
  if (!properties) return [];
  const rewrites = [];
  for (const [key, next] of Object.entries(paramSlims)) {
    const property = properties[key];
    if (!isPlainObject(property)) continue;
    if (typeof property.description !== "string" || property.description === next) continue;
    rewrites.push({
      property,
      next,
      before: estimateTokens(property.description),
      after: estimateTokens(next),
    });
  }
  return rewrites;
}

/**
 * Replace verbose tool descriptions. Rewrites every copy, but charges savings
 * once per (round, toolID); later copies are `duplicate_definition`.
 */
export function slimToolDefinition(input, output, state, config = DEFAULT_SLIM_EDIT) {
  const stats = state.toolDescriptions;
  stats.recordsTotal += 1;
  if (!config.enabled || !config.toolDescriptions) return skip(stats, "disabled");
  if (!output || typeof output.description !== "string") return skip(stats, "missing_description");
  const toolID = canonicalToolID(input?.toolID);
  const defaultSlim = DEFAULT_SLIM_TOOL_DESCRIPTIONS[toolID];
  if (typeof defaultSlim !== "string") return skip(stats, "unsupported_tool");
  // The edit one-liner and param hint advertise lineRangeEdit; do not promise it when off.
  const slim =
    toolID === "edit" && config.lineRangeEdit === false
      ? "Edit file by exact string replacement."
      : defaultSlim;
  const paramSlims =
    config.lineRangeEdit === false ? null : DEFAULT_SLIM_PARAM_DESCRIPTIONS[toolID];
  const rewrites = planParameterSlimming(output, paramSlims);
  const applyParameters = () => {
    for (const rewrite of rewrites) {
      try {
        rewrite.property.description = rewrite.next;
      } catch {
        // Best-effort; accounting never turns a failed rewrite into an error.
      }
    }
  };
  const applyDescription = () => {
    try {
      output.description = slim;
      return true;
    } catch {
      return false;
    }
  };
  const seen = state.seenToolIDs;
  if (seen instanceof Set && seen.has(toolID)) {
    if (!config.preview) {
      applyDescription();
      applyParameters();
    }
    skip(stats, "duplicate_definition");
    return;
  }
  stats.eligibleCount += 1;
  if (output.description === slim) {
    if (!config.preview) applyParameters();
    skip(stats, "already_slim");
    return;
  }
  const beforeTokens =
    estimateTokens(output.description) +
    rewrites.reduce((total, rewrite) => total + rewrite.before, 0);
  const afterTokens =
    estimateTokens(slim) + rewrites.reduce((total, rewrite) => total + rewrite.after, 0);
  stats.candidateCount += 1;
  const saved = beforeTokens - afterTokens;
  if (saved <= 0) return skip(stats, "no_positive_savings");
  if (seen instanceof Set) seen.add(toolID);
  stats.markedCount += 1;
  stats.tokenSavingsEstimatedIfApplied += saved;
  if (config.preview) return skip(stats, "preview");
  if (!applyDescription()) return skip(stats, "output_read_only");
  applyParameters();
  stats.changedCount += 1;
  stats.tokenSavingsEstimated += saved;
  stats.descriptionTokensBefore += beforeTokens;
  stats.descriptionTokensAfter += afterTokens;
}

export function slimDescriptionEstimates(state) {
  const stats = state?.toolDescriptions;
  if (!stats || !(stats.descriptionTokensBefore > 0)) return null;
  return { before: stats.descriptionTokensBefore, after: stats.descriptionTokensAfter };
}

/** Compact one read result; path shortening is purely lexical. */
export function compactReadOutput(directory, input, output, state, config = DEFAULT_SLIM_EDIT) {
  const stats = state.compactRead;
  stats.recordsTotal += 1;
  if (!config.enabled || !config.compactRead) return skip(stats, "disabled");
  if (canonicalToolID(input?.tool) !== "read") return skip(stats, "unsupported_tool");
  if (!output || typeof output.output !== "string") return skip(stats, "missing_output");
  if (output.output.includes("<type>directory</type>")) return skip(stats, "directory");
  const pathMatch = output.output.match(/<path>(.+?)<\/path>/);
  if (!pathMatch) return skip(stats, "unparsed_output");
  stats.eligibleCount += 1;
  const before = output.output;
  const toRelative = (raw) => {
    const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(directory, raw);
    const relative = path.relative(directory, absolute);
    return relative || null;
  };
  let firstRelative;
  try {
    firstRelative = toRelative(pathMatch[1]);
  } catch {
    return skip(stats, "path_normalize_failed");
  }
  if (!firstRelative) return skip(stats, "empty_relative_path");
  // Rewrite every <path> occurrence (multi-file reads echo one tag per file).
  let text = before
    .replace(/<path>([^<]*)<\/path>/g, (match, raw) => {
      try {
        const relative = toRelative(raw);
        return relative ? `<path>${relative}</path>` : match;
      } catch {
        return match;
      }
    })
    .replace("<type>file</type>\n", "");
  // The EOF footer is kept: Supersede Writes uses it as end-of-file proof.
  if (text === before) return skip(stats, "no_change");
  stats.candidateCount += 1;
  const saved = estimateTokens(before) - estimateTokens(text);
  if (text.length >= before.length || saved <= 0) return skip(stats, "no_positive_savings");
  stats.markedCount += 1;
  stats.tokenSavingsEstimatedIfApplied += saved;
  if (config.preview) return skip(stats, "preview");
  try {
    output.output = text;
  } catch {
    return skip(stats, "output_read_only");
  }
  stats.changedCount += 1;
  stats.tokenSavingsEstimated += saved;
  stats.outputBytesRemovedActual += byteLength(before) - byteLength(text);
}

/** Expand `oldString: "55-64"` into exact file lines before the edit tool runs. */
export function expandLineRangeEdit(
  directory,
  input,
  output,
  state,
  config = DEFAULT_SLIM_EDIT,
  options = {},
) {
  const stats = state.lineRangeEdit;
  stats.recordsTotal += 1;
  if (!config.enabled || !config.lineRangeEdit) return skip(stats, "disabled");
  if (canonicalToolID(input?.tool) !== "edit") return skip(stats, "unsupported_tool");
  const args = output && typeof output.args === "object" ? output.args : null;
  if (!args) return skip(stats, "missing_args");
  if (typeof args.oldString !== "string" || args.oldString.length === 0) return skip(stats, "missing_old_string");
  if (typeof args.filePath !== "string" || args.filePath.length === 0) return skip(stats, "missing_file_path");
  stats.eligibleCount += 1;
  const match = args.oldString.trim().match(LINE_RANGE_RE);
  if (!match) return skip(stats, "not_line_range");
  const readFileSync =
    typeof options.readFileSync === "function" ? options.readFileSync : fs.readFileSync;
  const filePath = path.isAbsolute(args.filePath)
    ? path.normalize(args.filePath)
    : path.resolve(directory, args.filePath);
  let content;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    return skip(stats, "file_unreadable");
  }
  if (typeof content !== "string") return skip(stats, "file_unreadable");
  if (content.includes(args.oldString)) return skip(stats, "literal_match");
  const lines = content.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "" && content.endsWith("\n")) lines.pop();
  const startLine = parseInt(match[1], 10);
  const endLine = match[2] ? parseInt(match[2], 10) : startLine;
  if (!(startLine >= 1 && endLine <= lines.length && startLine <= endLine)) return skip(stats, "range_out_of_bounds");
  const expanded = lines.slice(startLine - 1, endLine).join("\n");
  if (expanded.trim().length === 0) return skip(stats, "empty_range");
  // Native edit rejects non-unique oldString; fail open to keep the original edit.
  if (content.indexOf(expanded) !== content.lastIndexOf(expanded)) return skip(stats, "ambiguous_range");
  stats.candidateCount += 1;
  const saved = estimateTokens(expanded) - estimateTokens(args.oldString);
  if (saved > 0) stats.tokenSavingsEstimatedIfApplied += saved;
  stats.markedCount += 1;
  if (config.preview) return skip(stats, "preview");
  try {
    args.oldString = expanded;
  } catch {
    return skip(stats, "args_read_only");
  }
  stats.changedCount += 1;
  if (saved > 0) stats.tokenSavingsEstimated += saved;
}
