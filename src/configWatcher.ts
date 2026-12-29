/**
 * Polling watcher for the YAML config file.
 *
 * `fs.watchFile` is used instead of `fs.watch` on purpose: it only needs
 * `stat(2)` polling, which keeps working across Docker bind-mounted files,
 * atomic editor renames and files that disappear/reappear. Change events are
 * debounced and reload attempts are serialized, so overlapping writes trigger
 * exactly one reload after the file settles.
 *
 * The watcher only reports "the file changed"; loading, validating and
 * applying configuration stays in `createApp`, which keeps a failed reload
 * from affecting the running process.
 */
import { unwatchFile, watchFile, type Stats } from "node:fs";

export const DEFAULT_WATCH_INTERVAL_MS = 1000;

export interface ConfigWatcherOptions {
  /** File to poll. */
  path: string;
  /** Poll interval in milliseconds (clamped to >= 10ms; defaults to 1000ms). */
  intervalMs?: number;
  /** Debounce window for coalescing rapid change events (defaults to min(100ms, interval)). */
  debounceMs?: number;
  /** Called after a debounced change; calls are serialized. */
  onTrigger: () => void | Promise<void>;
  /**
   * Keep the polling timer referenced (default false). The HTTP server keeps
   * the process alive; an unref'ed watcher never prevents shutdown.
   */
  persistent?: boolean;
}

export interface ConfigWatcher {
  /** False once `close()` has been called. */
  readonly active: boolean;
  /** Run one serialized change notification immediately (bypasses debounce). */
  reload(): Promise<void>;
  /** Stop polling, cancel pending debounce and ignore later events. Idempotent. */
  close(): void;
}

function normalizeInterval(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_WATCH_INTERVAL_MS;
  }
  return Math.max(10, Math.floor(value));
}

function normalizeDebounce(value: number | undefined, intervalMs: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return Math.min(100, intervalMs);
  }
  return Math.floor(value);
}

function statChanged(curr: Stats, prev: Stats): boolean {
  return (
    curr.mtimeMs !== prev.mtimeMs ||
    curr.ctimeMs !== prev.ctimeMs ||
    curr.size !== prev.size ||
    curr.mode !== prev.mode ||
    curr.ino !== prev.ino ||
    curr.nlink !== prev.nlink ||
    curr.uid !== prev.uid ||
    curr.gid !== prev.gid
  );
}

export function watchConfigFile(options: ConfigWatcherOptions): ConfigWatcher {
  const intervalMs = normalizeInterval(options.intervalMs);
  const debounceMs = normalizeDebounce(options.debounceMs, intervalMs);

  let active = true;
  let debounceTimer: NodeJS.Timeout | undefined;
  let running: Promise<void> | null = null;
  let rerunRequested = false;

  const run = (): Promise<void> => {
    if (!active) return Promise.resolve();
    if (running !== null) {
      // A change arrived while an attempt was in flight: run once more after
      // it finishes instead of overlapping the two attempts.
      rerunRequested = true;
      return running;
    }
    const current = (async (): Promise<void> => {
      try {
        do {
          rerunRequested = false;
          if (!active) break;
          await options.onTrigger();
        } while (rerunRequested && active);
      } finally {
        running = null;
      }
    })();
    running = current;
    return current;
  };

  const kick = (): void => {
    // Background triggers must not surface as unhandled rejections. `onTrigger`
    // is expected to handle and log its own errors; manual `reload()` callers
    // still observe rejections.
    void run().catch(() => {});
  };

  const schedule = (): void => {
    if (!active) return;
    if (debounceTimer !== undefined) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      kick();
    }, debounceMs);
  };

  const onStatChange = (curr: Stats, prev: Stats): void => {
    if (!active) return;
    if (!statChanged(curr, prev)) return;
    schedule();
  };

  watchFile(
    options.path,
    { interval: intervalMs, persistent: options.persistent ?? false },
    onStatChange,
  );

  return {
    get active(): boolean {
      return active;
    },
    reload(): Promise<void> {
      if (!active) return Promise.resolve();
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      return run();
    },
    close(): void {
      if (!active) return;
      active = false;
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      unwatchFile(options.path, onStatChange);
    },
  };
}
