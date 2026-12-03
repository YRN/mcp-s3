import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig, type Config } from "../../src/config.js";
import { ToolError } from "../../src/errors.js";
import { buildServer, instructionsFor } from "../../src/server.js";
import { Storage } from "../../src/storage.js";
import { createReadHandlers, SEARCH_SCAN_LIMIT } from "../../src/tools/read.js";
import { FakeS3 } from "../helpers/fakeS3.js";
import { LEAK_CONTENT, PNG_1X1, SECRET_CONTENT } from "../helpers/fixtures.js";
import {
  connectInMemory,
  expectOk,
  expectToolError,
  ListObjectsResult,
  onlyText,
  parseJson,
  SearchObjectsResult,
  texts,
  type InMemoryHarness,
} from "../helpers/mcp.js";

const BUCKET = "acme-secret-bucket-7f3a";

function makeConfig(prefixes: string, overrides: Record<string, string> = {}): Config {
  return loadConfig({ S3_BUCKET: BUCKET, S3_ROOT_PREFIXES: prefixes, AWS_REGION: "us-east-1", ...overrides });
}

function seed(f: FakeS3): void {
  f.put("agent/a.txt", "hello from agent\n", { contentType: "text/plain" });
  f.put("agent/sub/b.txt", "bee\n", { contentType: "text/plain" });
  f.put("agent/data.csv", "x,y\n", { contentType: "text/csv" });
  f.put("agent/img.png", PNG_1X1, { contentType: "image/png" });
  f.put("agent-backup/leak.txt", LEAK_CONTENT, { contentType: "text/plain" });
  f.put("teams/data/t.csv", "t\n", { contentType: "text/csv" });
  f.put("teams/data/deep/u.csv", "u\n", { contentType: "text/csv" });
  f.put("teams/other.txt", SECRET_CONTENT, { contentType: "text/plain" });
  f.put("outside/secret.txt", SECRET_CONTENT, { contentType: "text/plain" });
}

let fake: FakeS3 | undefined;
const harnesses: InMemoryHarness[] = [];

async function setup(prefixes = "agent/,teams/data/", overrides: Record<string, string> = {}, withSeed = true) {
  fake = new FakeS3(BUCKET);
  if (withSeed) seed(fake);
  const config = makeConfig(prefixes, overrides);
  const h = await connectInMemory(config, new Storage(fake.client, config.bucket));
  harnesses.push(h);
  return { fake, h, config };
}

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
  fake?.restore();
  fake = undefined;
});

function inputsOf(f: FakeS3, command: typeof ListObjectsV2Command | typeof HeadObjectCommand | typeof GetObjectCommand) {
  return f.mock.calls().flatMap((call) => {
    const sent = call.args[0];
    if (!(sent instanceof command)) return [];
    const input: Record<string, unknown> = { ...sent.input };
    return [input];
  });
}
const listInputs = (f: FakeS3) => inputsOf(f, ListObjectsV2Command);

function expectNoLeak(value: unknown): void {
  const s = JSON.stringify(value);
  expect(s).not.toContain(BUCKET);
  expect(s).not.toContain(SECRET_CONTENT);
  expect(s).not.toContain(LEAK_CONTENT);
  expect(s).not.toContain("arn:aws");
}

describe("multi-root: list_objects", () => {
  it("empty path returns the allowlist as folders with no S3 call", async () => {
    const { fake: f, h } = await setup();
    const res = parseJson(await h.call("list_objects", { path: "" }), ListObjectsResult);
    expect(res).toEqual({ path: "", folders: ["agent/", "teams/data/"], files: [], next_token: null });
    expect(f.mock.calls()).toHaveLength(0);
  });

  it("omitting path behaves like the empty path", async () => {
    const { fake: f, h } = await setup();
    const res = parseJson(await h.call("list_objects", {}), ListObjectsResult);
    expect(res.folders).toEqual(["agent/", "teams/data/"]);
    expect(f.mock.calls()).toHaveLength(0);
  });

  it("empty path ignores recursive and max_keys and still makes no S3 call", async () => {
    const { fake: f, h } = await setup();
    const res = parseJson(await h.call("list_objects", { path: "", recursive: true, max_keys: 1 }), ListObjectsResult);
    expect(res.folders).toEqual(["agent/", "teams/data/"]);
    expect(res.files).toEqual([]);
    expect(f.mock.calls()).toHaveLength(0);
  });

  it("allowlist is collapsed and sorted", async () => {
    const { h } = await setup("teams/data/,agent/sub/,agent/");
    const res = parseJson(await h.call("list_objects", { path: "" }), ListObjectsResult);
    expect(res.folders).toEqual(["agent/", "teams/data/"]);
  });

  it("a continuation_token at the top level is rejected without an S3 call", async () => {
    const { fake: f, h } = await setup();
    const result = await h.call("list_objects", { path: "", continuation_token: "anything" });
    expectToolError(result, "InvalidRequest");
    expect(f.mock.calls()).toHaveLength(0);
  });

  it("lists under a prefix with bucket-relative paths and a delimiter", async () => {
    const { fake: f, h } = await setup();
    const res = parseJson(await h.call("list_objects", { path: "agent" }), ListObjectsResult);
    expect(res.path).toBe("agent/");
    expect(res.folders).toEqual(["agent/sub/"]);
    expect(res.files.map((x) => x.path).sort()).toEqual(["agent/a.txt", "agent/data.csv", "agent/img.png"]);
    expect(listInputs(f)).toEqual([expect.objectContaining({ Bucket: BUCKET, Prefix: "agent/", Delimiter: "/" })]);
    expectNoLeak(res);
  });

  it("agent/ does not list agent-backup/", async () => {
    const { h } = await setup();
    const res = parseJson(await h.call("list_objects", { path: "agent/", recursive: true }), ListObjectsResult);
    expect(res.files.map((x) => x.path).sort()).toEqual(["agent/a.txt", "agent/data.csv", "agent/img.png", "agent/sub/b.txt"]);
    expect(JSON.stringify(res)).not.toContain("backup");
  });

  it("lists a subfolder of a nested allowed prefix", async () => {
    const { fake: f, h } = await setup();
    const res = parseJson(await h.call("list_objects", { path: "teams/data/deep" }), ListObjectsResult);
    expect(res.files.map((x) => x.path)).toEqual(["teams/data/deep/u.csv"]);
    expect(listInputs(f)[0]).toMatchObject({ Prefix: "teams/data/deep/" });
  });

  it.each(["agent-backup", "agent-backup/", "ag", "teams", "teams/", "outside", "../agent/", "agent/../outside/", "agent//sub", "agent\\sub"])(
    "path %j is rejected before any S3 call",
    async (path) => {
      const { fake: f, h } = await setup();
      const result = await h.call("list_objects", { path });
      expectToolError(result, "PathOutsideRoot");
      expect(f.mock.calls()).toHaveLength(0);
      expectNoLeak(result);
    },
  );

  it("drops foreign keys returned by S3 (provider ignoring Prefix)", async () => {
    const { fake: f, h } = await setup();
    f.ignorePrefix = true;
    const res = parseJson(await h.call("list_objects", { path: "agent/", recursive: true }), ListObjectsResult);
    const paths = res.files.map((x) => x.path);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p.startsWith("agent/")).toBe(true);
    // Not even keys under another allowed prefix leak into this listing.
    expect(paths).not.toContain("teams/data/t.csv");
    expect(JSON.stringify(res)).not.toContain("backup");
    expect(JSON.stringify(res)).not.toContain("outside");
    expectNoLeak(res);
  });

  it("drops foreign common prefixes too (non-recursive)", async () => {
    const { fake: f, h } = await setup();
    f.ignorePrefix = true;
    const res = parseJson(await h.call("list_objects", { path: "agent/" }), ListObjectsResult);
    for (const folder of res.folders) expect(folder.startsWith("agent/")).toBe(true);
    expect(res.folders).not.toContain("agent-backup/");
    expect(res.folders).not.toContain("outside/");
  });

  it("pagination token round-trips within a prefix and is bound to its path", async () => {
    const { h } = await setup();
    const first = parseJson(await h.call("list_objects", { path: "agent/", recursive: true, max_keys: 2 }), ListObjectsResult);
    expect(first.next_token).not.toBeNull();
    const second = parseJson(
      await h.call("list_objects", { path: "agent/", recursive: true, max_keys: 2, continuation_token: first.next_token }),
      ListObjectsResult,
    );
    expect(second.files.length).toBeGreaterThan(0);
    const wrong = await h.call("list_objects", { path: "teams/data/", recursive: true, max_keys: 2, continuation_token: first.next_token });
    expectToolError(wrong, "InvalidRequest");
  });
});

describe("multi-root: get_object_info and read_object", () => {
  it("reads a file with the bucket-relative key and returns the same path", async () => {
    const { fake: f, h } = await setup();
    const info = await h.call("get_object_info", { path: "agent/a.txt" });
    expect(JSON.parse(onlyText(info))).toMatchObject({ path: "agent/a.txt", size: 17 });
    const read = await h.call("read_object", { path: "teams/data/t.csv" });
    expect(texts(read)).toEqual(["t\n"]);
    for (const input of inputsOf(f, HeadObjectCommand)) expect(["agent/a.txt", "teams/data/t.csv"]).toContain(input["Key"]);
    expectNoLeak([info, read]);
  });

  it("read_object returns an image block for a PNG", async () => {
    const { h } = await setup();
    const result = await h.call("read_object", { path: "agent/img.png" });
    expect(result.content).toEqual([{ type: "image", data: Buffer.from(PNG_1X1).toString("base64"), mimeType: "image/png" }]);
  });

  it.each(["get_object_info", "read_object"])("%s on '/' (virtual root) is InvalidRequest without S3 call", async (tool) => {
    const { fake: f, h } = await setup();
    expectToolError(await h.call(tool, { path: "/" }), "InvalidRequest");
    expect(f.mock.calls()).toHaveLength(0);
  });

  it.each(["get_object_info", "read_object"])("%s on '' is rejected by schema or handler, no S3 call", async (tool) => {
    const { fake: f, h } = await setup();
    const result = await h.call(tool, { path: "" });
    expect(result.isError).toBe(true);
    expect(f.mock.calls()).toHaveLength(0);
  });

  it("handlers: '' is InvalidRequest (ToolError) and makes no S3 call", async () => {
    const { fake: f, config } = await setup();
    const handlers = createReadHandlers({ config, storage: new Storage(f.client, config.bucket) });
    await expect(handlers.getObjectInfo({ path: "" })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(handlers.readObject({ path: "", offset: 0 })).rejects.toBeInstanceOf(ToolError);
    await expect(handlers.readObject({ path: "", offset: 0 })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(f.mock.calls()).toHaveLength(0);
  });

  it.each(["get_object_info", "read_object"])("%s on an exact prefix is an error without S3 call", async (tool) => {
    const { fake: f, h } = await setup();
    for (const path of ["agent", "agent/", "teams/data", "teams/data/"]) {
      const result = await h.call(tool, { path });
      expect(result.isError).toBe(true);
      expectNoLeak(result);
    }
    expect(f.mock.calls()).toHaveLength(0);
  });

  it.each([
    "agent-backup/leak.txt",
    "outside/secret.txt",
    "teams/other.txt",
    "../outside/secret.txt",
    "agent/../outside/secret.txt",
    "ag",
    "agent\\a.txt",
  ])("read_object %j is rejected before any S3 call and leaks nothing", async (path) => {
    const { fake: f, h } = await setup();
    const result = await h.call("read_object", { path });
    expectToolError(result, "PathOutsideRoot");
    expectNoLeak(result);
    expect(f.mock.calls()).toHaveLength(0);
    expect(f.bodyReads).toEqual([]);
  });
});

describe("multi-root: search_objects", () => {
  it("empty path fans out over every prefix, one list call per prefix", async () => {
    const { fake: f, h } = await setup();
    const res = parseJson(await h.call("search_objects", { path: "", pattern: "*.csv" }), SearchObjectsResult);
    expect(res.path).toBe("");
    expect(res.matches.sort()).toEqual(["agent/data.csv", "teams/data/deep/u.csv", "teams/data/t.csv"]);
    expect(res.truncated).toBe(false);
    const prefixes = listInputs(f).map((i) => i["Prefix"]);
    expect(prefixes).toEqual(["agent/", "teams/data/"]);
    for (const i of listInputs(f)) expect(i["Delimiter"]).toBeUndefined();
    expectNoLeak(res);
  });

  it("omitted path also fans out", async () => {
    const { h } = await setup();
    const res = parseJson(await h.call("search_objects", { pattern: "*.txt" }), SearchObjectsResult);
    expect(res.matches).toEqual(["agent/a.txt", "agent/sub/b.txt"]);
  });

  it("never touches agent-backup/, outside/ or teams/ siblings", async () => {
    const { fake: f, h } = await setup();
    const res = parseJson(await h.call("search_objects", { pattern: "**" }), SearchObjectsResult);
    expect(res.matches.length).toBeGreaterThan(0);
    for (const m of res.matches) expect(m.startsWith("agent/") || m.startsWith("teams/data/")).toBe(true);
    for (const i of listInputs(f)) expect(["agent/", "teams/data/"]).toContain(i["Prefix"]);
  });

  it("glob at the top level sees the bucket-relative key", async () => {
    const { h } = await setup();
    const deep = parseJson(await h.call("search_objects", { path: "", pattern: "agent/**/*.txt" }), SearchObjectsResult);
    expect(deep.matches.sort()).toEqual(["agent/a.txt", "agent/sub/b.txt"]);
    const direct = parseJson(await h.call("search_objects", { path: "", pattern: "agent/*.txt" }), SearchObjectsResult);
    expect(direct.matches).toEqual(["agent/a.txt"]);
    const other = parseJson(await h.call("search_objects", { path: "", pattern: "teams/data/*.csv" }), SearchObjectsResult);
    expect(other.matches).toEqual(["teams/data/t.csv"]);
    // A pattern without "/" matches the file name in any folder of any prefix.
    const byName = parseJson(await h.call("search_objects", { path: "", pattern: "u.csv" }), SearchObjectsResult);
    expect(byName.matches).toEqual(["teams/data/deep/u.csv"]);
  });

  it("with a path, the glob is relative to that folder but results are bucket-relative", async () => {
    const { fake: f, h } = await setup();
    const res = parseJson(await h.call("search_objects", { path: "agent/sub", pattern: "sub/*.txt" }), SearchObjectsResult);
    expect(res.matches).toEqual([]);
    const res2 = parseJson(await h.call("search_objects", { path: "agent", pattern: "sub/*.txt" }), SearchObjectsResult);
    expect(res2.path).toBe("agent/");
    expect(res2.matches).toEqual(["agent/sub/b.txt"]);
    expect(listInputs(f).map((i) => i["Prefix"])).toEqual(["agent/sub/", "agent/"]);
  });

  it.each(["agent-backup", "ag", "teams", "outside/", "../agent"])("path %j is rejected before any S3 call", async (path) => {
    const { fake: f, h } = await setup();
    expectToolError(await h.call("search_objects", { path, pattern: "*" }), "PathOutsideRoot");
    expect(f.mock.calls()).toHaveLength(0);
  });

  it("an invalid glob is rejected before any S3 call", async () => {
    const { fake: f, h } = await setup();
    const result = await h.call("search_objects", { pattern: "!(a)" });
    expect(result.isError).toBe(true);
    expect(f.mock.calls()).toHaveLength(0);
  });

  it("max_results is shared across prefixes", async () => {
    const { fake: f, h } = await setup("a/,b/", {}, false);
    for (let i = 0; i < 2; i++) f.put(`a/f${String(i)}.log`, "x");
    for (let i = 0; i < 5; i++) f.put(`b/f${String(i)}.log`, "x");
    const res = parseJson(await h.call("search_objects", { pattern: "*.log", max_results: 3 }), SearchObjectsResult);
    expect(res.matches).toEqual(["a/f0.log", "a/f1.log", "b/f0.log"]);
    expect(res.truncated).toBe(true);
    expect(res.note).toMatch(/more than 3 matches/);
  });

  it("max_results is capped by MCP_S3_MAX_LIST_KEYS across prefixes", async () => {
    const { fake: f, h } = await setup("a/,b/", { MCP_S3_MAX_LIST_KEYS: "2" }, false);
    f.put("a/1.log", "x");
    f.put("b/1.log", "x");
    f.put("b/2.log", "x");
    const res = parseJson(await h.call("search_objects", { pattern: "*.log", max_results: 50 }), SearchObjectsResult);
    expect(res.matches).toEqual(["a/1.log", "b/1.log"]);
    expect(res.truncated).toBe(true);
  });

  it("exactly max_results matches is not truncated", async () => {
    const { fake: f, h } = await setup("a/,b/", {}, false);
    f.put("a/1.log", "x");
    f.put("b/1.log", "x");
    const res = parseJson(await h.call("search_objects", { pattern: "*.log", max_results: 2 }), SearchObjectsResult);
    expect(res.matches).toHaveLength(2);
    expect(res.truncated).toBe(false);
  });

  it("the scan limit is shared across prefixes and stops further listing", async () => {
    const { fake: f, h } = await setup("a/,b/", {}, false);
    const perPrefix = Math.ceil(SEARCH_SCAN_LIMIT * 0.6);
    for (let i = 0; i < perPrefix; i++) {
      f.put(`a/${String(i).padStart(5, "0")}.dat`, "");
      f.put(`b/${String(i).padStart(5, "0")}.dat`, "");
    }
    const res = parseJson(await h.call("search_objects", { pattern: "*.nomatch" }), SearchObjectsResult);
    expect(res.matches).toEqual([]);
    expect(res.truncated).toBe(true);
    expect(res.note).toMatch(/stopped after scanning/);
    // 6 pages for a/ (6000 keys) + 4 pages for b/ (10000 total), not all 12 pages.
    expect(listInputs(f)).toHaveLength(10);
    expect(listInputs(f).filter((i) => i["Prefix"] === "b/")).toHaveLength(4);
  });

  it("scan limit reached exactly on the last page of the last prefix is not truncated", async () => {
    const { fake: f, h } = await setup("a/,b/", {}, false);
    for (let i = 0; i < SEARCH_SCAN_LIMIT / 2; i++) {
      f.put(`a/${String(i).padStart(5, "0")}.dat`, "");
      f.put(`b/${String(i).padStart(5, "0")}.dat`, "");
    }
    const res = parseJson(await h.call("search_objects", { pattern: "*.nomatch" }), SearchObjectsResult);
    expect(res.truncated).toBe(false);
  });

  it("drops foreign keys returned by S3 during search", async () => {
    const { fake: f, h } = await setup();
    f.ignorePrefix = true;
    const res = parseJson(await h.call("search_objects", { pattern: "*.txt" }), SearchObjectsResult);
    expect(res.matches.sort()).toEqual(["agent/a.txt", "agent/sub/b.txt"]);
    expect(JSON.stringify(res)).not.toContain("backup");
    expect(JSON.stringify(res)).not.toContain("outside");
    expectNoLeak(res);
  });
});

describe("instructions and tool metadata", () => {
  it("instructionsFor differs by mode and never lists prefixes or the bucket", () => {
    const multi = instructionsFor(makeConfig("secret-team/,other-team/"));
    const single = instructionsFor(loadConfig({ S3_BUCKET: BUCKET, S3_ROOT_PREFIX: "secret-root/", AWS_REGION: "us-east-1" }));
    expect(multi).not.toBe(single);
    expect(multi).toMatch(/bucket-relative/);
    expect(multi).toMatch(/list_objects/);
    expect(single).toMatch(/relative to the workspace root/);
    for (const text of [multi, single]) {
      expect(text).not.toContain("secret-team");
      expect(text).not.toContain("secret-root");
      expect(text).not.toContain(BUCKET);
    }
  });

  it("server hands the mode-specific instructions to the client", async () => {
    const { h, config } = await setup();
    expect(h.client.getInstructions()).toBe(instructionsFor(config));
  });

  it("buildServer in multi mode registers exactly the read tools", () => {
    const f = new FakeS3(BUCKET);
    fake = f;
    const config = makeConfig("agent/");
    const built = buildServer(config, { storage: new Storage(f.client, config.bucket) });
    expect(built.tools.sort()).toEqual(["get_object_info", "list_objects", "list_providers", "read_object", "search_objects"]);
  });

  it("tools/list in multi mode does not reveal prefixes or the bucket", async () => {
    const { h } = await setup("secret-team/,other-team/");
    const tools = await h.listTools();
    const s = JSON.stringify(tools);
    expect(s).not.toContain("secret-team");
    expect(s).not.toContain("other-team");
    expect(s).not.toContain(BUCKET);
    const list = tools.tools.find((t) => t.name === "list_objects");
    expect(list?.description).toMatch(/allowed folders/);
    expectOk(await h.call("list_objects", {}));
  });
});
