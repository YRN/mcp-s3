import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it } from "vitest";

import { setAuditSink } from "../../src/audit.js";
import { loadConfig, type Config } from "../../src/config.js";
import { Storage } from "../../src/storage.js";
import { MAX_PRESIGNED_URLS } from "../../src/tools/read.js";
import { FakeS3 } from "../helpers/fakeS3.js";
import { connectInMemory, onlyText, type InMemoryHarness } from "../helpers/mcp.js";

const BUCKET = "acme-secret-bucket-7f3a";
const base = { S3_BUCKET: BUCKET, S3_ROOT_PREFIX: "ws/", AWS_REGION: "us-east-1", S3_FORCE_PATH_STYLE: "true" };

function signer(endpoint: string): S3Client {
  return new S3Client({
    region: "us-east-1",
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: "AKIATESTKEY", secretAccessKey: "test-secret-key-123456" },
  });
}

let h: InMemoryHarness | undefined;
let lines: string[] = [];

async function connect(env: Record<string, string>, files = 3): Promise<InMemoryHarness> {
  const fake = new FakeS3(BUCKET);
  for (let i = 0; i < files; i++) fake.put(`ws/d/f${i}.csv`, "x\n", { contentType: "text/csv" });
  const config: Config = loadConfig({ ...base, ...env });
  lines = [];
  setAuditSink((l) => lines.push(l));
  h = await connectInMemory(config, new Storage(fake.client, BUCKET, signer("https://files.example.com")));
  return h;
}

afterEach(async () => {
  setAuditSink(undefined);
  await h?.close();
  h = undefined;
});

describe("view links (include_urls)", () => {
  it("is not offered when MCP_S3_PRESIGN_URLS is off", async () => {
    const c = await connect({});
    const tools = await c.listTools();
    for (const tool of tools.tools) expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain("include_urls");
  });

  it("adds a signed link with the configured lifetime to list_objects files", async () => {
    const c = await connect({ MCP_S3_PRESIGN_URLS: "true" });
    const res = JSON.parse(onlyText(await c.call("list_objects", { path: "d" }))) as {
      files: { path: string; url?: string }[];
      url_expires_in_seconds: number;
    };
    expect(res.url_expires_in_seconds).toBe(900);
    expect(res.files).toHaveLength(3);
    for (const f of res.files) {
      expect(f.url).toMatch(/^https:\/\/files\.example\.com\/acme-secret-bucket-7f3a\/ws\/d\/f\d\.csv\?/);
      expect(f.url).toContain("X-Amz-Expires=900");
      expect(f.url).toContain("X-Amz-Signature=");
    }
  });

  it("gives no links when include_urls is false", async () => {
    const c = await connect({ MCP_S3_PRESIGN_URLS: "true" });
    const res = JSON.parse(onlyText(await c.call("list_objects", { path: "d", include_urls: false }))) as { files: unknown[] };
    expect(res.files).toHaveLength(3);
    expect(JSON.stringify(res)).not.toContain("X-Amz-Signature");
  });

  it("adds links to search_objects and get_object_info", async () => {
    const c = await connect({ MCP_S3_PRESIGN_URLS: "true", MCP_S3_PRESIGN_TTL_SECONDS: "600" });
    const search = JSON.parse(onlyText(await c.call("search_objects", { pattern: "*.csv", include_urls: true }))) as {
      matches: string[];
      files: { path: string; url: string }[];
    };
    expect(search.files.map((f) => f.path)).toEqual(search.matches);
    expect(search.files[0]?.url).toContain("X-Amz-Expires=600");
    const info = JSON.parse(onlyText(await c.call("get_object_info", { path: "d/f0.csv", include_urls: true }))) as { url: string };
    expect(info.url).toContain("/ws/d/f0.csv?");
  });

  it("limits the number of links per response", async () => {
    const c = await connect({ MCP_S3_PRESIGN_URLS: "true" }, MAX_PRESIGNED_URLS + 5);
    const res = JSON.parse(onlyText(await c.call("search_objects", { pattern: "*.csv", include_urls: true }))) as {
      files: unknown[];
      urls_omitted: number;
    };
    expect(res.files).toHaveLength(MAX_PRESIGNED_URLS);
    expect(res.urls_omitted).toBe(5);
  });

  it("never writes a link, signature, or bucket name to the audit line", async () => {
    const c = await connect({ MCP_S3_PRESIGN_URLS: "true" });
    await c.call("search_objects", { pattern: "*.csv", include_urls: true });
    await c.call("get_object_info", { path: "d/f0.csv", include_urls: true });
    expect(lines.length).toBe(2);
    for (const line of lines) {
      expect(line).not.toContain("X-Amz");
      expect(line).not.toContain("https://");
      expect(line).not.toContain(BUCKET);
    }
  });
});
