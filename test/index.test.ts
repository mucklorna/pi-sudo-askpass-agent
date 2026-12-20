// Linux-only wiring tests for src/index.ts: session lifecycle, PATH shim install/teardown,
// /sudo-status report and warnings. Skipped on non-Linux where the factory is a no-op.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piSudoAskpassAgent from "../src/index.ts";

const hasSudo = ["/usr/bin/sudo", "/bin/sudo", "/usr/local/bin/sudo"].some((p) => existsSync(p));
const skip = process.platform !== "linux" || !hasSudo ? "Linux with real sudo required" : false;

interface Fixture {
  root: string;
  home: string;
  cwd: string;
  restoreEnv: () => void;
}

const GUARD_SCRIPT = `#!/bin/sh
if [ "$1" = "--headroom" ]; then echo 5; fi
exit 0
`;
const SCRIPT = "#!/bin/sh\nexit 0\n";

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "pi-index-"));
  const home = join(root, "home");
  const bin = join(home, ".local", "bin");
  const sudoConfig = join(home, ".config", "sudo");
  const envDir = join(home, ".pi", "agent");
  const cwd = join(root, "project");
  for (const dir of [bin, sudoConfig, envDir, cwd]) mkdirSync(dir, { recursive: true });

  const guard = join(bin, "sudo-faillock-guard");
  writeFileSync(guard, GUARD_SCRIPT, { mode: 0o755 });
  chmodSync(guard, 0o755);
  const fallbackHelper = join(bin, "sudo-askpass-agent");
  writeFileSync(fallbackHelper, SCRIPT, { mode: 0o755 });
  chmodSync(fallbackHelper, 0o755);
  const passFile = join(sudoConfig, "pass");
  writeFileSync(passFile, "secret\n");
  chmodSync(passFile, 0o600);
  const envFile = join(envDir, ".env");
  writeFileSync(envFile, "PI_SUDO_ASKPASS_PASSWORD=pw\n");
  chmodSync(envFile, 0o600);

  const prev = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    PI_SUDO_ASKPASS_PASSWORD: process.env.PI_SUDO_ASKPASS_PASSWORD,
  };
  process.env.HOME = home;
  process.env.PATH = "/usr/local/bin:/usr/bin:/bin";
  process.env.PI_SUDO_ASKPASS_PASSWORD = "pw";

  return {
    root,
    home,
    cwd,
    restoreEnv: () => {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

function withFixture<T>(fn: (fx: Fixture) => T): T {
  const fx = makeFixture();
  try {
    return fn(fx);
  } finally {
    fx.restoreEnv();
    rmSync(fx.root, { recursive: true, force: true });
  }
}

interface FakePi {
  handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;
  commands: Map<string, { description: string; handler: (args: string, ctx: unknown) => unknown }>;
}

function fakePi(): FakePi {
  const handlers = new Map();
  const commands = new Map();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
    registerCommand: (name: string, cmd: { description: string; handler: (args: string, ctx: unknown) => unknown }) =>
      commands.set(name, cmd),
  };
  piSudoAskpassAgent(pi as unknown as ExtensionAPI);
  return { handlers, commands };
}

function makeCtx(cwd: string) {
  const notes: Array<{ msg: string; level: string }> = [];
  return {
    notes,
    ctx: { cwd, ui: { notify: (msg: string, level: string) => notes.push({ msg, level }) } },
  };
}

test("index: session_start installs private shim, /sudo-status reports, shutdown cleans up", { skip }, () => {
  withFixture((fx) => {
    const pi = fakePi();
    assert.ok(pi.handlers.has("session_start"));
    assert.ok(pi.handlers.has("session_shutdown"));
    assert.ok(pi.commands.has("sudo-status"));
    const { notes, ctx } = makeCtx(fx.cwd);
    const start = pi.handlers.get("session_start")!;
    const shutdown = pi.handlers.get("session_shutdown")!;
    const status = pi.commands.get("sudo-status")!;

    start({ reason: "startup" }, ctx);
    const runtimeDir = process.env.PATH!.split(":")[0]!;
    assert.match(runtimeDir, /pi-sudo-/);
    assert.equal(statSync(runtimeDir).mode & 0o777, 0o700);
    for (const file of ["sudo", "askpass-helper"]) {
      assert.equal(statSync(join(runtimeDir, file)).mode & 0o777, 0o700);
      assert.match(readFileSync(join(runtimeDir, file), "utf8"), /^#!\/bin\/sh\n/);
    }
    assert.equal(notes.length, 0);

    status.handler("", ctx);
    const report = notes.at(-1)!.msg;
    assert.match(report, /^shim: active$/m);
    assert.match(report, /^breaker: closed$/m);
    assert.match(report, /^secret: env$/m);
    assert.match(report, /^fallback helper: ok$/m);
    assert.match(report, /^pass file: ok$/m);
    assert.match(report, /^guard: ok$/m);
    assert.match(report, /^headroom: 5$/m);
    assert.equal(notes.at(-1)!.level, "info");

    writeFileSync(join(runtimeDir, "breaker"), "");
    status.handler("", ctx);
    assert.match(notes.at(-1)!.msg, /^breaker: open$/m);
    assert.equal(notes.at(-1)!.level, "warning");
    status.handler("--reset", ctx);
    assert.equal(notes.at(-2)!.msg, "pi-sudo-askpass-agent: circuit breaker reset");
    assert.match(notes.at(-1)!.msg, /^breaker: closed$/m);
    assert.ok(!existsSync(join(runtimeDir, "breaker")));

    shutdown({ reason: "quit" }, ctx);
    assert.equal(process.env.PATH, "/usr/local/bin:/usr/bin:/bin");
    assert.ok(!existsSync(runtimeDir));

    status.handler("", ctx);
    assert.match(notes.at(-1)!.msg, /^shim: inactive$/m);
    status.handler("--reset", ctx);
    assert.equal(notes.at(-2)!.msg, "pi-sudo-askpass-agent: circuit breaker reset");
  });
});

test("index: project .pi/.env with the password key disables the shim with a warning", { skip }, () => {
  withFixture((fx) => {
    mkdirSync(join(fx.cwd, ".pi"));
    writeFileSync(join(fx.cwd, ".pi", ".env"), "PI_SUDO_ASKPASS_PASSWORD=zzz\n");
    const pi = fakePi();
    const { notes, ctx } = makeCtx(fx.cwd);
    const pathBefore = process.env.PATH;

    pi.handlers.get("session_start")!({ reason: "startup" }, ctx);
    assert.equal(process.env.PATH, pathBefore);
    assert.equal(notes.length, 1);
    assert.equal(notes[0]!.level, "warning");
    assert.match(notes[0]!.msg, /project \.pi\/\.env defines PI_SUDO_ASKPASS_PASSWORD/);

    pi.commands.get("sudo-status")!.handler("", ctx);
    assert.match(notes.at(-1)!.msg, /^shim: inactive$/m);
    assert.match(notes.at(-1)!.msg, /^reason: project \.pi\/\.env/m);
  });
});

test("index: loose ~/.pi/agent/.env permissions warn but keep the shim active", { skip }, () => {
  withFixture((fx) => {
    chmodSync(join(fx.home, ".pi", "agent", ".env"), 0o644);
    const pi = fakePi();
    const { notes, ctx } = makeCtx(fx.cwd);

    pi.handlers.get("session_start")!({ reason: "startup" }, ctx);
    assert.equal(notes.length, 1);
    assert.equal(notes[0]!.level, "warning");
    assert.match(notes[0]!.msg, /accessible by group\/other/);

    pi.commands.get("sudo-status")!.handler("", ctx);
    assert.match(notes.at(-1)!.msg, /^shim: active$/m);
    assert.match(notes.at(-1)!.msg, /^warnings:$/m);
    assert.match(notes.at(-1)!.msg, /chmod 600/);
  });
});

test("index: missing askpass files and empty password are reported without the secret", { skip }, () => {
  withFixture((fx) => {
    rmSync(join(fx.home, ".local", "bin", "sudo-faillock-guard"));
    rmSync(join(fx.home, ".local", "bin", "sudo-askpass-agent"));
    rmSync(join(fx.home, ".config", "sudo", "pass"));
    process.env.PI_SUDO_ASKPASS_PASSWORD = "";
    const pi = fakePi();
    const { notes, ctx } = makeCtx(fx.cwd);

    pi.handlers.get("session_start")!({ reason: "startup" }, ctx);
    pi.commands.get("sudo-status")!.handler("", ctx);
    const report = notes.at(-1)!.msg;
    assert.match(report, /^secret: empty$/m);
    assert.match(report, /^fallback helper: missing$/m);
    assert.match(report, /^pass file: missing$/m);
    assert.match(report, /^guard: missing or bad$/m);
    assert.match(report, /^headroom: unknown$/m);
  });
});

test("index: unset password is reported as fallback source", { skip }, () => {
  withFixture((fx) => {
    delete process.env.PI_SUDO_ASKPASS_PASSWORD;
    const pi = fakePi();
    const { notes, ctx } = makeCtx(fx.cwd);
    pi.handlers.get("session_start")!({ reason: "startup" }, ctx);
    pi.commands.get("sudo-status")!.handler("", ctx);
    assert.match(notes.at(-1)!.msg, /^secret: fallback$/m);
    assert.match(notes.at(-1)!.msg, /^fallback helper: ok$/m);
  });
});
