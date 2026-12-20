import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  classifySecretSource,
  formatSudoStatus,
  passFileOk,
  prependPath,
  projectEnvHasPasswordKey,
  removePathEntry,
  renderHelper,
  renderShim,
  resolveRealSudo,
  userExecutableOk,
  type FileStat,
  type SudoStatusReport,
} from "./core.ts";

// pi signatures (docs/extensions.md, dist/core/extensions/types.d.ts):
// pi.on("session_start", (event, ctx) => ...) — event.reason, ctx.cwd, ctx.ui.notify(msg, "info"|"warning"|"error");
// pi.on("session_shutdown", (event, ctx) => ...);
// pi.registerCommand(name, { description, handler: async (args: string, ctx) => ... }).

const REAL_SUDO_CANDIDATES = ["/usr/bin/sudo", "/bin/sudo", "/usr/local/bin/sudo"] as const;
const RUNTIME_PREFIX = "pi-sudo-";
const RUNTIME_DIR_MODE = 0o700;
const SCRIPT_FILE_MODE = 0o700;
const PROJECT_ENV_WARNING =
  "project .pi/.env defines PI_SUDO_ASKPASS_PASSWORD; move it to ~/.pi/agent/.env";
const GLOBAL_ENV_WARNING = "~/.pi/agent/.env is accessible by group/other; run chmod 600";

/** Home directory for baked-in askpass paths (HOME wins over passwd). */
function homeDir(): string {
  return process.env.HOME || homedir();
}

function askpassFilePaths(): { fallbackHelper: string; guard: string; passFile: string } {
  const home = homeDir();
  return {
    fallbackHelper: join(home, ".local", "bin", "sudo-askpass-agent"),
    guard: join(home, ".local", "bin", "sudo-faillock-guard"),
    passFile: join(home, ".config", "sudo", "pass"),
  };
}

function readFileStat(path: string): FileStat | null {
  try {
    const s = statSync(path);
    return { isFile: s.isFile(), mode: s.mode & 0o777, uid: s.uid, size: s.size };
  } catch {
    return null;
  }
}

function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : -1;
}

/** Project `<cwd>/.pi/.env` contains the PI_SUDO_ASKPASS_PASSWORD key (the value is never logged). */
function projectEnvDefinesPassword(cwd: string): boolean {
  try {
    return projectEnvHasPasswordKey(readFileSync(join(cwd, ".pi", ".env"), "utf8"));
  } catch {
    return false;
  }
}

/** `~/.pi/agent/.env` is accessible to group/other (it must be 600). */
function isGlobalEnvTooOpen(): boolean {
  try {
    return (statSync(join(homeDir(), ".pi", "agent", ".env")).mode & 0o077) !== 0;
  } catch {
    return false;
  }
}

/** Resolve the real sudo; its canonical path must not be inside the package runtime dirs. */
function resolveRealSudoPath(): string | null {
  const candidate = resolveRealSudo(REAL_SUDO_CANDIDATES, readFileStat);
  if (candidate === null) return null;
  try {
    const resolved = realpathSync(candidate);
    if (resolved.startsWith(join(tmpdir(), RUNTIME_PREFIX))) return null;
  } catch {
    return null;
  }
  return candidate;
}

/** The runtime and scripts are owned by the current user and closed to group/other. */
function assertOwnedAndPrivate(paths: readonly string[], uid: number): void {
  for (const path of paths) {
    const s = statSync(path);
    if (s.uid !== uid || (s.mode & 0o077) !== 0) throw new Error(`insecure runtime path: ${path}`);
  }
}

/** Guard `--headroom`: a number or "unknown" (guard missing/failed/fail-open). */
function readGuardHeadroom(guard: string): string {
  try {
    const r = spawnSync(guard, ["--headroom"], { encoding: "utf8", timeout: 2000 });
    const out = (r.stdout ?? "").trim();
    return r.status === 0 && /^[0-9]+$/.test(out) ? out : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * pi extension: on Linux installs a `PATH` shim for `sudo` for the session and registers
 * `/sudo-status`. Non-Linux is a complete no-op. State lives in the factory closure only.
 */
export default function piSudoAskpassAgent(pi: ExtensionAPI): void {
  if (process.platform !== "linux") return;

  let runtimeDir: string | null = null;
  let shimInactiveReason = "";

  const teardownRuntime = (): void => {
    if (runtimeDir === null) return;
    const nextPath = removePathEntry(process.env.PATH, runtimeDir);
    if (nextPath === undefined) delete process.env.PATH;
    else process.env.PATH = nextPath;
    try {
      rmSync(runtimeDir, { recursive: true, force: true });
    } catch {
      // cleanup is idempotent: the directory may already be gone
    }
    runtimeDir = null;
  };

  const collectStatusWarnings = (cwd: string): string[] => {
    const warnings: string[] = [];
    if (projectEnvDefinesPassword(cwd)) warnings.push(PROJECT_ENV_WARNING);
    if (isGlobalEnvTooOpen()) warnings.push(GLOBAL_ENV_WARNING);
    return warnings;
  };

  const buildStatusReport = (cwd: string): SudoStatusReport => {
    const uid = currentUid();
    const paths = askpassFilePaths();
    const guardOk = userExecutableOk(readFileStat(paths.guard), uid);
    const passOk = passFileOk(readFileStat(paths.passFile));
    return {
      shimActive: runtimeDir !== null,
      reason: shimInactiveReason,
      breakerOpen: runtimeDir !== null && existsSync(join(runtimeDir, "breaker")),
      secretSource: classifySecretSource(process.env.PI_SUDO_ASKPASS_PASSWORD),
      fallbackHelperOk: userExecutableOk(readFileStat(paths.fallbackHelper), uid),
      passFileOk: passOk,
      guardOk,
      headroom: guardOk ? readGuardHeadroom(paths.guard) : "unknown",
      warnings: collectStatusWarnings(cwd),
    };
  };

  pi.on("session_start", (_event, ctx) => {
    teardownRuntime();
    shimInactiveReason = "";
    const cwd = ctx.cwd;

    // Project .env: the key overrides the password — do not install the shim this session.
    if (projectEnvDefinesPassword(cwd)) {
      shimInactiveReason = PROJECT_ENV_WARNING;
      ctx.ui.notify(`pi-sudo-askpass-agent: ${PROJECT_ENV_WARNING}; sudo shim disabled`, "warning");
      return;
    }

    // resolve the real sudo before touching PATH
    const sudoPath = resolveRealSudoPath();
    if (sudoPath === null) {
      shimInactiveReason = "real sudo not found";
      return;
    }

    const paths = askpassFilePaths();
    let newRuntime: string | null = null;
    try {
      newRuntime = mkdtempSync(join(tmpdir(), RUNTIME_PREFIX));
      chmodSync(newRuntime, RUNTIME_DIR_MODE);
      const shimPath = join(newRuntime, "sudo");
      const askpassHelperPath = join(newRuntime, "askpass-helper");
      writeFileSync(
        shimPath,
        renderShim({
          sudoPath,
          guardPath: paths.guard,
          askpassHelperPath,
          runtimeDir: newRuntime,
          fallbackHelperPath: paths.fallbackHelper,
          passFilePath: paths.passFile,
        }),
        { mode: SCRIPT_FILE_MODE },
      );
      writeFileSync(
        askpassHelperPath,
        renderHelper({ runtimeDir: newRuntime, fallbackHelperPath: paths.fallbackHelper }),
        { mode: SCRIPT_FILE_MODE },
      );
      chmodSync(shimPath, SCRIPT_FILE_MODE);
      chmodSync(askpassHelperPath, SCRIPT_FILE_MODE);
      assertOwnedAndPrivate([newRuntime, shimPath, askpassHelperPath], currentUid());

      process.env.PATH = prependPath(process.env.PATH, newRuntime);
      runtimeDir = newRuntime;
    } catch (err) {
      if (newRuntime !== null) {
        try {
          rmSync(newRuntime, { recursive: true, force: true });
        } catch {
          // emergency cleanup: the directory may not have been fully created
        }
      }
      const message = err instanceof Error ? err.message : "unknown error";
      shimInactiveReason = `failed to install sudo shim: ${message}`;
      ctx.ui.notify(`pi-sudo-askpass-agent: sudo shim is inactive (${shimInactiveReason})`, "warning");
      return;
    }

    if (isGlobalEnvTooOpen())
      ctx.ui.notify(`pi-sudo-askpass-agent: ${GLOBAL_ENV_WARNING}`, "warning");
  });

  pi.on("session_shutdown", () => {
    teardownRuntime();
    shimInactiveReason = "";
  });

  pi.registerCommand("sudo-status", {
    description: "Show sudo shim status (read-only; --reset clears the circuit breaker)",
    handler: async (args, ctx) => {
      if (args.trim() === "--reset") {
        if (runtimeDir !== null) rmSync(join(runtimeDir, "breaker"), { force: true });
        ctx.ui.notify("pi-sudo-askpass-agent: circuit breaker reset", "info");
      }
      const report = buildStatusReport(ctx.cwd);
      ctx.ui.notify(formatSudoStatus(report), report.breakerOpen ? "warning" : "info");
    },
  });
}
