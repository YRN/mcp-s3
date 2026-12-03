import { randomBytes } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CreateBucketCommand, type S3Client } from "@aws-sdk/client-s3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { setAuditSink } from "../../src/audit.js";
import { loadConfig } from "../../src/config.js";
import { createServer } from "../../src/server.js";
import { LEAK_CONTENT, SECRET_CONTENT } from "../helpers/fixtures.js";
import { expectToolError, ListObjectsResult, onlyText, parseJson, SearchObjectsResult } from "../helpers/mcp.js";
import {
  ADMIN2_CREDENTIALS,
  ADMIN_CREDENTIALS,
  assertMinio2Ready,
  assertMinioReady,
  destroyBucket,
  MINIO2_ENDPOINT,
  MINIO_ENDPOINT,
  MINIO_REGION,
  minio2Client,
  minioClient,
  putObject,
  uniqueName,
} from "../helpers/minio.js";

/**
 * Two independent MinIO servers (docker-compose: minio on 19000, minio2 on 19001) play two
 * providers with the same folder structure but different content, buckets and credentials.
 */

const text = { contentType: "text/plain" };
let admin1: S3Client;
let admin2: S3Client;
let bucket1 = "";
let bucket2 = "";
let created1 = false;
let created2 = false;
let close: (() => Promise<void>) | undefined;
let lines: string[] = [];

beforeAll(async () => {
  await assertMinioReady();
  await assertMinio2Ready();
  admin1 = minioClient();
  admin2 = minio2Client();
  bucket1 = uniqueName("mcp-s3-prov-one");
  bucket2 = uniqueName("mcp-s3-prov-two");
  await admin1.send(new CreateBucketCommand({ Bucket: bucket1 }));
  created1 = true;
  await admin2.send(new CreateBucketCommand({ Bucket: bucket2 }));
  created2 = true;

  await putObject(admin1, bucket1, "ws/same.txt", { body: "content-from-one\n", ...text });
  await putObject(admin2, bucket2, "ws/same.txt", { body: "content-from-two\n", ...text });
  await putObject(admin1, bucket1, "ws/only-one.txt", { body: "1\n", ...text });
  await putObject(admin2, bucket2, "ws/only-two.txt", { body: "2\n", ...text });
  for (let i = 1; i <= 5; i++) {
    await putObject(admin1, bucket1, `ws/many/f${String(i)}.txt`, { body: "x", ...text });
    await putObject(admin2, bucket2, `ws/many/f${String(i)}.txt`, { body: "x", ...text });
  }
  await putObject(admin1, bucket1, "ws-backup/leak.txt", { body: LEAK_CONTENT, ...text });
  await putObject(admin1, bucket1, "outside/secret.txt", { body: SECRET_CONTENT, ...text });
  await putObject(admin2, bucket2, "outside/secret.txt", { body: SECRET_CONTENT, ...text });
});

afterAll(async () => {
  if (created1) await destroyBucket(admin1, bucket1);
  if (created2) await destroyBucket(admin2, bucket2);
});

afterEach(async () => {
  setAuditSink(undefined);
  await close?.();
  close = undefined;
});

interface Opts {
  /** Bucket of provider "two" (default: its own bucket). */
  bucketTwo?: string;
  /** Credentials of provider "two" (default: minio2 admin). */
  credsTwo?: { accessKeyId: string; secretAccessKey: string };
  /** MCP_S3_MAX_LIST_KEYS (default 2, small so that pagination is easy to trigger). */
  maxListKeys?: string;
}

async function connect(opts: Opts = {}): Promise<(name: string, args?: Record<string, unknown>) => Promise<CallToolResult>> {
  const credsTwo = opts.credsTwo ?? ADMIN2_CREDENTIALS;
  const config = loadConfig({
    S3_PROVIDERS: "one,two",
    S3_ROOT_PREFIX: "ws/",
    S3_ONE_BUCKET: bucket1,
    S3_ONE_REGION: MINIO_REGION,
    S3_ONE_ENDPOINT_URL: MINIO_ENDPOINT,
    S3_ONE_FORCE_PATH_STYLE: "true",
    S3_ONE_ACCESS_KEY_ID: ADMIN_CREDENTIALS.accessKeyId,
    S3_ONE_SECRET_ACCESS_KEY: ADMIN_CREDENTIALS.secretAccessKey,
    S3_TWO_BUCKET: opts.bucketTwo ?? bucket2,
    S3_TWO_REGION: MINIO_REGION,
    S3_TWO_ENDPOINT_URL: MINIO2_ENDPOINT,
    S3_TWO_FORCE_PATH_STYLE: "true",
    S3_TWO_ACCESS_KEY_ID: credsTwo.accessKeyId,
    S3_TWO_SECRET_ACCESS_KEY: credsTwo.secretAccessKey,
    MCP_S3_TOKEN_KEY: randomBytes(32).toString("base64"),
    MCP_S3_MAX_LIST_KEYS: opts.maxListKeys ?? "2",
  });
  lines = [];
  setAuditSink((l) => lines.push(l));
  const server = createServer(config);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "mcp-s3-int-test", version: "0.0.0" });
  await server.connect(st);
  await c.connect(ct);
  close = async () => {
    await c.close();
    await server.close();
  };
  return async (name, args = {}) => CallToolResultSchema.parse(await c.callTool({ name, arguments: args }));
}

function expectNoInfra(value: unknown): void {
  const s = JSON.stringify(value);
  for (const needle of [bucket1, bucket2, MINIO_ENDPOINT, MINIO2_ENDPOINT, ADMIN_CREDENTIALS.secretAccessKey, ADMIN2_CREDENTIALS.secretAccessKey, SECRET_CONTENT, LEAK_CONTENT]) {
    expect(s).not.toContain(needle);
  }
}

describe("two MinIO providers", () => {
  it("list_providers names both and leaks no infrastructure", async () => {
    const call = await connect();
    const res = await call("list_providers");
    expect((JSON.parse(onlyText(res)) as { providers: unknown }).providers).toEqual([{ name: "one" }, { name: "two" }]);
    expectNoInfra(res);
  });

  it("the same relative path returns each provider's own content", async () => {
    const call = await connect();
    expect(onlyText(await call("read_object", { provider: "one", path: "same.txt" }))).toBe("content-from-one\n");
    expect(onlyText(await call("read_object", { provider: "two", path: "same.txt" }))).toBe("content-from-two\n");
  });

  it("each provider lists only its own objects, relative to the root", async () => {
    const call = await connect({ maxListKeys: "50" });
    const one = parseJson(await call("list_objects", { provider: "one", path: "", max_keys: 50 }), ListObjectsResult);
    const two = parseJson(await call("list_objects", { provider: "two", path: "", max_keys: 50 }), ListObjectsResult);
    expect(one.files.map((f) => f.path).sort()).toEqual(["only-one.txt", "same.txt"]);
    expect(two.files.map((f) => f.path).sort()).toEqual(["only-two.txt", "same.txt"]);
    expectNoInfra([one, two]);
  });

  it("a file of provider two is NotFound on provider one", async () => {
    const call = await connect();
    expectToolError(await call("read_object", { provider: "one", path: "only-two.txt" }), "NotFound");
    expectToolError(await call("get_object_info", { provider: "two", path: "only-one.txt" }), "NotFound");
  });

  it("search_objects runs per provider", async () => {
    const call = await connect();
    const one = parseJson(await call("search_objects", { provider: "one", pattern: "only-*" }), SearchObjectsResult);
    const two = parseJson(await call("search_objects", { provider: "two", pattern: "only-*" }), SearchObjectsResult);
    expect(one.matches).toEqual(["only-one.txt"]);
    expect(two.matches).toEqual(["only-two.txt"]);
  });

  it("the path jail holds on both providers (outside/, ws-backup/, ..)", async () => {
    const call = await connect();
    for (const provider of ["one", "two"]) {
      for (const path of ["../outside/secret.txt", "../ws-backup/leak.txt", "/outside/secret.txt"]) {
        const res = await call("read_object", { provider, path });
        expect(res.isError, `${provider} ${path}`).toBe(true);
        expectNoInfra(res);
      }
    }
  });

  it("missing or unknown provider is InvalidRequest without leaking other names", async () => {
    const call = await connect();
    const unknown = await call("read_object", { provider: "three", path: "same.txt" });
    expect(expectToolError(unknown, "InvalidRequest")).not.toMatch(/\bone\b|\btwo\b/);
    const missing = await call("read_object", { path: "same.txt" });
    expect(missing.isError).toBe(true);
    expectNoInfra(missing);
  });

  it("a continuation token from provider one is rejected on provider two", async () => {
    const call = await connect();
    const page = parseJson(await call("list_objects", { provider: "one", path: "many", max_keys: 2 }), ListObjectsResult);
    expect(page.next_token).not.toBeNull();
    const token = page.next_token ?? "";
    expectToolError(await call("list_objects", { provider: "two", path: "many", max_keys: 2, continuation_token: token }), "InvalidRequest");
    const ok = parseJson(await call("list_objects", { provider: "one", path: "many", max_keys: 2, continuation_token: token }), ListObjectsResult);
    expect(ok.files.length).toBeGreaterThan(0);
  });

  it("a token is rejected across providers even when both use the same bucket name", async () => {
    // Same-named bucket on the second MinIO, so only the sealed provider name differs.
    await admin2.send(new CreateBucketCommand({ Bucket: bucket1 }));
    try {
      await putObject(admin2, bucket1, "ws/many/f1.txt", { body: "x", ...text });
      await putObject(admin2, bucket1, "ws/many/f2.txt", { body: "x", ...text });
      await putObject(admin2, bucket1, "ws/many/f3.txt", { body: "x", ...text });
      const call = await connect({ bucketTwo: bucket1 });
      const page = parseJson(await call("list_objects", { provider: "one", path: "many", max_keys: 2 }), ListObjectsResult);
      expectToolError(await call("list_objects", { provider: "two", path: "many", max_keys: 2, continuation_token: page.next_token ?? "" }), "InvalidRequest");
    } finally {
      await destroyBucket(admin2, bucket1);
    }
  });

  it("credentials are per provider: wrong credentials for two fail there and not on one", async () => {
    const call = await connect({ credsTwo: { accessKeyId: ADMIN_CREDENTIALS.accessKeyId, secretAccessKey: ADMIN_CREDENTIALS.secretAccessKey } });
    expect(onlyText(await call("read_object", { provider: "one", path: "same.txt" }))).toBe("content-from-one\n");
    const res = await call("read_object", { provider: "two", path: "same.txt" });
    expect(res.isError).toBe(true);
    expectNoInfra(res);
    expect(onlyText(res)).not.toContain(ADMIN_CREDENTIALS.accessKeyId);
  });

  it("audit records carry the provider and no infrastructure", async () => {
    const call = await connect();
    await call("read_object", { provider: "two", path: "same.txt" });
    await call("read_object", { provider: "one", path: "same.txt" });
    await call("read_object", { provider: "nope", path: "same.txt" });
    const recs = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(recs.map((r) => r.provider)).toEqual(["two", "one", "nope"]);
    expect(recs.map((r) => r.result)).toEqual(["ok", "ok", "error"]);
    expectNoInfra(lines);
  });
});
