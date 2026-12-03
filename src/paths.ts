/** S3 limits object keys to 1024 bytes of UTF-8. */
export const S3_MAX_KEY_BYTES = 1024;

declare const resolvedKeyBrand: unique symbol;

/**
 * A full S3 key produced by resolveKey(). It is a plain string at runtime; the brand only
 * exists at compile time so that storage.ts cannot be called with an unchecked key.
 */
export type ResolvedKey = string & { readonly [resolvedKeyBrand]: true };

/**
 * Raised when a user supplied path is rejected by the path jail. The message is a short,
 * static reason that never contains the root prefix, so it is safe to show to the client.
 */
export class PathOutsideRootError extends Error {
  override readonly name = "PathOutsideRootError";
}

export interface ResolveOptions {
  /** Treat the path as a folder: the resulting key ends with "/" (unless it is the root). */
  dir?: boolean;
}

/** True if the string contains a C0 control (including NUL), DEL, or a C1 control. */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Shared path jail checks (PLAN.md section 3, rules 1-6). Returns the non-empty segments of
 * the path. A single trailing "/" is allowed (and dropped); other empty segments are not.
 * The input is never URL-decoded.
 */
function cleanSegments(userPath: string): string[] {
  if (!userPath.isWellFormed() || hasControlChar(userPath)) throw new PathOutsideRootError("invalid character");
  if (userPath.includes("\\")) throw new PathOutsideRootError("backslash not allowed");

  const trimmed = userPath.replace(/^\/+/, "");
  const segments = trimmed === "" ? [] : trimmed.split("/");
  const last = segments.length - 1;

  segments.forEach((segment, i) => {
    if (segment === "." || segment === "..") throw new PathOutsideRootError("relative segment");
    // A single trailing "/" (folder) is allowed; empty segments in the middle are not.
    if (segment === "" && i !== last) throw new PathOutsideRootError("empty segment");
  });
  return segments.filter(Boolean);
}

/**
 * Map a path relative to the workspace root onto a full S3 key under `root`.
 * Implements the rules in PLAN.md section 3 (Lapis 1). The input is never URL-decoded.
 *
 * @param root Validated root prefix (non-empty, ends with "/").
 * @param userPath Path supplied by the client, relative to the root.
 * @throws PathOutsideRootError when the path is not allowed.
 */
export function resolveKey(root: string, userPath: string, opts: ResolveOptions = {}): ResolvedKey {
  // Programming error guard: config.ts validates the root before any tool runs.
  if (root === "" || !root.endsWith("/")) throw new Error("resolveKey: invalid root prefix");

  const segments = cleanSegments(userPath);

  let key = root + segments.join("/");
  if (opts.dir && segments.length > 0 && !key.endsWith("/")) key += "/";

  if (!key.startsWith(root)) throw new PathOutsideRootError("outside root");
  if (Buffer.byteLength(key, "utf8") > S3_MAX_KEY_BYTES) throw new PathOutsideRootError("key too long");
  return key as ResolvedKey;
}

/**
 * Convert a full S3 key back to a path relative to `root`.
 * Returns null for keys outside the root; callers must drop those entries.
 */
export function toRelative(root: string, key: string): string | null {
  return key.startsWith(root) ? key.slice(root.length) : null;
}

/** Upper bound on entries in S3_ROOT_PREFIXES. */
export const MAX_ROOT_PREFIXES = 200;

/**
 * Deduplicate a list of valid root prefixes and collapse nested ones: if "a/" and "a/b/" are
 * both listed, only "a/" is kept (it already covers "a/b/"). The result is sorted, so the order
 * is deterministic.
 */
export function collapsePrefixes(prefixes: readonly string[]): string[] {
  const unique = [...new Set(prefixes)].sort();
  const kept: string[] = [];
  for (const p of unique) {
    // Sorted order puts "a/" before "a/b/", so every possible parent was already considered.
    if (!kept.some((parent) => p.startsWith(parent))) kept.push(p);
  }
  return kept;
}

/**
 * Path jail for one server configuration. Two modes:
 * - single (S3_ROOT_PREFIX): client paths are relative to the root; "" is the root itself.
 * - multi (S3_ROOT_PREFIXES): client paths are bucket-relative keys that must fall under one
 *   of the allowed prefixes; "" is a virtual root that does not exist in S3.
 */
export interface PathJail {
  readonly mode: "single" | "multi";
  /** Multi mode: the allowed prefixes (sorted, collapsed). Single mode: just the root. */
  readonly prefixes: readonly string[];
  /**
   * Map a client path to a full S3 key. Returns null only in multi mode, for the virtual root
   * (empty path); callers must not send null to S3.
   * @throws PathOutsideRootError when the path is not allowed.
   */
  resolve(userPath: string, opts?: ResolveOptions): ResolvedKey | null;
  /** Client-facing form of a raw S3 key, or null if the key is outside the jail (drop it). */
  relative(key: string): string | null;
  /** True for the key that stands for a root itself: not a file. */
  isRootKey(key: string): boolean;
}

export function singleJail(root: string): PathJail {
  return {
    mode: "single",
    prefixes: [root],
    resolve: (userPath, opts) => resolveKey(root, userPath, opts),
    relative: (key) => toRelative(root, key),
    isRootKey: (key) => key === root,
  };
}

export function multiJail(prefixes: readonly string[]): PathJail {
  if (prefixes.length === 0 || prefixes.some((p) => p === "" || !p.endsWith("/"))) {
    // Programming error guard: config.ts validates the prefixes before any tool runs.
    throw new Error("multiJail: invalid root prefixes");
  }
  const allowed = collapsePrefixes(prefixes);
  const covers = (key: string): boolean => allowed.some((p) => key.startsWith(p));
  return {
    mode: "multi",
    prefixes: allowed,
    resolve(userPath, opts = {}) {
      const segments = cleanSegments(userPath);
      if (segments.length === 0) return null;
      let key = segments.join("/");
      if (opts.dir) key += "/";
      // Prefixes end with "/", so "agent" (as a folder: "agent/") matches "agent/" but
      // "agent-backup/x" does not.
      if (!covers(key)) throw new PathOutsideRootError("outside root");
      if (Buffer.byteLength(key, "utf8") > S3_MAX_KEY_BYTES) throw new PathOutsideRootError("key too long");
      return key as ResolvedKey;
    },
    relative: (key) => (covers(key) ? key : null),
    isRootKey: (key) => allowed.includes(key),
  };
}

/** Build the jail for a validated config (exactly one of the two fields is set). */
export function createJail(config: { rootPrefix: string | undefined; rootPrefixes: readonly string[] }): PathJail {
  if (config.rootPrefix !== undefined) return singleJail(config.rootPrefix);
  return multiJail(config.rootPrefixes);
}
