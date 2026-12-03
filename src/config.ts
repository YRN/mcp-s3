import { z } from "zod";

import { collapsePrefixes, hasControlChar, MAX_ROOT_PREFIXES, S3_MAX_KEY_BYTES } from "./paths.js";
import { Secret } from "./secret.js";
import { parseTokenKey } from "./tokens.js";

/** S3 limits a single ListObjectsV2 page to 1000 keys. */
export const S3_MAX_LIST_KEYS = 1000;

export const LOG_LEVELS = ["DEBUG", "INFO", "WARN", "ERROR"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const TRANSPORTS = ["stdio", "http"] as const;
export type Transport = (typeof TRANSPORTS)[number];

/** Startup configuration error. The message is meant for stderr and never echoes env values. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.issues = issues;
  }
}

/**
 * Validate S3_ROOT_PREFIX (or one S3_ROOT_PREFIXES entry; `name` is only used in the message). Returns a problem description, or null when the prefix is valid.
 *
 * Rules (PLAN.md section 3): non-empty, ends with "/", no "." or ".." segment.
 * Additionally rejected because they can never be produced safely by resolveKey():
 * control characters, backslashes, empty segments (leading "/" or "//"), and prefixes
 * that already exceed the S3 key length limit.
 */
export function rootPrefixProblem(value: string, name = "S3_ROOT_PREFIX"): string | null {
  if (value === "") return `${name} must not be empty (whole-bucket access is not supported)`;
  if (!value.isWellFormed() || hasControlChar(value)) return `${name} must not contain control or invalid characters`;
  if (value.includes("\\")) return `${name} must not contain a backslash`;
  if (!value.endsWith("/")) return `${name} must end with '/' (e.g. claude-workspace/)`;

  const segments = value.slice(0, -1).split("/");
  if (segments.some((s) => s === "." || s === "..")) return `${name} must not contain '.' or '..' segments`;
  if (segments.some((s) => s === "")) return `${name} must not start with '/' or contain empty segments ('//')`;
  if (Buffer.byteLength(value, "utf8") >= S3_MAX_KEY_BYTES) return `${name} must be shorter than ${S3_MAX_KEY_BYTES} bytes`;
  return null;
}

/** Split a comma-separated list (S3_ROOT_PREFIXES, S3_PROVIDERS); each entry is trimmed of surrounding whitespace. */
function splitPrefixList(value: string): string[] {
  return value.split(",").map((entry) => entry.replace(/^[ \t]+|[ \t]+$/g, ""));
}

interface RootPrefixResult {
  issues: string[];
  /** Valid single root, when S3_ROOT_PREFIX is used. */
  single: string | undefined;
  /** Deduplicated, collapsed prefixes, when S3_ROOT_PREFIXES is used. */
  multi: string[];
}

/**
 * Validate the root prefix settings: exactly one of the two variables, each prefix valid under
 * rootPrefixProblem(), at most MAX_ROOT_PREFIXES distinct entries. Messages never echo values.
 */
function rootPrefixIssues(single: string | undefined, list: string | undefined): RootPrefixResult {
  const result: RootPrefixResult = { issues: [], single: undefined, multi: [] };
  if (single === undefined && list === undefined) {
    result.issues.push("S3_ROOT_PREFIX is required (or set S3_ROOT_PREFIXES for several roots)");
    return result;
  }
  if (single !== undefined && list !== undefined) {
    result.issues.push("S3_ROOT_PREFIX and S3_ROOT_PREFIXES must not both be set; use exactly one");
    return result;
  }
  if (single !== undefined) {
    const problem = rootPrefixProblem(single);
    if (problem === null) result.single = single;
    else result.issues.push(problem);
    return result;
  }

  const entries = splitPrefixList(list ?? "");
  const valid: string[] = [];
  entries.forEach((entry, i) => {
    const problem = rootPrefixProblem(entry, `S3_ROOT_PREFIXES entry ${i + 1}`);
    if (problem === null) valid.push(entry);
    else result.issues.push(problem);
  });
  const distinct = new Set(entries);
  if (distinct.size > MAX_ROOT_PREFIXES) {
    result.issues.push(`S3_ROOT_PREFIXES must contain at most ${MAX_ROOT_PREFIXES} distinct entries`);
  }
  if (result.issues.length === 0) result.multi = collapsePrefixes(valid);
  return result;
}

function flag(name: string, defaultValue: boolean) {
  return z
    .stringbool({ error: `${name} must be a boolean (true/false)` })
    .default(defaultValue);
}

function positiveInt(name: string, defaultValue: number, max: number = Number.MAX_SAFE_INTEGER) {
  return z
    .string()
    .regex(/^\d+$/, `${name} must be a positive integer`)
    .transform(Number)
    .pipe(
      z
        .number()
        .int()
        .min(1, `${name} must be at least 1`)
        .max(max, `${name} must be at most ${max}`),
    )
    .default(defaultValue);
}

const EnvSchema = z.object({
  // Legacy single-provider variables (provider "default"). Required-ness is checked in
  // parseProviders(): they are forbidden when S3_PROVIDERS is set.
  S3_BUCKET: z.string().min(1, "S3_BUCKET must not be empty").optional(),
  // Comma-separated provider names; per-provider variables are read in parseProviders().
  S3_PROVIDERS: z.string().optional(),
  // Exactly one of S3_ROOT_PREFIX / S3_ROOT_PREFIXES must be set. Checked in loadConfig() via
  // rootPrefixIssues(), not here: object-level refinements are skipped when another field fails,
  // and all problems should be reported at once.
  S3_ROOT_PREFIX: z.string().optional(),
  S3_ROOT_PREFIXES: z.string().optional(),
  AWS_REGION: z.string().min(1, "AWS_REGION must not be empty").optional(),
  S3_ENDPOINT_URL: z
    .url({ protocol: /^https?$/, error: "S3_ENDPOINT_URL must be an http(s) URL" })
    .optional(),
  S3_FORCE_PATH_STYLE: flag("S3_FORCE_PATH_STYLE", false),
  // Optional host that browsers can reach, used only to sign view links (see MCP_S3_PRESIGN_URLS).
  S3_PUBLIC_ENDPOINT_URL: z
    .url({ protocol: /^https?$/, error: "S3_PUBLIC_ENDPOINT_URL must be an http(s) URL" })
    .optional(),
  // Off by default: a signed link contains the bucket name and the full S3 key.
  MCP_S3_PRESIGN_URLS: flag("MCP_S3_PRESIGN_URLS", false),
  MCP_S3_PRESIGN_TTL_SECONDS: positiveInt("MCP_S3_PRESIGN_TTL_SECONDS", 900, 3600),
  MCP_S3_READ_ONLY: flag("MCP_S3_READ_ONLY", true),
  MCP_S3_ALLOW_DELETE: flag("MCP_S3_ALLOW_DELETE", false),
  MCP_S3_MAX_READ_BYTES: positiveInt("MCP_S3_MAX_READ_BYTES", 1_048_576),
  MCP_S3_MAX_WRITE_BYTES: positiveInt("MCP_S3_MAX_WRITE_BYTES", 5_242_880),
  MCP_S3_MAX_LIST_KEYS: positiveInt("MCP_S3_MAX_LIST_KEYS", 200, S3_MAX_LIST_KEYS),
  MCP_S3_TRANSPORT: z
    .enum(TRANSPORTS, { error: `MCP_S3_TRANSPORT must be one of: ${TRANSPORTS.join(", ")}` })
    .default("stdio"),
  MCP_S3_LOG_LEVEL: z
    .string()
    .transform((value) => value.toUpperCase())
    .pipe(z.enum(LOG_LEVELS, { error: `MCP_S3_LOG_LEVEL must be one of: ${LOG_LEVELS.join(", ")}` }))
    .default("INFO"),
  // Secret: the value is turned into a KeyObject (never serialized or printed) and no issue
  // message ever contains it.
  MCP_S3_TOKEN_KEY: z
    .string()
    .transform((value, ctx) => {
      const key = parseTokenKey(value);
      if (key === null) {
        ctx.addIssue({
          code: "custom",
          message: "MCP_S3_TOKEN_KEY must be exactly 32 bytes encoded as base64 (e.g. the output of `openssl rand -base64 32`)",
        });
        return z.NEVER;
      }
      return key;
    })
    .optional(),
  // Folder for the daily audit files (auditFile.ts). Not set: audit lines go to stderr only.
  MCP_S3_AUDIT_LOG_DIR: z
    .string()
    .refine((value) => !hasControlChar(value), "MCP_S3_AUDIT_LOG_DIR must not contain control characters")
    .optional(),
  // Only documented here: deploy/prune-audit-logs.sh (cron) uses it, the server does not.
  MCP_S3_AUDIT_RETENTION_DAYS: positiveInt("MCP_S3_AUDIT_RETENTION_DAYS", 30, 3650),
}).superRefine((env, ctx) => {
  if (env.MCP_S3_TRANSPORT !== "http") return;
  if (env.MCP_S3_TOKEN_KEY === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["MCP_S3_TOKEN_KEY"],
      message:
        "MCP_S3_TOKEN_KEY is required when MCP_S3_TRANSPORT=http (continuation tokens and OAuth tokens must survive restarts)",
    });
  }
  // PLAN.md section 9, Fase 3: the remote (HTTP) mode is always read-only.
  if (!env.MCP_S3_READ_ONLY) {
    ctx.addIssue({
      code: "custom",
      path: ["MCP_S3_READ_ONLY"],
      message: "MCP_S3_READ_ONLY=false is not allowed when MCP_S3_TRANSPORT=http (the HTTP mode is always read-only)",
    });
  }
  if (env.MCP_S3_ALLOW_DELETE) {
    ctx.addIssue({
      code: "custom",
      path: ["MCP_S3_ALLOW_DELETE"],
      message: "MCP_S3_ALLOW_DELETE=true is not allowed when MCP_S3_TRANSPORT=http (the HTTP mode is always read-only)",
    });
  }
});

const ConfigSchema = EnvSchema.transform((env) => ({
  /** Legacy single-provider variables; turned into `providers` by parseProviders(). */
  legacy: {
    bucket: env.S3_BUCKET,
    region: env.AWS_REGION,
    endpoint: env.S3_ENDPOINT_URL,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    publicEndpoint: env.S3_PUBLIC_ENDPOINT_URL,
  },
  providerNames: env.S3_PROVIDERS,
  /** Single-root mode (S3_ROOT_PREFIX). undefined in multi-root mode. */
  rootPrefix: rootPrefixIssues(env.S3_ROOT_PREFIX, env.S3_ROOT_PREFIXES).single,
  /**
   * Multi-root mode (S3_ROOT_PREFIXES): deduplicated, collapsed (nested ones removed) and
   * sorted. Empty in single-root mode.
   */
  rootPrefixes: rootPrefixIssues(env.S3_ROOT_PREFIX, env.S3_ROOT_PREFIXES).multi,
  /** Signed view links (include_urls). `enabled` is MCP_S3_PRESIGN_URLS, `ttlSeconds` their lifetime. */
  presign: { enabled: env.MCP_S3_PRESIGN_URLS, ttlSeconds: env.MCP_S3_PRESIGN_TTL_SECONDS },
  readOnly: env.MCP_S3_READ_ONLY,
  allowDelete: env.MCP_S3_ALLOW_DELETE,
  maxReadBytes: env.MCP_S3_MAX_READ_BYTES,
  maxWriteBytes: env.MCP_S3_MAX_WRITE_BYTES,
  maxListKeys: env.MCP_S3_MAX_LIST_KEYS,
  transport: env.MCP_S3_TRANSPORT,
  logLevel: env.MCP_S3_LOG_LEVEL,
  /**
   * AES-256-GCM key for continuation tokens, from MCP_S3_TOKEN_KEY. undefined means "not
   * configured": stdio mode then uses a random key per process (tokens.ts).
   */
  tokenKey: env.MCP_S3_TOKEN_KEY,
  /** Folder for the daily audit files (MCP_S3_AUDIT_LOG_DIR). undefined means stderr only. */
  auditLogDir: env.MCP_S3_AUDIT_LOG_DIR,
  /** Documentation only: the prune script (cron) uses MCP_S3_AUDIT_RETENTION_DAYS, the server does not. */
  auditRetentionDays: env.MCP_S3_AUDIT_RETENTION_DAYS,
}));

/** Name of the provider built from the legacy variables (S3_PROVIDERS not set). */
export const DEFAULT_PROVIDER = "default";
export const MAX_PROVIDERS = 10;
export const PROVIDER_NAME_PATTERN = /^[a-z0-9-]{1,32}$/;

/** One object storage provider: its own bucket, endpoint, and credentials. Root prefixes are shared. */
export interface ProviderConfig {
  name: string;
  bucket: string;
  region: string;
  endpoint: string | undefined;
  forcePathStyle: boolean;
  /** Endpoint used to sign view links; falls back to `endpoint`. */
  publicEndpoint: string | undefined;
  /** Explicit credentials (S3_<NAME>_ACCESS_KEY_ID / _SECRET_ACCESS_KEY); both or neither. Never logged. */
  accessKeyId: Secret | undefined;
  secretAccessKey: Secret | undefined;
  /** Shared-config profile (S3_<NAME>_PROFILE). Not set together with explicit credentials. */
  profile: string | undefined;
}

type Env = Readonly<Record<string, string | undefined>>;
type Parsed = z.infer<typeof ConfigSchema>;

export type Config = Omit<Parsed, "legacy" | "providerNames"> & {
  /** All providers (1-10). Without S3_PROVIDERS: one provider named "default" from the legacy variables. */
  providers: readonly ProviderConfig[];
  /** First provider's settings, kept for single-provider callers. */
  bucket: string;
  region: string;
  endpoint: string | undefined;
  forcePathStyle: boolean;
  publicEndpoint: string | undefined;
};

/** Environment variable prefix of a provider: "linode-sg" becomes "S3_LINODE_SG_". */
export function providerEnvPrefix(name: string): string {
  return `S3_${name.toUpperCase().replaceAll("-", "_")}_`;
}

/** Legacy variables that make no sense (and are rejected) together with S3_PROVIDERS. */
const LEGACY_PROVIDER_VARS = ["S3_BUCKET", "S3_ENDPOINT_URL", "S3_FORCE_PATH_STYLE", "S3_PUBLIC_ENDPOINT_URL"] as const;

function isSet(env: Env, name: string): boolean {
  const value = env[name];
  return value !== undefined && value !== "";
}

/** Validate one value with a zod schema; the message never contains the value. */
function check<T>(schema: z.ZodType<T>, value: string | undefined, issues: string[]): T | undefined {
  if (value === undefined || value === "") return undefined;
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  for (const issue of result.error.issues) issues.push(issue.message);
  return undefined;
}

function parseProvider(name: string, env: Env, issues: string[]): ProviderConfig | undefined {
  const prefix = providerEnvPrefix(name);
  const v = (suffix: string): string => `${prefix}${suffix}`;
  const before = issues.length;

  for (const forbidden of ["ROOT_PREFIX", "ROOT_PREFIXES"]) {
    if (isSet(env, v(forbidden))) {
      issues.push(`${v(forbidden)} is not supported: the root prefix is shared by all providers (use S3_ROOT_PREFIX or S3_ROOT_PREFIXES)`);
    }
  }

  const text = (suffix: string): z.ZodString => z.string().min(1, `${v(suffix)} must not be empty`);
  const url = (suffix: string) => z.url({ protocol: /^https?$/, error: `${v(suffix)} must be an http(s) URL` });
  const bool = z.stringbool({ error: `${v("FORCE_PATH_STYLE")} must be a boolean (true/false)` });

  const bucket = env[v("BUCKET")];
  if (bucket === undefined || bucket === "") issues.push(`${v("BUCKET")} is required`);
  const region = env[v("REGION")];
  if (region === undefined || region === "") issues.push(`${v("REGION")} is required`);
  const endpoint = check(url("ENDPOINT_URL"), env[v("ENDPOINT_URL")], issues);
  const forcePathStyle = check(bool, env[v("FORCE_PATH_STYLE")], issues) ?? false;
  const publicEndpoint = check(url("PUBLIC_ENDPOINT_URL"), env[v("PUBLIC_ENDPOINT_URL")], issues);
  const accessKeyId = check(text("ACCESS_KEY_ID"), env[v("ACCESS_KEY_ID")], issues);
  const secretAccessKey = check(text("SECRET_ACCESS_KEY"), env[v("SECRET_ACCESS_KEY")], issues);
  const profile = check(text("PROFILE"), env[v("PROFILE")], issues);

  if ((accessKeyId === undefined) !== (secretAccessKey === undefined)) {
    issues.push(`${v("ACCESS_KEY_ID")} and ${v("SECRET_ACCESS_KEY")} must be set together`);
  }
  if (accessKeyId !== undefined && profile !== undefined) {
    issues.push(`${v("PROFILE")} must not be set together with ${v("ACCESS_KEY_ID")}`);
  }
  // Without explicit credentials the SDK default chain (global AWS_* variables) would be used.
  // That is fine for AWS itself, but must never be sent to a custom endpoint of another provider.
  if (endpoint !== undefined && accessKeyId === undefined && profile === undefined) {
    issues.push(`${v("ACCESS_KEY_ID")} and ${v("SECRET_ACCESS_KEY")} (or ${v("PROFILE")}) are required when ${v("ENDPOINT_URL")} is set`);
  }

  if (issues.length > before || bucket === undefined || region === undefined) return undefined;
  return {
    name,
    bucket,
    region,
    endpoint,
    forcePathStyle,
    publicEndpoint,
    accessKeyId: accessKeyId === undefined ? undefined : new Secret(accessKeyId),
    secretAccessKey: secretAccessKey === undefined ? undefined : new Secret(secretAccessKey),
    profile,
  };
}

/** Validate S3_PROVIDERS: 1-10 unique names matching PROVIDER_NAME_PATTERN. Messages never echo names. */
function providerNameIssues(names: readonly string[]): string[] {
  const issues: string[] = [];
  if (names.length > MAX_PROVIDERS) issues.push(`S3_PROVIDERS must contain at most ${MAX_PROVIDERS} names`);
  names.forEach((name, i) => {
    if (!PROVIDER_NAME_PATTERN.test(name)) {
      issues.push(`S3_PROVIDERS entry ${i + 1} must match [a-z0-9-]{1,32}`);
    } else if (name === "public") {
      // S3_PUBLIC_ENDPOINT_URL is the legacy variable; S3_PUBLIC_ENDPOINT_URL would be ambiguous.
      issues.push(`S3_PROVIDERS entry ${i + 1} uses a reserved name`);
    }
  });
  if (new Set(names).size !== names.length) issues.push("S3_PROVIDERS must not contain duplicate names");
  return issues;
}

/**
 * Providers from S3_PROVIDERS and the S3_<NAME>_* variables, or one provider "default" from the
 * legacy variables when S3_PROVIDERS is not set.
 */
function parseProviders(parsed: Parsed, env: Env): { providers: ProviderConfig[]; issues: string[] } {
  const issues: string[] = [];
  const list = parsed.providerNames;

  if (list === undefined) {
    const { bucket, region, endpoint, forcePathStyle, publicEndpoint } = parsed.legacy;
    if (bucket === undefined) issues.push("S3_BUCKET is required");
    if (region === undefined) issues.push("AWS_REGION is required");
    if (bucket === undefined || region === undefined) return { providers: [], issues };
    return {
      providers: [
        { name: DEFAULT_PROVIDER, bucket, region, endpoint, forcePathStyle, publicEndpoint, accessKeyId: undefined, secretAccessKey: undefined, profile: undefined },
      ],
      issues,
    };
  }

  for (const name of LEGACY_PROVIDER_VARS) {
    if (isSet(env, name)) issues.push(`S3_PROVIDERS and ${name} must not both be set; configure each provider with S3_<NAME>_* variables`);
  }
  const names = splitPrefixList(list);
  const nameIssues = providerNameIssues(names);
  issues.push(...nameIssues);
  if (nameIssues.length > 0) return { providers: [], issues };

  const providers: ProviderConfig[] = [];
  for (const name of names) {
    const provider = parseProvider(name, env, issues);
    if (provider !== undefined) providers.push(provider);
  }
  return { providers, issues };
}

const ENV_NAMES = Object.keys(EnvSchema.shape) as (keyof typeof EnvSchema.shape)[];
// An empty value of these is passed on and reported ("must not be empty") instead of ignored.
const REQUIRED_ENV_NAMES: ReadonlySet<string> = new Set(["S3_BUCKET", "S3_ROOT_PREFIX", "S3_ROOT_PREFIXES", "AWS_REGION"]);

/** Variables that only matter in single-provider mode; an empty value is then ignored when S3_PROVIDERS is set. */
const LEGACY_REQUIRED_ENV_NAMES: ReadonlySet<string> = new Set(["S3_BUCKET", "AWS_REGION"]);

/**
 * Parse and validate configuration from environment variables.
 *
 * Empty strings for optional variables are treated as "not set" so they fall back to their
 * defaults; an empty required variable is reported as "must not be empty". Without S3_PROVIDERS,
 * credentials (AWS_PROFILE, AWS_ACCESS_KEY_ID, ...) are intentionally not read here: the AWS SDK
 * default credential provider chain picks them up. With S3_PROVIDERS, each provider can carry its
 * own credentials (S3_<NAME>_ACCESS_KEY_ID, ...), wrapped in Secret. Messages never echo values.
 *
 * @throws ConfigError when any variable is missing or invalid.
 */
export function loadConfig(env: Env = process.env): Config {
  const multiProvider = isSet(env, "S3_PROVIDERS");
  const input: Record<string, string> = {};
  for (const name of ENV_NAMES) {
    const value = env[name];
    if (value === undefined) continue;
    if (value === "" && !(REQUIRED_ENV_NAMES.has(name) && !(multiProvider && LEGACY_REQUIRED_ENV_NAMES.has(name)))) continue;
    input[name] = value;
  }

  const result = ConfigSchema.safeParse(input);
  const rootIssues = rootPrefixIssues(input["S3_ROOT_PREFIX"], input["S3_ROOT_PREFIXES"]).issues;
  const issues: string[] = [...rootIssues];
  if (!result.success) {
    issues.push(
      ...result.error.issues.map((issue) => {
        const name = issue.path.map(String).join(".");
        return issue.message.startsWith(name) || name === "" ? issue.message : `${name}: ${issue.message}`;
      }),
    );
    throw new ConfigError(issues);
  }

  const parsed = result.data;
  const { providers, issues: providerIssues } = parseProviders(parsed, env);
  issues.push(...providerIssues);
  const first = providers[0];
  if (issues.length > 0 || first === undefined) throw new ConfigError(issues);

  return {
    rootPrefix: parsed.rootPrefix,
    rootPrefixes: parsed.rootPrefixes,
    presign: parsed.presign,
    readOnly: parsed.readOnly,
    allowDelete: parsed.allowDelete,
    maxReadBytes: parsed.maxReadBytes,
    maxWriteBytes: parsed.maxWriteBytes,
    maxListKeys: parsed.maxListKeys,
    transport: parsed.transport,
    logLevel: parsed.logLevel,
    tokenKey: parsed.tokenKey,
    auditLogDir: parsed.auditLogDir,
    auditRetentionDays: parsed.auditRetentionDays,
    providers,
    bucket: first.bucket,
    region: first.region,
    endpoint: first.endpoint,
    forcePathStyle: first.forcePathStyle,
    publicEndpoint: first.publicEndpoint,
  };
}
