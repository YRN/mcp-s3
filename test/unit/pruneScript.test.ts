import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../deploy/prune-audit-logs.sh", import.meta.url));
const DAY_MS = 86_400_000;

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mcp-s3-prune-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function file(rel: string, ageDays: number): string {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, "x\n");
  const t = new Date(Date.now() - ageDays * DAY_MS);
  utimesSync(p, t, t);
  return p;
}

function prune(...args: string[]) {
  const r = spawnSync("sh", [SCRIPT, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("prune-audit-logs.sh", () => {
  it("deletes only matching files older than DAYS and prints the count", () => {
    const old1 = file("audit-2026-01-01.txt", 40);
    const old2 = file("audit-2026-01-02.txt", 31);
    const fresh = file("audit-2026-11-29.txt", 29);
    const today = file("audit-2026-11-30.txt", 0);
    const r = prune(dir, "30");
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("2");
    expect(existsSync(old1)).toBe(false);
    expect(existsSync(old2)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(today)).toBe(true);
  });

  it("prints 0 when nothing is old enough", () => {
    file("audit-2026-11-30.txt", 0);
    const r = prune(dir, "30");
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("0");
  });

  it("never touches files with other names, however old", () => {
    const others = [
      file("notes.txt", 400),
      file("audit-2026-01-01.log", 400),
      file("audit-2026-01-01.txt.bak", 400),
      file("audit-26-01-01.txt", 400),
      file("xaudit-2026-01-01.txt", 400),
      file("audit-2026-01-01.txtx", 400),
      file(".audit-2026-01-01.txt", 400),
      file("prune.log", 400),
    ];
    const r = prune(dir, "1");
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("0");
    for (const p of others) expect(existsSync(p), p).toBe(true);
  });

  it("is not recursive", () => {
    const nested = file("sub/audit-2026-01-01.txt", 400);
    const r = prune(dir, "1");
    expect(r.out.trim()).toBe("0");
    expect(existsSync(nested)).toBe(true);
  });

  it("does not follow a symlinked audit file out of the directory", () => {
    const outside = mkdtempSync(join(tmpdir(), "mcp-s3-prune-out-"));
    try {
      const target = join(outside, "keep.txt");
      writeFileSync(target, "keep");
      const t = new Date(Date.now() - 400 * DAY_MS);
      utimesSync(target, t, t);
      symlinkSync(target, join(dir, "audit-2026-01-01.txt"));
      prune(dir, "1");
      expect(existsSync(target)).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("accepts DAYS at the bounds 1 and 3650", () => {
    expect(prune(dir, "1").code).toBe(0);
    expect(prune(dir, "3650").code).toBe(0);
  });

  it("accepts leading zeros without octal trouble", () => {
    file("audit-2026-01-01.txt", 40);
    const r = prune(dir, "08");
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("1");
  });

  it.each([
    ["empty DIR", ["", "30"]],
    ["root DIR", ["/", "30"]],
    ["missing DIR", ["__MISSING__", "30"]],
    ["no arguments", []],
    ["one argument", ["__DIR__"]],
    ["three arguments", ["__DIR__", "30", "extra"]],
    ["DAYS 0", ["__DIR__", "0"]],
    ["DAYS 00", ["__DIR__", "00"]],
    ["DAYS 3651", ["__DIR__", "3651"]],
    ["DAYS huge", ["__DIR__", "99999999999999999999"]],
    ["DAYS negative", ["__DIR__", "-5"]],
    ["DAYS decimal", ["__DIR__", "1.5"]],
    ["DAYS text", ["__DIR__", "abc"]],
    ["DAYS empty", ["__DIR__", ""]],
    ["DAYS with space", ["__DIR__", "3 0"]],
    ["DAYS with plus", ["__DIR__", "+5"]],
    ["DAYS with newline", ["__DIR__", "5\n6"]],
  ])("rejects %s with a non-zero exit and deletes nothing", (_name, raw) => {
    const keep = file("audit-2026-01-01.txt", 400);
    const args = raw.map((a) => (a === "__DIR__" ? dir : a === "__MISSING__" ? join(dir, "nope") : a));
    const r = prune(...args);
    expect(r.code).not.toBe(0);
    expect(r.out.trim()).toBe("");
    expect(r.err).not.toBe("");
    expect(existsSync(keep)).toBe(true);
  });
});
