import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { ConfigError, loadConfig, providerEnvPrefix } from "../../src/config.js";

const ROOT = "claude-workspace/";
const KEY_A = "AKIA-SECRET-KEY-AAAA";
const SEC_A = "sekret-value-aaaa-1234567890";
const KEY_B = "AKIA-SECRET-KEY-BBBB";
const SEC_B = "sekret-value-bbbb-0987654321";

type Env = Record<string, string | undefined>;

/** Two valid providers: "aws" (default credential chain) and "linode" (explicit credentials, custom endpoint). */
function multi(overrides: Env = {}): Env {
  return {
    S3_PROVIDERS: "aws,linode",
    S3_ROOT_PREFIX: ROOT,
    S3_AWS_BUCKET: "bucket-aws-private",
    S3_AWS_REGION: "eu-west-1",
    S3_LINODE_BUCKET: "bucket-linode-private",
    S3_LINODE_REGION: "auto",
    S3_LINODE_ENDPOINT_URL: "https://acct.linode.example.com",
    S3_LINODE_ACCESS_KEY_ID: KEY_B,
    S3_LINODE_SECRET_ACCESS_KEY: SEC_B,
    ...overrides,
  };
}

function configError(env: Env): ConfigError {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw new Error(`expected ConfigError, got ${String(err)}`, { cause: err });
  }
  throw new Error("expected loadConfig to throw ConfigError");
}

function expectIssue(err: ConfigError, text: string): void {
  expect(err.issues.some((i) => i.includes(text)), `${text} not in ${JSON.stringify(err.issues)}`).toBe(true);
}

/** Issue text must never echo any secret or configured value. */
function expectNoValues(err: ConfigError): void {
  const all = `${err.message}\n${err.issues.join("\n")}\n${JSON.stringify(err)}`;
  for (const v of [KEY_A, SEC_A, KEY_B, SEC_B, "bucket-aws-private", "bucket-linode-private", "acct.linode.example.com"]) {
    expect(all).not.toContain(v);
  }
}

describe("single provider (S3_PROVIDERS unset)", () => {
  it("yields exactly one provider named default from the legacy variables", () => {
    const c = loadConfig({
      S3_BUCKET: "b1",
      S3_ROOT_PREFIX: ROOT,
      AWS_REGION: "us-east-1",
      S3_ENDPOINT_URL: "http://127.0.0.1:9000",
      S3_FORCE_PATH_STYLE: "true",
    });
    expect(c.providers).toHaveLength(1);
    expect(c.providers[0]).toMatchObject({
      name: "default",
      bucket: "b1",
      region: "us-east-1",
      endpoint: "http://127.0.0.1:9000",
      forcePathStyle: true,
    });
    expect(c.providers[0]?.accessKeyId).toBeUndefined();
    expect(c.bucket).toBe("b1");
  });
});

describe("S3_PROVIDERS: names", () => {
  it("loads two providers in order with their own settings", () => {
    const c = loadConfig(multi());
    expect(c.providers.map((p) => p.name)).toEqual(["aws", "linode"]);
    expect(c.providers[0]).toMatchObject({ bucket: "bucket-aws-private", region: "eu-west-1", endpoint: undefined });
    expect(c.providers[1]).toMatchObject({ bucket: "bucket-linode-private", region: "auto", endpoint: "https://acct.linode.example.com" });
    expect(c.rootPrefix).toBe(ROOT);
    expect(c.bucket).toBe("bucket-aws-private");
  });

  it("allows a single named provider", () => {
    const c = loadConfig(multi({ S3_PROVIDERS: "aws" }));
    expect(c.providers.map((p) => p.name)).toEqual(["aws"]);
  });

  it("trims whitespace around names", () => {
    expect(loadConfig(multi({ S3_PROVIDERS: " aws , linode " })).providers.map((p) => p.name)).toEqual(["aws", "linode"]);
  });

  it("accepts exactly 10 providers and rejects 11", () => {
    const names = Array.from({ length: 11 }, (_, i) => `p${String(i)}`);
    const envFor = (list: string[]): Env => {
      const e: Env = { S3_PROVIDERS: list.join(","), S3_ROOT_PREFIX: ROOT };
      for (const n of list) {
        e[`S3_${n.toUpperCase()}_BUCKET`] = `b-${n}`;
        e[`S3_${n.toUpperCase()}_REGION`] = "us-east-1";
      }
      return e;
    };
    expect(loadConfig(envFor(names.slice(0, 10))).providers).toHaveLength(10);
    expectIssue(configError(envFor(names)), "at most 10");
  });

  it.each([
    ["uppercase", "AWS"],
    ["underscore", "my_aws"],
    ["space inside", "my aws"],
    ["dot", "a.b"],
    ["slash", "a/b"],
    ["unicode", "kéy"],
    ["empty entry", "aws,,linode"],
    ["trailing comma", "aws,"],
    ["33 chars", "a".repeat(33)],
  ])("rejects an invalid name (%s)", (_n, list) => {
    const err = configError(multi({ S3_PROVIDERS: list }));
    expectIssue(err, "S3_PROVIDERS entry");
  });

  it("accepts a 32 char name and digits/hyphens", () => {
    const long = "a".repeat(32);
    const c = loadConfig({ S3_PROVIDERS: `${long},linode-sg-1`, S3_ROOT_PREFIX: ROOT, [`S3_${long.toUpperCase()}_BUCKET`]: "b", [`S3_${long.toUpperCase()}_REGION`]: "x", S3_LINODE_SG_1_BUCKET: "b2", S3_LINODE_SG_1_REGION: "y" });
    expect(c.providers.map((p) => p.name)).toEqual([long, "linode-sg-1"]);
  });

  it("rejects duplicate names", () => {
    expectIssue(configError(multi({ S3_PROVIDERS: "aws,aws" })), "duplicate");
  });

  it("rejects the reserved name public", () => {
    expectIssue(configError(multi({ S3_PROVIDERS: "aws,public", S3_PUBLIC_BUCKET: "b", S3_PUBLIC_REGION: "r" })), "reserved");
  });

  it("maps hyphens to underscores in the variable prefix", () => {
    expect(providerEnvPrefix("linode-sg")).toBe("S3_LINODE_SG_");
    const c = loadConfig({ S3_PROVIDERS: "linode-sg", S3_ROOT_PREFIX: ROOT, S3_LINODE_SG_BUCKET: "b", S3_LINODE_SG_REGION: "r" });
    expect(c.providers[0]?.name).toBe("linode-sg");
  });

  it("an empty S3_PROVIDERS counts as unset (single provider mode)", () => {
    const c = loadConfig({ S3_PROVIDERS: "", S3_BUCKET: "b", S3_ROOT_PREFIX: ROOT, AWS_REGION: "r" });
    expect(c.providers.map((p) => p.name)).toEqual(["default"]);
  });
});

describe("S3_PROVIDERS: conflicts with legacy variables", () => {
  it.each([
    ["S3_BUCKET", "b"],
    ["S3_ENDPOINT_URL", "http://127.0.0.1:9000"],
    ["S3_FORCE_PATH_STYLE", "true"],
    ["S3_PUBLIC_ENDPOINT_URL", "https://files.example.com"],
  ])("rejects %s together with S3_PROVIDERS", (name, value) => {
    const err = configError(multi({ [name]: value }));
    expectIssue(err, name);
    expectNoValues(err);
  });

  it("does not require AWS_REGION or S3_BUCKET when S3_PROVIDERS is set, even when empty", () => {
    expect(() => loadConfig(multi({ AWS_REGION: "", S3_BUCKET: undefined }))).not.toThrow();
  });
});

describe("S3_PROVIDERS: root prefix is shared", () => {
  it.each(["ROOT_PREFIX", "ROOT_PREFIXES"])("rejects S3_<NAME>_%s", (suffix) => {
    const err = configError(multi({ [`S3_AWS_${suffix}`]: "other/" }));
    expectIssue(err, `S3_AWS_${suffix}`);
  });

  it("still needs exactly one of S3_ROOT_PREFIX / S3_ROOT_PREFIXES", () => {
    expectIssue(configError(multi({ S3_ROOT_PREFIX: undefined })), "S3_ROOT_PREFIX");
    expectIssue(configError(multi({ S3_ROOT_PREFIXES: "a/" })), "must not both be set");
  });

  it("supports S3_ROOT_PREFIXES for all providers", () => {
    const c = loadConfig(multi({ S3_ROOT_PREFIX: undefined, S3_ROOT_PREFIXES: "a/,b/" }));
    expect(c.rootPrefixes).toEqual(["a/", "b/"]);
    expect(c.providers).toHaveLength(2);
  });

  it("an invalid shared root prefix is rejected", () => {
    expectIssue(configError(multi({ S3_ROOT_PREFIX: "no-slash" })), "S3_ROOT_PREFIX");
  });
});

describe("per-provider variables", () => {
  it.each(["BUCKET", "REGION"])("requires S3_<NAME>_%s", (suffix) => {
    const err = configError(multi({ [`S3_AWS_${suffix}`]: undefined }));
    expectIssue(err, `S3_AWS_${suffix} is required`);
    const err2 = configError(multi({ [`S3_LINODE_${suffix}`]: "" }));
    expectIssue(err2, `S3_LINODE_${suffix} is required`);
  });

  it("reports problems of every provider at once", () => {
    const err = configError(multi({ S3_AWS_BUCKET: undefined, S3_LINODE_REGION: undefined }));
    expectIssue(err, "S3_AWS_BUCKET");
    expectIssue(err, "S3_LINODE_REGION");
  });

  it("validates endpoint URLs and the boolean without echoing them", () => {
    const e1 = configError(multi({ S3_LINODE_ENDPOINT_URL: "ftp://acct.linode.example.com" }));
    expectIssue(e1, "S3_LINODE_ENDPOINT_URL");
    expectNoValues(e1);
    expectIssue(configError(multi({ S3_AWS_PUBLIC_ENDPOINT_URL: "not a url" })), "S3_AWS_PUBLIC_ENDPOINT_URL");
    expectIssue(configError(multi({ S3_AWS_FORCE_PATH_STYLE: "maybe" })), "S3_AWS_FORCE_PATH_STYLE");
  });

  it("reads force-path-style, public endpoint and profile per provider", () => {
    const c = loadConfig(
      multi({
        S3_AWS_FORCE_PATH_STYLE: "true",
        S3_AWS_PUBLIC_ENDPOINT_URL: "https://files.example.com",
        S3_AWS_PROFILE: "work",
      }),
    );
    expect(c.providers[0]).toMatchObject({ forcePathStyle: true, publicEndpoint: "https://files.example.com", profile: "work" });
    expect(c.providers[1]?.forcePathStyle).toBe(false);
  });

  it("another provider's variables do not leak into a provider (no cross-reading)", () => {
    const c = loadConfig(multi());
    expect(c.providers[0]?.accessKeyId).toBeUndefined();
    expect(c.providers[0]?.endpoint).toBeUndefined();
  });
});

describe("per-provider credentials", () => {
  it("requires key and secret together", () => {
    const e1 = configError(multi({ S3_AWS_ACCESS_KEY_ID: KEY_A }));
    expectIssue(e1, "must be set together");
    expectNoValues(e1);
    const e2 = configError(multi({ S3_LINODE_ACCESS_KEY_ID: undefined }));
    expectIssue(e2, "must be set together");
    expectNoValues(e2);
  });

  it("rejects explicit credentials together with a profile", () => {
    const err = configError(multi({ S3_LINODE_PROFILE: "work" }));
    expectIssue(err, "S3_LINODE_PROFILE");
    expectNoValues(err);
  });

  it("a custom endpoint requires credentials or a profile", () => {
    const err = configError(multi({ S3_LINODE_ACCESS_KEY_ID: undefined, S3_LINODE_SECRET_ACCESS_KEY: undefined }));
    expectIssue(err, "are required when S3_LINODE_ENDPOINT_URL is set");
    expectNoValues(err);
  });

  it("a custom endpoint with a profile is accepted", () => {
    const c = loadConfig(multi({ S3_LINODE_ACCESS_KEY_ID: undefined, S3_LINODE_SECRET_ACCESS_KEY: undefined, S3_LINODE_PROFILE: "linode" }));
    expect(c.providers[1]?.profile).toBe("linode");
  });

  it("global AWS credentials do not satisfy the endpoint requirement", () => {
    const err = configError(
      multi({ S3_LINODE_ACCESS_KEY_ID: undefined, S3_LINODE_SECRET_ACCESS_KEY: undefined, AWS_ACCESS_KEY_ID: KEY_A, AWS_SECRET_ACCESS_KEY: SEC_A }),
    );
    expectIssue(err, "S3_LINODE_ENDPOINT_URL");
    expectNoValues(err);
  });

  it("credentials are Secret objects that never serialize", () => {
    const c = loadConfig(multi());
    const linode = c.providers[1];
    expect(linode?.accessKeyId?.reveal()).toBe(KEY_B);
    expect(linode?.secretAccessKey?.reveal()).toBe(SEC_B);
    for (const dump of [JSON.stringify(c), inspect(c, { depth: 10 }), String(linode?.secretAccessKey), String(linode?.accessKeyId)]) {
      expect(dump).not.toContain(KEY_B);
      expect(dump).not.toContain(SEC_B);
    }
  });

  it("an empty credential value is not silently accepted as a credential", () => {
    const err = configError(multi({ S3_LINODE_ACCESS_KEY_ID: "", S3_LINODE_SECRET_ACCESS_KEY: "" }));
    expectIssue(err, "S3_LINODE_ENDPOINT_URL");
  });
});

describe("secrets in error output", () => {
  it("no combination of errors echoes credentials, buckets, or endpoints", () => {
    const err = configError(
      multi({
        S3_PROVIDERS: "aws,linode,aws",
        S3_BUCKET: "bucket-aws-private",
        S3_LINODE_PROFILE: "x",
        S3_AWS_ACCESS_KEY_ID: KEY_A,
        S3_AWS_SECRET_ACCESS_KEY: undefined,
        S3_LINODE_ROOT_PREFIX: "bucket-linode-private/",
      }),
    );
    expectNoValues(err);
  });

  it("a failing provider block (valid names) never echoes credentials", () => {
    const err = configError(multi({ S3_AWS_ACCESS_KEY_ID: KEY_A, S3_AWS_PROFILE: "p", S3_AWS_SECRET_ACCESS_KEY: SEC_A, S3_LINODE_BUCKET: undefined }));
    expectNoValues(err);
  });
});
