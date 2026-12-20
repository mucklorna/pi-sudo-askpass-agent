// Differential test: the shim ≡ classifySudoArgs (spec §6, plan requirement 2).
// For each vector: (a) class from classifySudoArgs; (b) the shim's actual branch
// (SUDO/GUARD stubs, env under control); (c) comparison. Skipped without a POSIX shell.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifySudoArgs, renderHelper, renderShim } from "../src/core.ts";

const SHELL = findShell();

function findShell(): string {
  const override = process.env.PI_TEST_SHELL;
  if (override) return existsSync(override) ? override : "";
  if (process.platform !== "win32") return existsSync("/bin/sh") ? "/bin/sh" : "";
  const found: string[] = [];
  try {
    const probe = spawnSync("where.exe", ["sh.exe"], { encoding: "utf8" });
    if (probe.status === 0)
      found.push(...(probe.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  } catch {
    // where.exe unavailable — fall back to typical paths
  }
  found.push(
    "C:/Program Files/Git/usr/bin/sh.exe",
    "C:/Program Files/Git/bin/sh.exe",
    "C:/Program Files/Git/usr/bin/bash.exe",
  );
  for (const p of found) if (p && existsSync(p)) return p;
  return "";
}

const toPosix = (p: string): string => p.replaceAll("\\", "/");

const skipWithoutShell = { skip: SHELL === "" && "POSIX shell not found" } as const;

// Stubs: sudo logs every argument on its own [arg] line; guard answers 3.
const SUDO_STUB = `#!/bin/sh
printf 'ARGS %s\\n' "$#" >> "$SHIM_SUDO_LOG"
for a in "$@"; do printf '[%s]\\n' "$a" >> "$SHIM_SUDO_LOG"; done
exit 0
`;
const GUARD_STUB = `#!/bin/sh
if [ "$1" = "--headroom" ]; then echo 3; fi
exit 0
`;
const ASKPASS_STUB = `#!/bin/sh
exit 0
`;

interface Fixture {
  dir: string;
  shim: string;
  log: string;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "pi-shim-parity-"));
  const runtime = join(dir, "rt");
  mkdirSync(runtime);
  const files: Array<[string, string]> = [
    ["sudo-stub.sh", SUDO_STUB],
    ["guard-stub.sh", GUARD_STUB],
    ["askpass-stub.sh", ASKPASS_STUB],
    ["fallback-stub.sh", ASKPASS_STUB],
    ["pass", "pass-content"],
  ];
  for (const [name, content] of files) {
    const path = join(dir, name);
    writeFileSync(path, content);
    // Linux enforces the executable bit when the shim execs a stub; Git Bash on Windows does not.
    if (name.endsWith(".sh")) chmodSync(path, 0o755);
  }
  const log = join(dir, "sudo.log");
  const shim = join(dir, "shim.sh");
  writeFileSync(
    shim,
    renderShim({
      sudoPath: toPosix(join(dir, "sudo-stub.sh")),
      guardPath: toPosix(join(dir, "guard-stub.sh")),
      askpassHelperPath: toPosix(join(dir, "askpass-stub.sh")),
      runtimeDir: toPosix(runtime),
      fallbackHelperPath: toPosix(join(dir, "fallback-stub.sh")),
      passFilePath: toPosix(join(dir, "pass")),
    }),
  );
  return { dir, shim, log };
}

function withFixture<T>(fn: (fx: Fixture) => T): T {
  const fx = makeFixture();
  try {
    return fn(fx);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
}

/** Actual shim outcome: the branch class, or null if sudo was never called (reject). */
function runShim(fx: Fixture, args: readonly string[], env?: Record<string, string | undefined>) {
  rmSync(fx.log, { force: true });
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, PI_SUDO_ASKPASS_PASSWORD: "sentinel", SHIM_SUDO_LOG: toPosix(fx.log), ...env }))
    if (v !== undefined) merged[k] = v;
  const r = spawnSync(SHELL, [fx.shim, ...args], { encoding: "utf8", env: merged });
  return { status: r.status, argv: readInvocation(fx.log) };
}

function readInvocation(logPath: string): string[] | null {
  if (!existsSync(logPath)) return null;
  const lines = readFileSync(logPath, "utf8").replace(/\r$/, "").split("\n").map((l) => l.replace(/\r$/, ""));
  const m = /^ARGS (\d+)$/.exec(lines[0] ?? "");
  if (!m) return [];
  const argc = Number(m[1]);
  return lines.slice(1, 1 + argc).map((l) => (l.startsWith("[") && l.endsWith("]") ? l.slice(1, -1) : l));
}

function sameArgs<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function shimClass(fx: Fixture, args: readonly string[]): "reject" | "auth" | "passthrough" {
  const { status, argv } = runShim(fx, args);
  if (argv === null) {
    assert.equal(status, 1, `reject must exit 1 (args=${JSON.stringify(args)})`);
    return "reject";
  }
  if (sameArgs(argv, ["-A", ...args])) return "auth";
  if (sameArgs(argv, [...args])) return "passthrough";
  assert.fail(`unexpected sudo call: ${JSON.stringify(argv)} for args=${JSON.stringify(args)}`);
}

const VECTORS: readonly (readonly string[])[] = [
  ["-n", "true"], ["-h"], ["-V"], ["--help"], ["--version"], ["--non-interactive", "-l"], ["-nV"],
  ["-n", "-S", "cmd"], ["-SE", "cmd"], ["-S", "cmd"], ["-E", "cmd"], ["--stdin"],
  ["--preserve-env=FOO", "cmd"], ["--preserve-env", "cmd"], ["-u", "root", "systemctl", "status"],
  ["-u", "root", "--", "-S", "x"], ["-p", "Password:", "-l"], ["-l"], ["-k"], ["-uroot", "cmd"],
  ["-v"], ["-"], ["--", "-S", "x"], ["cmd", "-S"], ["-nu", "root", "-n"], ["-hn"], ["-Xn"],
  ["-uS"], ["-S"], [], [""], ["-n", ""], ["--help=x"], ["--version=2"], ["--stdin=x"],
  ["--foo=bar", "cmd"], ["--helpfoo", "cmd"], ["-n", "-"], ["-u", "-S"], ["-C", "4", "-n"],
  ["-A", "-n"], ["-A"], ["-lS"], ["-nsE"], ["-E", "-n"], ["--", "-l"], ["-r0", "-n"], ["-t90", "cmd"],
];

test("shim ≡ classifySudoArgs: explicit vectors (§6)", skipWithoutShell, () => {
  withFixture((fx) => {
    for (const vec of VECTORS) {
      assert.equal(shimClass(fx, vec), classifySudoArgs(vec).kind, `vector ${JSON.stringify(vec)}`);
    }
  });
});

// Deterministic fuzz: the same LCG seed — the vector set is reproducible.
test("shim ≡ classifySudoArgs: 120-vector fuzz", skipWithoutShell, () => {
  const POOL = ["-n", "-S", "-E", "-h", "-V", "-u", "-p", "-C", "-c", "-a", "-l", "-v", "-k", "--",
                "-", "--stdin", "--preserve-env=LC_ALL", "--help", "--non-interactive", "--foo",
                "cmd", "ls", "root", "Password:", "-nS", "-SE", "-uS", "-t", "-r", ""];
  let seed = 20261220;
  const next = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000);
  withFixture((fx) => {
    for (let i = 0; i < 120; i++) {
      const len = 1 + Math.floor(next() * 4);
      const vec = Array.from({ length: len }, () => POOL[Math.floor(next() * POOL.length)]!);
      assert.equal(shimClass(fx, vec), classifySudoArgs(vec).kind, `fuzz #${i} ${JSON.stringify(vec)}`);
    }
  });
});

// §6.2: fallback preflight; §6.3 (rev.): HELPER is checked unconditionally before sudo.
test("shim: fallback preflight and a missing HELPER refuse before sudo", skipWithoutShell, () => {
  // env unset + fallback helper and pass present → auth reaches sudo
  withFixture((fx) => {
    const r = runShim(fx, ["-l"], { PI_SUDO_ASKPASS_PASSWORD: undefined });
    assert.deepEqual(r.argv, ["-A", "-l"]);
  });
  // fallback helper missing → refusal without calling sudo
  withFixture((fx) => {
    rmSync(join(fx.dir, "fallback-stub.sh"), { force: true });
    const r = runShim(fx, ["-l"], { PI_SUDO_ASKPASS_PASSWORD: undefined });
    assert.equal(r.status, 1);
    assert.equal(r.argv, null);
  });
  // pass file missing → refusal
  withFixture((fx) => {
    rmSync(join(fx.dir, "pass"), { force: true });
    const r = runShim(fx, ["-l"], { PI_SUDO_ASKPASS_PASSWORD: undefined });
    assert.equal(r.status, 1);
    assert.equal(r.argv, null);
  });
  // pass file empty ([ -s ]) → refusal
  withFixture((fx) => {
    writeFileSync(join(fx.dir, "pass"), "");
    const r = runShim(fx, ["-l"], { PI_SUDO_ASKPASS_PASSWORD: undefined });
    assert.equal(r.status, 1);
    assert.equal(r.argv, null);
  });
  // HELPER missing with env set → refusal before sudo (instead of a burned attempt)
  withFixture((fx) => {
    rmSync(join(fx.dir, "askpass-stub.sh"), { force: true });
    const r = runShim(fx, ["-l"]);
    assert.equal(r.status, 1);
    assert.equal(r.argv, null);
  });
});

// §7: atomic one-shot, strict once.<digits>.<digits> format, secret sources.
test("helper: one-shot, strict ONCE format and source selection", skipWithoutShell, () => {
  withFixture((fx) => {
    const runtime = toPosix(join(fx.dir, "rt"));
    const helper = toPosix(join(fx.dir, "helper.sh"));
    writeFileSync(
      helper,
      renderHelper({ runtimeDir: runtime, fallbackHelperPath: toPosix(join(fx.dir, "fallback-stub.sh")) }),
    );
    const run = (once: string | undefined, password: string | undefined) => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
      delete env.PI_SUDO_ASKPASS_PASSWORD;
      delete env.PI_SUDO_ASKPASS_ONCE;
      if (once !== undefined) env.PI_SUDO_ASKPASS_ONCE = once;
      if (password !== undefined) env.PI_SUDO_ASKPASS_PASSWORD = password;
      const r = spawnSync(SHELL, [helper], { encoding: "utf8", env });
      return { status: r.status, stdout: r.stdout };
    };

    // valid ONCE: the secret goes to stdout, the marker is created
    assert.deepEqual(run("once.123.456", "pw"), { status: 0, stdout: "pw\n" });
    assert.ok(existsSync(join(fx.dir, "rt", "once.123.456")));
    // repeated call with the same ONCE: refusal with empty stdout
    assert.deepEqual(run("once.123.456", "pw"), { status: 1, stdout: "" });
    // malformed/invalid ONCE values are rejected
    for (const bad of [undefined, "", "once.1x.2", "once.1.2y", "once.1.2.3", "once..2", "../evil", "once.1."])
      assert.equal(run(bad, "pw").status, 1, `ONCE=${String(bad)}`);
    // empty env — refusal without fallback
    assert.deepEqual(run("once.7.7", ""), { status: 1, stdout: "" });
  });
});
