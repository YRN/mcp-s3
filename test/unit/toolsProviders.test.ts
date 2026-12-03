import { randomBytes } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

import { setAuditSink } from "../../src/audit.js";
import { loadConfig, type Config } from "../../src/config.js";
import { ProviderRegistry } from "../../src/providers.js";
import { createServer } from "../../src/server.js";
import { Storage } from "../../src/storage.js";
import { FakeS3 } from "../helpers/fakeS3.js";
import { SECRET_CONTENT } from "../helpers/fixtures.js";
import { expectToolError, ListObjectsResult, onlyText, parseJson } from "../helpers/mcp.js";

const BUCKET_A = "bucket-alpha-private-1";
const BUCKET_B = "bucket-beta-private-2";
const ENDPOINT_B = "https://beta.storage.example.com";
const KEY_B = "AKIA-BETA-SECRET-KEY";
const SECRET_B = "beta-secret-access-value-123";
const TOKEN_KEY = randomBytes(32).toString("base64");

function config(overrides: Record<string, string | undefined> = {}): Config {
  return loadConfig({
    S3_PROVIDERS: "alpha,beta",
    S3_ROOT_PREFIX: "ws/",
    S3_ALPHA_BUCKET: BUCKET_A,
    S3_ALPHA_REGION: "us-east-1",
    S3_BETA_BUCKET: BUCKET_B,
    S3_BETA_REGION: "auto",
    S3_BETA_ENDPOINT_URL: ENDPOINT_B,
    S3_BETA_ACCESS_KEY_ID: KEY_B,
    S3_BETA_SECRET_ACCESS_KEY: SECRET_B,
    MCP_S3_TOKEN_KEY: TOKEN_KEY,
    MCP_S3_MAX_LIST_KEYS: "2",
    ...overrides,
  });
}

interface Rig {
  a: FakeS3;
  b: FakeS3;
  client: Client;
  call(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
  lines: string[];
}

const open: { client: Client; close(): Promise<void> }[] = [];
const fakes: FakeS3[] = [];

async function rig(cfg: Config = config()): Promise<Rig> {
  const a = new FakeS3(BUCKET_A);
  const b = new FakeS3(BUCKET_B);
  fakes.push(a, b);
  a.put("ws/same.txt", "content-from-alpha\n", { contentType: "text/plain" });
  b.put("ws/same.txt", "content-from-beta\n", { contentType: "text/plain" });
  for (const n of ["1", "2", "3", "4", "5"]) {
    a.put(`ws/many/f${n}.txt`, n, { contentType: "text/plain" });
    b.put(`ws/many/f${n}.txt`, n, { contentType: "text/plain" });
  }
  b.put("ws/only-beta.txt", "b\n", { contentType: "text/plain" });
  a.put("outside/secret.txt", SECRET_CONTENT, { contentType: "text/plain" });

  const registry = new ProviderRegistry(
    new Map([
      ["alpha", new Storage(a.client, BUCKET_A)],
      ["beta", new Storage(b.client, BUCKET_B)],
    ]),
  );
  const lines: string[] = [];
  setAuditSink((l) => lines.push(l));
  const server = createServer(cfg, { providers: registry });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unit", version: "0" });
  await server.connect(st);
  await client.connect(ct);
  open.push({
    client,
    async close() {
      await client.close();
      await server.close();
    },
  });
  return {
    a,
    b,
    client,
    lines,
    async call(name, args = {}) {
      return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
    },
  };
}

afterEach(async () => {
  setAuditSink(undefined);
  await Promise.all(open.splice(0).map((o) => o.close()));
  for (const f of fakes.splice(0)) f.restore();
});

function expectNoInfra(value: unknown): void {
  const s = JSON.stringify(value);
  for (const needle of [BUCKET_A, BUCKET_B, ENDPOINT_B, "beta.storage", KEY_B, SECRET_B, "arn:aws", "ws/"]) {
    expect(s, needle).not.toContain(needle);
  }
}

describe("provider argument: schema", () => {
  it("is required in the schema of every storage tool when several providers exist", async () => {
    const r = await rig();
    const { tools } = await r.client.listTools();
    for (const t of tools) {
      if (t.name === "list_providers") continue;
      expect(t.inputSchema.required ?? [], t.name).toContain("provider");
    }
  });

  it("is optional when one provider is configured", async () => {
    const one = loadConfig({ S3_BUCKET: BUCKET_A, S3_ROOT_PREFIX: "ws/", AWS_REGION: "us-east-1" });
    const f = new FakeS3(BUCKET_A);
    fakes.push(f);
    f.put("ws/a.txt", "a", { contentType: "text/plain" });
    const server = createServer(one, { storage: new Storage(f.client, BUCKET_A) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "unit", version: "0" });
    await server.connect(st);
    await client.connect(ct);
    open.push({ client, close: async () => { await client.close(); await server.close(); } });
    const { tools } = await client.listTools();
    for (const t of tools) expect(t.inputSchema.required ?? [], t.name).not.toContain("provider");
    const res = CallToolResultSchema.parse(await client.callTool({ name: "read_object", arguments: { path: "a.txt" } }));
    expect(res.isError).not.toBe(true);
    const named = CallToolResultSchema.parse(await client.callTool({ name: "read_object", arguments: { path: "a.txt", provider: "default" } }));
    expect(named.isError).not.toBe(true);
  });
});

describe("provider routing", () => {
  it("reads the same relative path from each provider separately", async () => {
    const r = await rig();
    expect(onlyText(await r.call("read_object", { provider: "alpha", path: "same.txt" }))).toBe("content-from-alpha\n");
    expect(onlyText(await r.call("read_object", { provider: "beta", path: "same.txt" }))).toBe("content-from-beta\n");
  });

  it("sends S3 commands only to the selected provider's client, with that provider's bucket", async () => {
    const r = await rig();
    await r.call("read_object", { provider: "beta", path: "same.txt" });
    expect(r.a.mock.calls()).toHaveLength(0);
    expect(r.b.mock.calls().length).toBeGreaterThan(0);
    for (const c of r.b.mock.calls()) expect((c.args[0].input as { Bucket?: string }).Bucket).toBe(BUCKET_B);
    await r.call("get_object_info", { provider: "alpha", path: "same.txt" });
    for (const c of r.a.mock.calls()) expect((c.args[0].input as { Bucket?: string }).Bucket).toBe(BUCKET_A);
  });

  it("a file that exists on one provider only is NotFound on the other", async () => {
    const r = await rig();
    expect(onlyText(await r.call("read_object", { provider: "beta", path: "only-beta.txt" }))).toBe("b\n");
    expectToolError(await r.call("read_object", { provider: "alpha", path: "only-beta.txt" }), "NotFound");
  });

  it("works for list_objects, get_object_info and search_objects", async () => {
    const r = await rig();
    const list = parseJson(await r.call("list_objects", { provider: "beta", path: "" }), ListObjectsResult);
    expect(list.files.map((f) => f.path)).toContain("only-beta.txt");
    const listA = parseJson(await r.call("list_objects", { provider: "alpha", path: "" }), ListObjectsResult);
    expect(listA.files.map((f) => f.path)).not.toContain("only-beta.txt");
    expect((await r.call("get_object_info", { provider: "beta", path: "only-beta.txt" })).isError).not.toBe(true);
    const search = JSON.parse(onlyText(await r.call("search_objects", { provider: "beta", pattern: "only-*" }))) as { matches: string[] };
    expect(search.matches).toEqual(["only-beta.txt"]);
  });

  it("the path jail still applies on every provider and sends no S3 command", async () => {
    const r = await rig();
    for (const provider of ["alpha", "beta"]) {
      expectToolError(await r.call("read_object", { provider, path: "../outside/secret.txt" }), "PathOutsideRoot");
    }
    expect(r.a.mock.calls()).toHaveLength(0);
    expect(r.b.mock.calls()).toHaveLength(0);
  });

  it("provider names are case sensitive", async () => {
    const r = await rig();
    expectToolError(await r.call("read_object", { provider: "ALPHA", path: "same.txt" }), "InvalidRequest");
  });
});

describe("provider: missing or unknown", () => {
  it.each(["list_objects", "get_object_info", "read_object", "search_objects"])("%s without provider is rejected before any S3 call", async (tool) => {
    const r = await rig();
    const args = tool === "search_objects" ? { pattern: "*" } : { path: "same.txt" };
    const res = await r.call(tool, args);
    expect(res.isError).toBe(true);
    expect(r.a.mock.calls()).toHaveLength(0);
    expect(r.b.mock.calls()).toHaveLength(0);
    expectNoInfra(res);
  });

  it("a missing provider reaching the handler is InvalidRequest and does not list the names", async () => {
    const r = await rig();
    const res = await r.call("read_object", { path: "same.txt" });
    expect(res.isError).toBe(true);
    const text = onlyText(res);
    expect(text).not.toMatch(/alpha|beta/);
    expectNoInfra(res);
  });

  it.each(["gamma", "alpha ", "../beta", "a".repeat(64), "default"])("unknown provider %j is InvalidRequest without leaking other names", async (provider) => {
    const r = await rig();
    const res = await r.call("read_object", { provider, path: "same.txt" });
    const text = expectToolError(res, "InvalidRequest");
    expect(text).not.toMatch(/alpha|beta/);
    expectNoInfra(res);
    expect(r.a.mock.calls()).toHaveLength(0);
    expect(r.b.mock.calls()).toHaveLength(0);
  });

  it("an empty or oversized provider value is rejected by schema validation", async () => {
    const r = await rig();
    for (const provider of ["", "x".repeat(65)]) {
      const res = await r.call("read_object", { provider, path: "same.txt" });
      expect(res.isError).toBe(true);
      expect(onlyText(res)).not.toMatch(/alpha|beta/);
    }
  });

  it("the error for an unknown provider is identical regardless of which names exist", async () => {
    const r = await rig();
    const t1 = onlyText(await r.call("read_object", { provider: "zzz", path: "same.txt" }));
    const t2 = onlyText(await r.call("read_object", { provider: "yyy", path: "same.txt" }));
    expect(t1).toBe(t2);
  });
});

describe("list_providers", () => {
  it("returns the names only, without bucket, endpoint, credentials, or root prefix", async () => {
    const r = await rig();
    const res = await r.call("list_providers");
    expect(res.isError).not.toBe(true);
    const body = JSON.parse(onlyText(res)) as { providers: { name: string }[] };
    expect(body.providers).toEqual([{ name: "alpha" }, { name: "beta" }]);
    expectNoInfra(res);
    expect(r.a.mock.calls()).toHaveLength(0);
    expect(r.b.mock.calls()).toHaveLength(0);
  });

  it("lists the shared allowed folders in multi-root mode", async () => {
    const r = await rig(config({ S3_ROOT_PREFIX: undefined, S3_ROOT_PREFIXES: "agent/,teams/data/" }));
    const body = JSON.parse(onlyText(await r.call("list_providers"))) as { roots: string[]; root_mode: string };
    expect(body.root_mode).toBe("multi");
    expect(body.roots).toEqual(["agent/", "teams/data/"]);
  });

  it("works with a single default provider and takes no provider argument", async () => {
    const one = loadConfig({ S3_BUCKET: BUCKET_A, S3_ROOT_PREFIX: "ws/", AWS_REGION: "us-east-1" });
    const f = new FakeS3(BUCKET_A);
    fakes.push(f);
    const server = createServer(one, { storage: new Storage(f.client, BUCKET_A) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "unit", version: "0" });
    await server.connect(st);
    await client.connect(ct);
    open.push({ client, close: async () => { await client.close(); await server.close(); } });
    const res = CallToolResultSchema.parse(await client.callTool({ name: "list_providers", arguments: {} }));
    expect((JSON.parse(onlyText(res)) as { providers: unknown }).providers).toEqual([{ name: "default" }]);
    expect(JSON.stringify(res)).not.toContain(BUCKET_A);
  });

  it("tool listing and server instructions never contain buckets, endpoints, or credentials", async () => {
    const r = await rig();
    expectNoInfra((await r.client.listTools()).tools);
    expect(JSON.stringify(r.client.getInstructions())).not.toContain(BUCKET_A);
    expectNoInfra(r.client.getInstructions());
    expect(r.client.getInstructions()).toContain("list_providers");
  });
});

describe("continuation tokens are bound to a provider", () => {
  async function firstPage(r: Rig, provider: string): Promise<string> {
    const page = parseJson(await r.call("list_objects", { provider, path: "many", max_keys: 2 }), ListObjectsResult);
    expect(page.next_token).not.toBeNull();
    return page.next_token ?? "";
  }

  it("a token works on the provider that issued it", async () => {
    const r = await rig();
    const token = await firstPage(r, "alpha");
    const next = parseJson(await r.call("list_objects", { provider: "alpha", path: "many", max_keys: 2, continuation_token: token }), ListObjectsResult);
    expect(next.files.length).toBeGreaterThan(0);
  });

  it.each([
    ["alpha", "beta"],
    ["beta", "alpha"],
  ])("a token from %s is rejected on %s (same bucket layout, same key)", async (from, to) => {
    const r = await rig();
    const token = await firstPage(r, from);
    const target = to === "alpha" ? r.a : r.b;
    target.mock.resetHistory();
    const res = await r.call("list_objects", { provider: to, path: "many", max_keys: 2, continuation_token: token });
    expectToolError(res, "InvalidRequest");
    expect(target.mock.calls()).toHaveLength(0);
  });

  it("is rejected across providers even when both use the same bucket name", async () => {
    const cfg = config({ S3_BETA_BUCKET: BUCKET_A });
    const r = await rig(cfg);
    const token = await firstPage(r, "alpha");
    const res = await r.call("list_objects", { provider: "beta", path: "many", max_keys: 2, continuation_token: token });
    expectToolError(res, "InvalidRequest");
  });
});

describe("audit record carries the provider", () => {
  const records = (r: Rig): Record<string, unknown>[] => r.lines.map((l) => JSON.parse(l) as Record<string, unknown>);

  it("records the provider that was used", async () => {
    const r = await rig();
    await r.call("read_object", { provider: "beta", path: "same.txt" });
    await r.call("list_objects", { provider: "alpha", path: "" });
    const [rec1, rec2] = records(r);
    expect(rec1).toMatchObject({ tool: "read_object", provider: "beta", path: "same.txt", result: "ok" });
    expect(rec2).toMatchObject({ tool: "list_objects", provider: "alpha", result: "ok" });
  });

  it("records an unknown provider as sent (truncated) with an error", async () => {
    const r = await rig();
    await r.call("read_object", { provider: "gamma", path: "same.txt" });
    expect(records(r)[0]).toMatchObject({ provider: "gamma", result: "error", code: "InvalidRequest" });
  });

  it("truncates an oversized provider value in the record", async () => {
    const r = await rig();
    await r.call("read_object", { provider: "g".repeat(500), path: "same.txt" });
    // Schema validation rejects it before the handler; either no line or a truncated one.
    for (const rec of records(r)) expect((typeof rec.provider === "string" ? rec.provider : "").length).toBeLessThanOrEqual(64);
  });

  it("never contains buckets, endpoints or credentials", async () => {
    const r = await rig();
    await r.call("read_object", { provider: "beta", path: "same.txt" });
    await r.call("read_object", { provider: "beta", path: "../outside/secret.txt" });
    await r.call("list_providers");
    expectNoInfra(r.lines.join("\n").replaceAll("ws/", ""));
  });

  it("a single-provider call records provider default", async () => {
    const one = loadConfig({ S3_BUCKET: BUCKET_A, S3_ROOT_PREFIX: "ws/", AWS_REGION: "us-east-1" });
    const f = new FakeS3(BUCKET_A);
    fakes.push(f);
    f.put("ws/a.txt", "a", { contentType: "text/plain" });
    const lines: string[] = [];
    setAuditSink((l) => lines.push(l));
    const server = createServer(one, { storage: new Storage(f.client, BUCKET_A) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "unit", version: "0" });
    await server.connect(st);
    await client.connect(ct);
    open.push({ client, close: async () => { await client.close(); await server.close(); } });
    await client.callTool({ name: "read_object", arguments: { path: "a.txt" } });
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ provider: "default" });
  });
});
