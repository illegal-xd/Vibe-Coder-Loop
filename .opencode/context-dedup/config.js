/**
 * Strict JSON config for the context-dedup plugin. Unknown keys are ignored for
 * forward compatibility; invalid known keys fail closed in the adapter.
 */

import {
  DEFAULT_DEDUP_TOOLS, DEFAULT_MUTATION_TOOLS, DEFAULT_PLACEHOLDER, DEFAULT_READ_ONLY_TOOLS, PRUNE_MARKER,
} from "./core.js";
import {
  DEFAULT_ERROR_INPUT_PLACEHOLDER, DEFAULT_ERROR_PLACEHOLDER, DEFAULT_SHELL_FAILURE_DETECTION,
  DEFAULT_STALE_INPUT_PLACEHOLDER, DUPLICATE_ERROR_PLACEHOLDER, SHELL_FAILURE_DETECTION_MODES,
} from "./error-purge.js";
import {
  DEFAULT_BARRIER_EXEMPT_TOOLS, DEFAULT_FULL_WRITE_TOOLS, DEFAULT_SUPERSEDE_PLACEHOLDER,
  DEFAULT_SUPERSEDE_READ_TOOLS, DEFAULT_WRITE_TOOLS,
} from "./supersede-writes.js";
import { DEFAULT_SLIM_EDIT } from "./slim-edit.js";

export const DEFAULT_LOG_MAX_BYTES = 512 * 1024;

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  preview: false,
  tools: Object.freeze([...DEFAULT_READ_ONLY_TOOLS]),
  placeholder: DEFAULT_PLACEHOLDER,
  protectCallIdReferences: true,
  mutationTools: Object.freeze([...DEFAULT_MUTATION_TOOLS]),
  protectedTools: Object.freeze([]),
  protectedFilePatterns: Object.freeze([]),
  /** "any": every later call-id mention blocks pruning; "strong": only structured fields block. */
  referenceProtection: "any",
  deduplication: Object.freeze({
    enabled: true,
    tools: Object.freeze([...DEFAULT_DEDUP_TOOLS]),
    collapseReadWindows: true,
  }),
  errorPurge: Object.freeze({
    enabled: true,
    preview: null,
    placeholder: DEFAULT_ERROR_PLACEHOLDER,
    duplicatePlaceholder: DUPLICATE_ERROR_PLACEHOLDER,
    inputPlaceholder: DEFAULT_ERROR_INPUT_PLACEHOLDER,
    staleInputPlaceholder: DEFAULT_STALE_INPUT_PLACEHOLDER,
    redactInputPayload: true,
    staleInputAfterTurns: 4,
    preserveAcrossUserTurns: false,
    preserveRepeatedFailuresAcrossUserTurns: false,
    preserveOnStateChanges: true,
    barrierWriteTools: true,
    pruneRepeatedFailures: true,
    protectReferences: true,
    minSuccesses: 1,
    shellExitReliable: true,
    shellFailureDetection: DEFAULT_SHELL_FAILURE_DETECTION,
  }),
  supersedeWrites: Object.freeze({
    enabled: true,
    preview: null,
    placeholder: DEFAULT_SUPERSEDE_PLACEHOLDER,
    writeTools: Object.freeze([...DEFAULT_WRITE_TOOLS]),
    fullWriteTools: Object.freeze([...DEFAULT_FULL_WRITE_TOOLS]),
    readTools: Object.freeze([...DEFAULT_SUPERSEDE_READ_TOOLS]),
    barrierExemptTools: Object.freeze([...DEFAULT_BARRIER_EXEMPT_TOOLS]),
    barrierExemptShellCommands: true,
    preserveAcrossUserTurns: false,
    barrierOnBroadMutations: true,
    protectReferences: true,
    requireFullRead: true,
    allowOrderFallback: true,
  }),
  slimEdit: Object.freeze({ ...DEFAULT_SLIM_EDIT }),
  log: Object.freeze({
    enabled: true,
    onlyWhenActive: true,
    path: null,
    maxBytes: DEFAULT_LOG_MAX_BYTES,
  }),
  tokenUsage: Object.freeze({ enabled: true, path: null }),
});

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

export function isTruthy(value) {
  if (value === true) return true;
  if (typeof value !== "string") return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

export const REFERENCE_PROTECTION_MODES = Object.freeze(["any", "strong"]);

const fail = (message) => {
  throw new ConfigError(message);
};
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const object = (value, field) => {
  if (!isObject(value)) fail(`${field} must be an object`);
  return value;
};
const bool = (value, field, fallback) =>
  value === undefined ? fallback : typeof value === "boolean" ? value : fail(`${field} must be a boolean`);

function resolveReferenceProtection(value) {
  if (value === undefined) return DEFAULT_CONFIG.referenceProtection;
  const trimmed = typeof value === "string" ? value.trim() : value;
  if (!REFERENCE_PROTECTION_MODES.includes(trimmed)) {
    fail(`referenceProtection must be one of: ${REFERENCE_PROTECTION_MODES.join(", ")}`);
  }
  return trimmed;
}

function stringList(value, field, fallback, allowEmpty = false) {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value)) fail(`${field} must be an array of strings`);
  const result = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      fail(`${field} must contain non-empty strings`);
    }
    const trimmed = item.trim();
    if (!result.includes(trimmed)) result.push(trimmed);
  }
  if (!allowEmpty && result.length === 0) fail(`${field} must contain at least one tool`);
  return result;
}

function assertPlaceholder(value, field, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.startsWith(PRUNE_MARKER) || value.length > 500) {
    fail(`${field} must be a string starting with ${PRUNE_MARKER} and at most 500 chars`);
  }
  return value;
}

function resolvePath(value, field, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(`${field} must be a non-empty string or null`);
  }
  return value.trim();
}

function resolveTurnWindow(value, fallback) {
  if (value === undefined) return fallback;
  if (value === null) return 0;
  if (Number.isInteger(value) && value > 0) return value;
  fail("errorPurge.staleInputAfterTurns must be a positive integer or null");
}

const strategyPreview = (raw, env, key, globalPreview) => {
  const envKey = `VIBE_CONTEXT_${key}_PREVIEW`;
  if (isTruthy(env[envKey])) return true;
  return raw.preview === undefined || raw.preview === null
    ? globalPreview
    : bool(raw.preview, `${key.toLowerCase()}.preview`);
};

const fields = (raw, defaults, prefix, keys) => {
  const out = {};
  for (const key of keys) out[key] = bool(raw[key], `${prefix}.${key}`, defaults[key]);
  return out;
};

function resolveDeduplication(raw) {
  if (raw === undefined) return { ...DEFAULT_CONFIG.deduplication };
  const r = object(raw, "deduplication");
  const D = DEFAULT_CONFIG.deduplication;
  const out = {
    enabled: bool(r.enabled, "deduplication.enabled", D.enabled),
    tools: stringList(r.tools, "deduplication.tools", D.tools),
  };
  for (const key of ["collapseReadWindows", "normalizeReadOutput"]) {
    if (r[key] !== undefined) out[key] = bool(r[key], `deduplication.${key}`);
  }
  return out;
}

function resolveErrorPurge(raw, env, globalPreview) {
  const D = DEFAULT_CONFIG.errorPurge;
  const r = raw === undefined ? {} : object(raw, "errorPurge");
  const disabled = isTruthy(env.VIBE_CONTEXT_ERROR_PURGE_DISABLED);
  const out = {
    enabled: disabled ? false : bool(r.enabled, "errorPurge.enabled", D.enabled),
    preview: strategyPreview(r, env, "ERROR_PURGE", globalPreview),
  };
  for (const key of ["placeholder", "duplicatePlaceholder", "inputPlaceholder", "staleInputPlaceholder"]) {
    out[key] = assertPlaceholder(r[key], `errorPurge.${key}`, D[key]);
  }
  Object.assign(
    out,
    fields(r, D, "errorPurge", [
      "redactInputPayload", "preserveAcrossUserTurns",
      "preserveRepeatedFailuresAcrossUserTurns", "preserveOnStateChanges",
      "pruneRepeatedFailures", "protectReferences", "shellExitReliable",
    ]),
  );
  out.staleInputAfterTurns = resolveTurnWindow(
    r.staleInputAfterTurns !== undefined ? r.staleInputAfterTurns : r.staleInputAfterUserTurns,
    D.staleInputAfterTurns,
  );
  out.barrierWriteTools = isTruthy(env.VIBE_CONTEXT_ERROR_PURGE_NO_WRITE_BARRIERS)
    ? false
    : bool(r.barrierWriteTools, "errorPurge.barrierWriteTools", D.barrierWriteTools);
  out.minSuccesses =
    r.minSuccesses === undefined
      ? D.minSuccesses
      : Number.isInteger(r.minSuccesses) && r.minSuccesses >= 1
        ? r.minSuccesses
        : fail("errorPurge.minSuccesses must be a positive integer");
  out.shellFailureDetection =
    r.shellFailureDetection === undefined
      ? D.shellFailureDetection
      : SHELL_FAILURE_DETECTION_MODES.includes(r.shellFailureDetection)
        ? r.shellFailureDetection
        : fail(
            `errorPurge.shellFailureDetection must be one of: ${SHELL_FAILURE_DETECTION_MODES.join(", ")}`,
          );
  return out;
}

function resolveLog(raw, env) {
  if (raw === undefined) {
    return {
      ...DEFAULT_CONFIG.log,
      enabled: !isTruthy(env.VIBE_CONTEXT_DEDUP_LOG_DISABLED) && DEFAULT_CONFIG.log.enabled,
    };
  }
  const r = object(raw, "log");
  const D = DEFAULT_CONFIG.log;
  return {
    enabled: isTruthy(env.VIBE_CONTEXT_DEDUP_LOG_DISABLED)
      ? false
      : bool(r.enabled, "log.enabled", D.enabled),
    onlyWhenActive: bool(r.onlyWhenActive, "log.onlyWhenActive", D.onlyWhenActive),
    path: resolvePath(r.path, "log.path", D.path),
    maxBytes:
      r.maxBytes === undefined
        ? D.maxBytes
        : Number.isInteger(r.maxBytes) && r.maxBytes > 0
          ? r.maxBytes
          : fail("log.maxBytes must be a positive integer"),
  };
}

function resolveSupersedeWrites(raw, env, globalPreview) {
  const D = DEFAULT_CONFIG.supersedeWrites;
  const r = raw === undefined ? {} : object(raw, "supersedeWrites");
  const disabled = isTruthy(env.VIBE_CONTEXT_SUPERSEDE_WRITES_DISABLED);
  const writeTools = stringList(r.writeTools, "supersedeWrites.writeTools", D.writeTools);
  let fullWriteTools = stringList(
    r.fullWriteTools,
    "supersedeWrites.fullWriteTools",
    D.fullWriteTools,
    true,
  );
  const invalid = fullWriteTools.filter((tool) => !writeTools.includes(tool));
  if (invalid.length > 0) {
    if (r.fullWriteTools !== undefined) {
      fail(
        "supersedeWrites.fullWriteTools must be a subset of supersedeWrites.writeTools " +
          `(not in writeTools: ${invalid.join(", ")})`,
      );
    }
    fullWriteTools = fullWriteTools.filter((tool) => writeTools.includes(tool));
  }
  return {
    enabled: disabled ? false : bool(r.enabled, "supersedeWrites.enabled", D.enabled),
    preview: strategyPreview(r, env, "SUPERSEDE_WRITES", globalPreview),
    placeholder: assertPlaceholder(r.placeholder, "supersedeWrites.placeholder", D.placeholder),
    writeTools,
    fullWriteTools,
    readTools: stringList(r.readTools, "supersedeWrites.readTools", D.readTools),
    barrierExemptTools: stringList(
      r.barrierExemptTools,
      "supersedeWrites.barrierExemptTools",
      D.barrierExemptTools,
      true,
    ),
    ...fields(r, D, "supersedeWrites", [
      "barrierExemptShellCommands", "preserveAcrossUserTurns",
      "barrierOnBroadMutations", "protectReferences", "requireFullRead",
      "allowOrderFallback",
    ]),
  };
}

function resolveSlimEdit(raw, env, globalPreview) {
  const D = DEFAULT_SLIM_EDIT;
  const r = raw === undefined ? {} : object(raw, "slimEdit");
  return {
    enabled: isTruthy(env.VIBE_CONTEXT_SLIM_EDIT_DISABLED)
      ? false
      : bool(r.enabled, "slimEdit.enabled", D.enabled),
    preview: strategyPreview(r, env, "SLIM_EDIT", globalPreview),
    ...fields(r, D, "slimEdit", ["toolDescriptions", "compactRead", "lineRangeEdit"]),
  };
}

/** Independent from pruning switches: measurement must never change pruning. */
function resolveTokenUsage(raw, env) {
  if (isTruthy(env.VIBE_TOKEN_USAGE_LOG_DISABLED)) {
    return { enabled: false, path: DEFAULT_CONFIG.tokenUsage.path };
  }
  if (raw === undefined) return { ...DEFAULT_CONFIG.tokenUsage };
  const r = object(raw, "tokenUsage");
  const D = DEFAULT_CONFIG.tokenUsage;
  return {
    enabled: bool(r.enabled, "tokenUsage.enabled", D.enabled),
    path: resolvePath(r.path, "tokenUsage.path", D.path),
  };
}

/** Resolve raw JSON config plus environment overrides; throws ConfigError on invalid fields. */
export function resolveConfig(raw = {}, env = process.env) {
  env = env ?? {};
  if (raw === null || raw === undefined) raw = {};
  if (!isObject(raw)) fail("config root must be an object");
  const enabled = raw.enabled === undefined ? DEFAULT_CONFIG.enabled : bool(raw.enabled, "enabled");
  const configuredPreview =
    raw.preview === undefined ? DEFAULT_CONFIG.preview : bool(raw.preview, "preview");
  const globalPreview = isTruthy(env.VIBE_CONTEXT_DEDUP_PREVIEW);
  const preview = globalPreview ? true : configuredPreview;
  const errorPurge = resolveErrorPurge(raw.errorPurge, env, preview);
  const supersedeWrites = resolveSupersedeWrites(raw.supersedeWrites, env, preview);
  const slimEdit = resolveSlimEdit(raw.slimEdit, env, preview);
  if (globalPreview) {
    errorPurge.preview = true;
    supersedeWrites.preview = true;
    slimEdit.preview = true;
  }
  return {
    enabled: isTruthy(env.VIBE_CONTEXT_DEDUP_DISABLED) ? false : enabled,
    preview,
    tools: stringList(raw.tools, "tools", DEFAULT_CONFIG.tools),
    placeholder: assertPlaceholder(raw.placeholder, "placeholder", DEFAULT_CONFIG.placeholder),
    protectCallIdReferences: bool(
      raw.protectCallIdReferences,
      "protectCallIdReferences",
      DEFAULT_CONFIG.protectCallIdReferences,
    ),
    mutationTools: stringList(raw.mutationTools, "mutationTools", DEFAULT_CONFIG.mutationTools),
    protectedTools: stringList(
      raw.protectedTools,
      "protectedTools",
      DEFAULT_CONFIG.protectedTools,
      true,
    ),
    protectedFilePatterns: stringList(
      raw.protectedFilePatterns,
      "protectedFilePatterns",
      DEFAULT_CONFIG.protectedFilePatterns,
      true,
    ),
    referenceProtection: resolveReferenceProtection(raw.referenceProtection),
    deduplication: resolveDeduplication(raw.deduplication),
    errorPurge,
    supersedeWrites,
    slimEdit,
    log: resolveLog(raw.log, env),
    tokenUsage: resolveTokenUsage(raw.tokenUsage, env),
  };
}
