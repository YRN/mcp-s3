import type { S3Client } from "@aws-sdk/client-s3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config.js";
import { Storage } from "../../src/storage.js";
import { LEAK_CONTENT, PNG_1X1, SECRET_CONTENT } from "../helpers/fixtures.js";
import {
  connectInMemory,
  expectToolError,
  ListObjectsResult,
  onlyText,
  parseJson,
  SearchObjectsResult,
  texts,
  type InMemoryHarness,
} from "../helpers/mcp.js";
import {
  assertMinioReady,
  createSeededBucket,
  destroyBucket,
  MINIO_ENDPOINT,
  MINIO_REGION,
  minioClient,
  putObject,
  uniqueName,
} from "../helpers/minio.js";

let admin: S3Client;
let bucket = "";
let created = false;
let harness: InMemoryHarness | undefined;

beforeAll(async () => {
  await assertMinioReady();
  admin = minioClient();
  bucket = await createSeededBucket(admin, "mcp-s3-multi");
  created = true;
  const text = { contentType: "text/plain" };
  await putObject(admin, bucket, "agent/a.txt", { body: "agent a\n", ...text });
  await putObject(admin, bucket, "agent/sub/b.txt", { body: "agent b\n", ...text });
  await putObject(admin, bucket, "agent/data.csv", { body: "x,y\n", contentType: "text/csv" });
  await putObject(admin, bucket, "agent/img.png", { body: PNG_1X1, contentType: "application/octet-stream" });
  await putObject(admin, bucket, "agent-backup/leak.txt", { body: LEAK_CONTENT, ...text });
  await putObject(admin, bucket, "ag/short.txt", { body: SECRET_CONTENT, ...text });
  await putObject(admin, bucket, "teams/data/t.csv", { body: "t\n", contentType: "text/csv" });
  await putObject(admin, bucket, "teams/data/deep/u.csv", { body: "u\n", contentType: "text/csv" });
  await putObject(admin, bucket, "teams/other.txt", { body: SECRET_CONTENT, ...text });
});

afterAll(async () => {
  if (created) await destroyBucket(admin, bucket);
});

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function connect(prefixes = "agent/,teams/data/"): Promise<InMemoryHarness> {
  const config = loadConfig({
    S3_BUCKET: bucket,
    S3_ROOT_PREFIXES: prefixes,
    AWS_REGION: MINIO_REGION,
    S3_ENDPOINT_URL: MINIO_ENDPOINT,
    S3_FORCE_PATH_STYLE: "true",
  });
  harness = await connectInMemory(config, new Storage(minioClient(), bucket));
  return harness;
}

function expectNoLeak(value: unknown): void {
  const s = JSON.stringify(value);
  expect(s).not.toContain(bucket);
  expect(s).not.toContain(SECRET_CONTENT);
  expect(s).not.toContain(LEAK_CONTENT);
}

describe("multi-root on MinIO: sibling prefixes agent/ vs agent-backup/", () => {
  it("top-level list is the allowlist", async () => {
    const h = await connect();
    const res = parseJson(await h.call("list_objects", { path: "" }), ListObjectsResult);
    expect(res).toEqual({ path: "", folders: ["agent/", "teams/data/"], files: [], next_token: null });
  });

  it("recursive list of agent/ contains only agent/ keys", async () => {
    const h = await connect();
    const res = parseJson(await h.call("list_objects", { path: "agent", recursive: true }), ListObjectsResult);
    expect(res.files.map((f) => f.path).sort()).toEqual(["agent/a.txt", "agent/data.csv", "agent/img.png", "agent/sub/b.txt"]);
    expectNoLeak(res);
  });

  it("non-recursive list of agent/ returns subfolders without backup", async () => {
    const h = await connect();
    const res = parseJson(await h.call("list_objects", { path: "agent/" }), ListObjectsResult);
    expect(res.folders).toEqual(["agent/sub/"]);
    expect(res.files.map((f) => f.path).sort()).toEqual(["agent/a.txt", "agent/data.csv", "agent/img.png"]);
  });

  it("allowing agent-backup/ explicitly does not expose agent/ (and vice versa)", async () => {
    const h = await connect("agent-backup/");
    const res = parseJson(await h.call("list_objects", { path: "agent-backup", recursive: true }), ListObjectsResult);
    expect(res.files.map((f) => f.path)).toEqual(["agent-backup/leak.txt"]);
    expectToolError(await h.call("read_object", { path: "agent/a.txt" }), "PathOutsideRoot");
  });

  it("paginates within a prefix", async () => {
    const h = await connect();
    const seen: string[] = [];
    let token: string | null = null;
    let pages = 0;
    do {
      const res: ListObjectsResult = parseJson(
        await h.call("list_objects", { path: "agent/", recursive: true, max_keys: 2, ...(token === null ? {} : { continuation_token: token }) }),
        ListObjectsResult,
      );
      seen.push(...res.files.map((f) => f.path));
      token = res.next_token;
      pages++;
    } while (token !== null && pages < 10);
    expect(pages).toBe(2);
    expect(seen.sort()).toEqual(["agent/a.txt", "agent/data.csv", "agent/img.png", "agent/sub/b.txt"]);
  });

  it.each(["agent-backup", "agent-backup/", "ag", "teams", "teams/", "outside"])("list_objects %j is rejected", async (path) => {
    const h = await connect();
    const result = await h.call("list_objects", { path });
    expectToolError(result, "PathOutsideRoot");
    expectNoLeak(result);
  });

  it.each(["agent-backup/leak.txt", "ag/short.txt", "teams/other.txt", "../agent-backup/leak.txt", "agent/../agent-backup/leak.txt"])(
    "read_object %j is rejected and leaks nothing",
    async (path) => {
      const h = await connect();
      const result = await h.call("read_object", { path });
      expectToolError(result, "PathOutsideRoot");
      expectNoLeak(result);
    },
  );

  it("get_object_info and read_object work on allowed keys", async () => {
    const h = await connect();
    const info = JSON.parse(onlyText(await h.call("get_object_info", { path: "teams/data/t.csv" }))) as { path: string; size: number };
    expect(info).toMatchObject({ path: "teams/data/t.csv", size: 2 });
    expect(texts(await h.call("read_object", { path: "agent/sub/b.txt" }))).toEqual(["agent b\n"]);
  });

  it("Range read works on a prefixed key", async () => {
    const h = await connect();
    const result = await h.call("read_object", { path: "agent/a.txt", offset: 2, length: 3 });
    expect(texts(result)[0]).toBe("ent");
  });

  it("read_object detects a PNG stored as octet-stream", async () => {
    const h = await connect();
    const result = await h.call("read_object", { path: "agent/img.png" });
    expect(result.content).toEqual([{ type: "image", data: Buffer.from(PNG_1X1).toString("base64"), mimeType: "image/png" }]);
  });

  it("missing object under an allowed prefix is an error without leaking the bucket", async () => {
    const h = await connect();
    const result = await h.call("read_object", { path: `agent/${uniqueName("missing")}.txt` });
    expect(result.isError).toBe(true);
    expectNoLeak(result);
  });

  it("search with an empty path scans every allowed prefix and nothing else", async () => {
    const h = await connect();
    const res = parseJson(await h.call("search_objects", { pattern: "**" }), SearchObjectsResult);
    expect(res.matches.sort()).toEqual([
      "agent/a.txt",
      "agent/data.csv",
      "agent/img.png",
      "agent/sub/b.txt",
      "teams/data/deep/u.csv",
      "teams/data/t.csv",
    ]);
    expect(res.truncated).toBe(false);
    expectNoLeak(res);
  });

  it("glob on the bucket-relative key", async () => {
    const h = await connect();
    const res = parseJson(await h.call("search_objects", { pattern: "teams/data/**/*.csv" }), SearchObjectsResult);
    expect(res.matches.sort()).toEqual(["teams/data/deep/u.csv", "teams/data/t.csv"]);
    const direct = parseJson(await h.call("search_objects", { pattern: "agent/*.txt" }), SearchObjectsResult);
    expect(direct.matches).toEqual(["agent/a.txt"]);
  });

  it("shared max_results across prefixes", async () => {
    const h = await connect();
    const res = parseJson(await h.call("search_objects", { pattern: "*.csv", max_results: 2 }), SearchObjectsResult);
    expect(res.matches).toHaveLength(2);
    expect(res.truncated).toBe(true);
  });

  it("a prefix with no objects lists empty and does not fail", async () => {
    const h = await connect("agent/,empty-prefix/");
    const res = parseJson(await h.call("list_objects", { path: "empty-prefix/" }), ListObjectsResult);
    expect(res.files).toEqual([]);
    const search = parseJson(await h.call("search_objects", { pattern: "*.txt" }), SearchObjectsResult);
    expect(search.matches.sort()).toEqual(["agent/a.txt", "agent/sub/b.txt"]);
  });
});
