import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { join } from "node:path";

import type { AuditRecord, AuditStore } from "./audit.js";
import { log } from "./logger.js";

/**
 * Daily audit log file (PLAN.md section 9, "Audit log file harian"): one JSON line per record,
 * appended to `<dir>/audit-YYYY-MM-DD.txt` (UTC date). File mode 0600, directory mode 0700.
 * When the UTC date changes, the old stream is closed and a new file is opened.
 *
 * Best effort: write() returns at once and never throws. A failure is reported once on stderr
 * (without the directory path); the stderr audit line written by audit.ts is unaffected.
 * Old files are removed by deploy/prune-audit-logs.sh, not by the server.
 */

const CLOSE_TIMEOUT_MS = 3_000;
/** Records are dropped while this many bytes wait in one stream's buffer (bounds memory). */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

export const AUDIT_FILE_PATTERN = /^audit-\d{4}-\d{2}-\d{2}\.txt$/;

/** File name for the UTC day of `time` (epoch milliseconds). */
export function auditFileName(time: number): string {
  return `audit-${new Date(time).toISOString().slice(0, 10)}.txt`;
}

interface OpenStream {
  name: string;
  stream: WriteStream;
}

export class FileAuditStore implements AuditStore {
  readonly #dir: string;
  readonly #now: () => number;
  #current: OpenStream | undefined;
  /** Streams that were replaced (date change) and are still flushing. */
  readonly #closing = new Set<WriteStream>();
  #warned = false;
  #closed = false;

  /** @param now Clock in epoch milliseconds, used to choose the file (defaults to Date.now). */
  constructor(dir: string, now: () => number = Date.now) {
    this.#dir = dir;
    this.#now = now;
  }

  /** Create the directory (mode 0700) early so that a bad path shows up at startup. Never throws. */
  init(): void {
    try {
      mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    } catch {
      this.#warn();
    }
  }

  write(record: AuditRecord): void {
    if (this.#closed) return;
    try {
      const stream = this.#streamFor(this.#now());
      if (stream === undefined) return;
      if (stream.writableLength > MAX_BUFFERED_BYTES) {
        this.#warn();
        return;
      }
      stream.write(`${JSON.stringify(record)}\n`);
    } catch {
      this.#warn();
    }
  }

  /** Flush and close all streams, waiting at most `timeoutMs`. Never rejects. */
  async close(timeoutMs: number = CLOSE_TIMEOUT_MS): Promise<void> {
    this.#closed = true;
    const streams = [...this.#closing];
    if (this.#current !== undefined) streams.push(this.#current.stream);
    this.#current = undefined;

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([Promise.all(streams.map((s) => endStream(s))), timeout]);
    } finally {
      clearTimeout(timer);
    }
    for (const s of streams) {
      if (!s.closed) s.destroy();
    }
  }

  #streamFor(time: number): WriteStream | undefined {
    const name = auditFileName(time);
    if (this.#current?.name === name && !this.#current.stream.destroyed) return this.#current.stream;

    if (this.#current !== undefined) this.#retire(this.#current.stream);
    this.#current = undefined;

    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const stream = createWriteStream(join(this.#dir, name), { flags: "a", mode: 0o600 });
    stream.on("error", () => {
      this.#warn();
      if (this.#current?.stream === stream) this.#current = undefined;
      stream.destroy();
    });
    this.#current = { name, stream };
    return stream;
  }

  #retire(stream: WriteStream): void {
    this.#closing.add(stream);
    stream.once("close", () => this.#closing.delete(stream));
    stream.end();
  }

  #warn(): void {
    if (this.#warned) return;
    this.#warned = true;
    log.warn("audit log file cannot be written; audit lines still go to stderr (this warning is shown once)");
  }
}

function endStream(stream: WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.closed) {
      resolve();
      return;
    }
    stream.once("close", () => {
      resolve();
    });
    stream.end();
  });
}
