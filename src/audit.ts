import type { ErrorCode } from "./errors.js";

/**
 * Structured audit log (PLAN.md section 9, Fase 2): exactly one JSON line per tool call,
 * written to stderr (stdout belongs to the MCP stdio protocol). Independent of
 * MCP_S3_LOG_LEVEL. When a store is set (auditFile.ts, MCP_S3_AUDIT_LOG_DIR) the same
 * record is also appended to a daily file; stderr is written in either case.
 *
 * A line contains only: time, tool name, the relative path argument(s) as sent by the client,
 * the result ("ok" / "error"), the generic error code from errors.ts, the number of bytes read
 * (read_object), and the duration. It never contains bucket names, the root prefix, full S3
 * keys, file contents, credentials, tokens, or passwords.
 *
 * Example:
 * {"type":"audit","time":"2026-11-26T10:00:00.000Z","tool":"read_object","path":"a.txt","result":"ok","bytes":12,"duration_ms":8}
 */

/** Path-like tool arguments (and the search glob) that are copied into the audit line. */
export const AUDITED_PATH_ARGS = ["path", "pattern"] as const;
type AuditedPathArg = (typeof AUDITED_PATH_ARGS)[number];

/** Upper bound on a path copied into an audit line (input paths are limited to 1024 by schema). */
const MAX_AUDIT_PATH_LENGTH = 1024;
const MAX_AUDIT_PROVIDER_LENGTH = 64;

/** At most this many returned paths are copied into one audit record; the rest is only counted. */
export const MAX_AUDIT_RESULT_PATHS = 100;

export interface AuditRecord {
  type: "audit";
  /** Start of the call, ISO 8601 UTC. */
  time: string;
  tool: string;
  /** Provider name (S3_PROVIDERS), as sent by the client or the single default provider. */
  provider?: string;
  path?: string;
  /** Glob pattern of search_objects, as sent by the client. */
  pattern?: string;
  result: "ok" | "error";
  /** Generic error code (errors.ts) when result is "error". */
  code?: ErrorCode;
  /** Bytes read from storage, when the tool reads object data. */
  bytes?: number;
  /** Relative paths the call returned (first MAX_AUDIT_RESULT_PATHS). */
  result_paths?: string[];
  /** How many paths the call returned in total. */
  result_count?: number;
  /** True when result_paths holds fewer paths than result_count. */
  result_truncated?: boolean;
  duration_ms: number;
}

/** Filled in by a handler while it runs; the wrapper copies it into the audit line. */
export interface AuditDetails {
  /** Resolved provider name; set once the provider argument was accepted (used when the client omitted it). */
  provider?: string;
  bytes?: number;
  /** Relative paths of the result (all of them; the wrapper keeps the first MAX_AUDIT_RESULT_PATHS). */
  resultPaths?: readonly string[];
}

export type AuditSink = (line: string) => void;

const stderrSink: AuditSink = (line) => {
  console.error(line);
};

let sink: AuditSink = stderrSink;

/** Replace where audit lines go (e.g. capture them in tests). Pass undefined to restore stderr. */
export function setAuditSink(next: AuditSink | undefined): void {
  sink = next ?? stderrSink;
}

/** Additional destination for audit records. write() must return at once and never throw. */
export interface AuditStore {
  write(record: AuditRecord): void;
}

let store: AuditStore | undefined;

/** Also save audit records to a store (e.g. the daily file). Pass undefined to remove it. */
export function setAuditStore(next: AuditStore | undefined): void {
  store = next;
}

/** Provider argument of a tool call, truncated (it is client input; unknown names are audited as sent). */
export function auditProvider(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const value: unknown = (args as Record<string, unknown>)["provider"];
  return typeof value === "string" ? value.slice(0, MAX_AUDIT_PROVIDER_LENGTH) : undefined;
}

/** Relative path arguments of a tool call (only string values of the known argument names). */
export function auditPaths(args: unknown): Partial<Record<AuditedPathArg, string>> {
  const paths: Partial<Record<AuditedPathArg, string>> = {};
  if (typeof args !== "object" || args === null) return paths;
  for (const name of AUDITED_PATH_ARGS) {
    const value: unknown = (args as Record<string, unknown>)[name];
    if (typeof value === "string") paths[name] = value.slice(0, MAX_AUDIT_PATH_LENGTH);
  }
  return paths;
}

function resultFields(details: AuditDetails): Partial<AuditRecord> {
  const all = details.resultPaths;
  if (all === undefined) return {};
  const kept = all.slice(0, MAX_AUDIT_RESULT_PATHS).map((p) => p.slice(0, MAX_AUDIT_PATH_LENGTH));
  return { result_paths: kept, result_count: all.length, result_truncated: all.length > kept.length };
}

export interface AuditCall {
  /** Mutable details the handler can fill in (e.g. bytes read). */
  details: AuditDetails;
  ok(): void;
  /** `code` is omitted when a handler returned an error result instead of throwing. */
  error(code?: ErrorCode): void;
}

/** Start auditing one tool call. Exactly one of ok() / error() must be called when it ends. */
export function startAudit(tool: string, args: unknown, now: () => number = Date.now): AuditCall {
  const started = now();
  const paths = auditPaths(args);
  const provider = auditProvider(args);
  const details: AuditDetails = {};
  let done = false;

  const finish = (result: "ok" | "error", code?: ErrorCode): void => {
    if (done) return;
    done = true;
    const record: AuditRecord = {
      type: "audit",
      time: new Date(started).toISOString(),
      tool,
      ...((details.provider ?? provider) === undefined ? {} : { provider: details.provider ?? provider }),
      ...paths,
      result,
      ...(code === undefined ? {} : { code }),
      ...(details.bytes === undefined ? {} : { bytes: details.bytes }),
      ...resultFields(details),
      duration_ms: Math.max(0, now() - started),
    };
    try {
      sink(JSON.stringify(record));
    } catch {
      // Auditing must never break a tool call.
    }
    // Separate try: a failing stderr sink must not stop the record reaching the store.
    try {
      store?.write(record);
    } catch {
      // Auditing must never break a tool call.
    }
  };

  return {
    details,
    ok: () => {
      finish("ok");
    },
    error: (code) => {
      finish("error", code);
    },
  };
}
