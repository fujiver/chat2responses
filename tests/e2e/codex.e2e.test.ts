/**
 * Vitest wrapper that runs the real Codex CLI against a local gateway + mock
 * upstream through the TypeScript E2E runner.
 *
 * Skips cleanly when no Codex binary is available (set `CODEX_BIN` or put
 * `codex` on PATH). The optional `custom_tool` scenario additionally skips
 * unless a Codex model catalog is available (`CODEX_MODEL_CATALOG` or
 * `~/.codex/models.json`). See `tests/e2e/README.md` for details.
 */
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { resolveCodexBin } from "./runCodexE2e.js";

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(E2E_DIR, "..", "..");
const RUNNER = path.join(E2E_DIR, "runCodexE2e.ts");
const TSX_CLI = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");

const RUNNER_TIMEOUT_SECONDS = 180;
const TEST_TIMEOUT_MS = 240_000;
const SPAWN_TIMEOUT_MS = 230_000;
const OUTPUT_TAIL_CHARS = 5000;

const CODEX_MISSING_NOTE =
  "Codex CLI not found (set CODEX_BIN or put codex on PATH); see tests/e2e/README.md";

interface SkipContext {
  skip(note?: string): void;
}

interface RunnerResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  timedOut: boolean;
}

function runRunner(args: string[]): Promise<RunnerResult> {
  return new Promise<RunnerResult>((resolveRun, rejectRun) => {
    if (!existsSync(TSX_CLI)) {
      rejectRun(
        new Error(
          `tsx CLI not found at ${TSX_CLI}; run 'npm install' in ${REPO_ROOT} first`,
        ),
      );
      return;
    }
    const child = spawn(process.execPath, [TSX_CLI, RUNNER, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let timedOut = false;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      output += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // best effort
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // best effort
          }
        }
      }, 2000);
      killTimer.unref();
    }, SPAWN_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, output, timedOut });
    });
  });
}

function resolveCustomCatalog(): string | null {
  const configured = process.env.CODEX_MODEL_CATALOG;
  const candidate =
    configured !== undefined && configured.length > 0
      ? configured
      : path.join(homedir(), ".codex", "models.json");
  try {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return path.resolve(candidate);
    }
  } catch {
    // fall through: treat as missing
  }
  return null;
}

const CUSTOM_MODEL =
  process.env.CODEX_CUSTOM_MODEL !== undefined &&
  process.env.CODEX_CUSTOM_MODEL.length > 0
    ? process.env.CODEX_CUSTOM_MODEL
    : "deepseek-flash";

async function runScenario(
  ctx: SkipContext,
  scenario: string,
  extraArgs: string[] = [],
): Promise<void> {
  if (resolveCodexBin(null) === null) {
    ctx.skip(CODEX_MISSING_NOTE);
    return;
  }
  const result = await runRunner([
    "--scenario",
    scenario,
    "--timeout",
    String(RUNNER_TIMEOUT_SECONDS),
    ...extraArgs,
  ]);
  const output = result.output.trim();
  if (result.timedOut) {
    throw new Error(
      `Codex E2E runner timed out after ${SPAWN_TIMEOUT_MS / 1000}s (scenario=${scenario}):\n` +
        output.slice(-OUTPUT_TAIL_CHARS),
    );
  }
  if (result.code === 0 && output.includes("SKIP:")) {
    ctx.skip(output.slice(-1500) || `scenario ${scenario} not applicable`);
    return;
  }
  expect(
    result.code,
    `Codex E2E runner failed (scenario=${scenario}, code=${result.code}, signal=${result.signal}):\n` +
      output.slice(-OUTPUT_TAIL_CHARS),
  ).toBe(0);
  expect(
    output,
    `runner did not print PASS (scenario=${scenario}):\n${output.slice(-2000)}`,
  ).toContain(`PASS scenario=${scenario}`);
}

describe("real Codex CLI through chat2responses", () => {
  test(
    "text",
    async (ctx) => {
      await runScenario(ctx, "text");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "function_tool",
    async (ctx) => {
      await runScenario(ctx, "function_tool");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "namespace_tool",
    async (ctx) => {
      await runScenario(ctx, "namespace_tool");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "mixed",
    async (ctx) => {
      await runScenario(ctx, "mixed");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "custom_tool (model catalog)",
    async (ctx) => {
      if (resolveCodexBin(null) === null) {
        ctx.skip(CODEX_MISSING_NOTE);
        return;
      }
      const catalog = resolveCustomCatalog();
      if (catalog === null) {
        ctx.skip(
          "model catalog not found (set CODEX_MODEL_CATALOG or provide ~/.codex/models.json); skipping custom_tool",
        );
        return;
      }
      await runScenario(ctx, "custom_tool", [
        "--model",
        CUSTOM_MODEL,
        "--model-catalog",
        catalog,
      ]);
    },
    TEST_TIMEOUT_MS,
  );
});
