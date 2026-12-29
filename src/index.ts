/**
 * CLI entry point: `node dist/index.js --config PATH` (or `npx tsx src/index.ts`).
 *
 * - `--config PATH` is required; configuration errors are reported on stderr
 *   as `Configuration error: ...` with exit code 2 (no stack trace).
 * - Host/port come only from the YAML `server` section.
 * - SIGINT/SIGTERM trigger a graceful `app.close()`, which also closes the
 *   upstream client through Fastify's `onClose` hook.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { createApp } from "./app.js";
import { ConfigError, loadConfig, type AppConfig } from "./config.js";

export const USAGE = `Usage: chat2responses --config PATH

Run the chat2responses Responses-to-Chat gateway.

Options:
  --config PATH   Path to the YAML configuration file (required).
  -h, --help      Show this help message and exit.
`;

export interface ParsedCliArgs {
  help: boolean;
  configPath: string | null;
  error: string | null;
}

/** Parse argv (without the leading node/script entries). */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let help = false;
  let configPath: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--config") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return { help: false, configPath: null, error: "Option --config requires a PATH argument." };
      }
      index += 1;
      configPath = value;
    } else if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      if (value.length === 0) {
        return { help: false, configPath: null, error: "Option --config requires a PATH argument." };
      }
      configPath = value;
    } else {
      return { help: false, configPath: null, error: `Unrecognized argument: ${arg}` };
    }
  }
  return { help, configPath, error: null };
}

/**
 * Run the CLI and resolve with the process exit code. Returns `0` after a
 * successful listen; the server keeps the event loop alive until a signal.
 */
export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (parsed.error !== null) {
    process.stderr.write(`${parsed.error}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.configPath === null) {
    process.stderr.write(`Missing required option: --config PATH\n\n${USAGE}`);
    return 2;
  }

  let config: AppConfig;
  try {
    config = loadConfig(parsed.configPath);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${error.message}\n`);
      return 2;
    }
    throw error;
  }

  let app: FastifyInstance | undefined;
  try {
    // Pass the path (not the loaded object) so the runtime enables the YAML
    // hot-reload watcher; host/port below still come from the validated file.
    app = createApp(parsed.configPath);
    await app.listen({ host: config.server.host, port: config.server.port });
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${error.message}\n`);
      return 2;
    }
    if (app !== undefined) {
      try {
        await app.close();
      } catch {
        // The listen failure is the error worth reporting.
      }
    }
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Failed to start server: ${reason}\n`);
    return 1;
  }

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void app.close().then(
      () => {
        // Keep exit code 0; the event loop drains naturally.
      },
      () => {
        process.exitCode = 1;
      },
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return 0;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) return false;
  const entryPath = path.resolve(entry);
  const modulePath = fileURLToPath(import.meta.url);
  if (process.platform === "win32") {
    return entryPath.toLowerCase() === modulePath.toLowerCase();
  }
  return entryPath === modulePath;
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Unexpected error: ${reason}\n`);
      process.exitCode = 1;
    },
  );
}
