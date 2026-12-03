import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AUDIT_FILE_PATTERN, auditFileName, FileAuditStore } from "../../src/auditFile.js";
import { startAudit, setAuditStore, type AuditRecord } from "../../src/audit.js";

const BUCKET = "acme-secret-bucket-7f3a";
const ROOT = "claude-workspace/";

let base = "";
const stores: FileAuditStore[] = [];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "mcp-s3-auditfile-"));
});

afterEach(async () => {
  setAuditStore(undefined);
  await Promise.all(stores.splice(0).map((s) => s.close()));
  chmodSync(base, 0o700);
  rmSync(base, { recursive: true, force: true });
});

function record(over: Partial<AuditRecord> = {}): AuditRecord {
  return { type: "audit", time: "2026-11-30T10:00:00.000Z", tool: "read_object", provider: "default", path: "a.txt", result: "ok", bytes: 12, duration_ms: 3, ...over };
}

function make(dir: string, now: () => number): FileAuditStore {
  const s = new FileAuditStore(dir, now);
  stores.push(s);
  return s;
}

const T = (iso: string): number => Date.parse(iso);
const mode = (p: string): number => statSync(p).mode & 0o777;

describe("auditFileName", () => {
  it("uses the UTC date", () => {
    expect(auditFileName(T("2026-11-30T00:00:00.000Z"))).toBe("audit-2026-11-30.txt");
    expect(auditFileName(T("2026-11-30T23:59:59.999Z"))).toBe("audit-2026-11-30.txt");
    expect(auditFileName(T("2026-12-01T00:00:00.000Z"))).toBe("audit-2026-12-01.txt");
    // 23:30 at UTC-5 is already the next day in UTC
    expect(auditFileName(T("2026-11-30T23:30:00-05:00"))).toBe("audit-2026-12-01.txt");
  });

  it("matches the pattern the prune script uses", () => {
    expect(AUDIT_FILE_PATTERN.test(auditFileName(T("2026-01-02T03:04:05Z")))).toBe(true);
    expect(AUDIT_FILE_PATTERN.test("audit-2026-1-2.txt")).toBe(false);
    expect(AUDIT_FILE_PATTERN.test("audit-2026-01-02.txt.bak")).toBe(false);
  });
});

describe("FileAuditStore", () => {
  it("appends one JSON line per record to audit-YYYY-MM-DD.txt", async () => {
    const dir = join(base, "logs");
    const store = make(dir, () => T("2026-11-30T10:00:00Z"));
    store.write(record({ path: "a.txt" }));
    store.write(record({ path: "b.txt", result: "error", code: "NotFound" }));
    await store.close();

    expect(readdirSync(dir)).toEqual(["audit-2026-11-30.txt"]);
    const raw = readFileSync(join(dir, "audit-2026-11-30.txt"), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    const lines = raw.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toEqual(record({ path: "a.txt" }));
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({ path: "b.txt", result: "error", code: "NotFound" });
  });

  it("creates the directory with mode 0700 and the file with mode 0600", async () => {
    const dir = join(base, "nested", "logs");
    const store = make(dir, () => T("2026-11-30T10:00:00Z"));
    store.write(record());
    await store.close();
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, "audit-2026-11-30.txt"))).toBe(0o600);
  });

  it("init() creates the directory early with mode 0700 and never throws", () => {
    const dir = join(base, "early");
    const store = make(dir, () => T("2026-11-30T10:00:00Z"));
    store.init();
    expect(mode(dir)).toBe(0o700);

    writeFileSync(join(base, "afile"), "x");
    const bad = make(join(base, "afile", "sub"), () => 0);
    expect(() => {
      bad.init();
    }).not.toThrow();
  });

  it("appends to an existing file instead of truncating it", async () => {
    const dir = join(base, "logs");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "audit-2026-11-30.txt"), '{"old":true}\n');
    const store = make(dir, () => T("2026-11-30T10:00:00Z"));
    store.write(record());
    await store.close();
    const lines = readFileSync(join(dir, "audit-2026-11-30.txt"), "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('{"old":true}');
  });

  it("rotates to a new file when the UTC date changes", async () => {
    const dir = join(base, "logs");
    let now = T("2026-11-30T23:59:59.000Z");
    const store = make(dir, () => now);
    store.write(record({ path: "day1.txt" }));
    now = T("2026-12-01T00:00:01.000Z");
    store.write(record({ path: "day2.txt" }));
    now = T("2026-12-01T12:00:00.000Z");
    store.write(record({ path: "day2b.txt" }));
    await store.close();

    expect(readdirSync(dir).sort()).toEqual(["audit-2026-11-30.txt", "audit-2026-12-01.txt"]);
    const d1 = readFileSync(join(dir, "audit-2026-11-30.txt"), "utf8").trimEnd().split("\n");
    const d2 = readFileSync(join(dir, "audit-2026-12-01.txt"), "utf8").trimEnd().split("\n");
    expect(d1.map((l) => (JSON.parse(l) as AuditRecord).path)).toEqual(["day1.txt"]);
    expect(d2.map((l) => (JSON.parse(l) as AuditRecord).path)).toEqual(["day2.txt", "day2b.txt"]);
    expect(mode(join(dir, "audit-2026-12-01.txt"))).toBe(0o600);
  });

  it("recreates the directory if it was removed while running", async () => {
    const dir = join(base, "logs");
    let now = T("2026-11-30T10:00:00Z");
    const store = make(dir, () => now);
    store.write(record());
    await store.close();
    rmSync(dir, { recursive: true });
    const store2 = make(dir, () => now);
    now = T("2026-12-02T10:00:00Z");
    store2.write(record());
    await store2.close();
    expect(existsSync(join(dir, "audit-2026-12-02.txt"))).toBe(true);
  });

  it("close() flushes every pending line before resolving", async () => {
    const dir = join(base, "logs");
    const store = make(dir, () => T("2026-11-30T10:00:00Z"));
    for (let i = 0; i < 500; i++) store.write(record({ path: `f${String(i)}.txt` }));
    await store.close();
    const lines = readFileSync(join(dir, "audit-2026-11-30.txt"), "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(500);
    expect((JSON.parse(lines[499] ?? "") as AuditRecord).path).toBe("f499.txt");
  });

  it("write() after close() is ignored and does not throw", async () => {
    const dir = join(base, "logs");
    const store = make(dir, () => T("2026-11-30T10:00:00Z"));
    store.write(record({ path: "1.txt" }));
    await store.close();
    expect(() => {
      store.write(record({ path: "2.txt" }));
    }).not.toThrow();
    await store.close();
    expect(readFileSync(join(dir, "audit-2026-11-30.txt"), "utf8").trimEnd().split("\n")).toHaveLength(1);
  });

  it("close() on a store that never wrote resolves", async () => {
    const store = make(join(base, "never"), () => 0);
    await expect(store.close()).resolves.toBeUndefined();
    expect(existsSync(join(base, "never"))).toBe(false);
  });

  it("write() never throws when the directory cannot be created", async () => {
    writeFileSync(join(base, "afile"), "x");
    const store = make(join(base, "afile", "sub"), () => T("2026-11-30T10:00:00Z"));
    expect(() => {
      for (let i = 0; i < 5; i++) store.write(record());
    }).not.toThrow();
    await expect(store.close()).resolves.toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)("write() never throws when the directory is read-only", async () => {
    const dir = join(base, "ro");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o500);
    const store = make(dir, () => T("2026-11-30T10:00:00Z"));
    expect(() => {
      store.write(record());
      store.write(record());
    }).not.toThrow();
    await expect(store.close()).resolves.toBeUndefined();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a write failure is warned once on stderr, without the directory path", async () => {
    writeFileSync(join(base, "afile"), "x");
    const dir = join(base, "afile", "secret-dir-name");
    const written: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const store = make(dir, () => T("2026-11-30T10:00:00Z"));
      store.write(record());
      store.write(record());
      store.write(record());
      await store.close();
    } finally {
      spy.mockRestore();
    }
    const out = written.join("");
    expect(out).not.toContain("secret-dir-name");
    expect(out).not.toContain(base);
    expect(out.split("\n").filter((l) => /audit log file/i.test(l))).toHaveLength(1);
  });
});

describe("FileAuditStore through startAudit()", () => {
  it("writes the same record that goes to stderr, with provider and relative path only", async () => {
    const dir = join(base, "logs");
    const store = make(dir, () => T("2026-11-30T10:00:00Z"));
    setAuditStore(store);
    const sunk: string[] = [];
    const { setAuditSink } = await import("../../src/audit.js");
    setAuditSink((l) => sunk.push(l));
    try {
      const call = startAudit("read_object", { path: "a.txt", provider: "linode" }, () => 1_000);
      call.details.bytes = 12;
      call.ok();
    } finally {
      setAuditSink(undefined);
    }
    await store.close();
    const raw = readFileSync(join(dir, "audit-2026-11-30.txt"), "utf8");
    expect(raw.trimEnd()).toBe(sunk[0]);
    expect(JSON.parse(raw)).toMatchObject({ tool: "read_object", provider: "linode", path: "a.txt", result: "ok", bytes: 12 });
    expect(raw).not.toContain(BUCKET);
    expect(raw).not.toContain(ROOT);
  });
});
