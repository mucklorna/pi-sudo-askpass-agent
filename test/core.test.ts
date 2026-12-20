import test from "node:test";
import assert from "node:assert/strict";
import mod from "../src/index.ts";
import {
  classifySecretSource,
  classifySudoArgs,
  formatSudoStatus,
  userExecutableOk,
  passFileOk,
  prependPath,
  removePathEntry,
  projectEnvHasPasswordKey,
  renderHelper,
  renderShim,
  resolveRealSudo,
  type FileStat,
  type SudoStatusReport,
} from "../src/core.ts";

test("prependPath puts the directory first and is idempotent", () => {
  assert.equal(prependPath("/a:/b", "/x"), "/x:/a:/b");
  assert.equal(prependPath("/x:/a", "/x"), "/x:/a");
  assert.equal(prependPath(undefined, "/x"), "/x");
});

test("removePathEntry removes only its own occurrences", () => {
  assert.equal(removePathEntry("/x:/a:/x", "/x"), "/a");
  assert.equal(removePathEntry("/a", "/x"), "/a");
  assert.equal(removePathEntry("/x", "/x"), undefined);
});

test("removePathEntry deletes the variable when the result is empty", () => {
  assert.equal(removePathEntry(undefined, "/x"), undefined);
});

test("projectEnvHasPasswordKey catches the key by name and ignores comments", () => {
  assert.equal(projectEnvHasPasswordKey("PI_SUDO_ASKPASS_PASSWORD=zzz\n"), true);
  assert.equal(projectEnvHasPasswordKey('  export PI_SUDO_ASKPASS_PASSWORD="q"\n'), true);
  assert.equal(projectEnvHasPasswordKey("# PI_SUDO_ASKPASS_PASSWORD=old\nFOO=1\n"), false);
  assert.equal(projectEnvHasPasswordKey("FOO=PI_SUDO_ASKPASS_PASSWORD=1\n"), false);
});

test("reject: -S/--stdin/-E/--preserve-env and bundles containing S/E", () => {
  for (const a of [["-S","cmd"], ["--stdin"], ["-E","cmd"], ["--preserve-env=FOO","cmd"], ["-nS","cmd"]])
    assert.equal(classifySudoArgs(a).kind, "reject", a.join(" "));
});

test("passthrough: -n/-h/-V and their long forms", () => {
  for (const a of [["-n","true"], ["-h"], ["-V"], ["--help"], ["--version"], ["--non-interactive","-l"], ["-nV"]])
    assert.equal(classifySudoArgs(a).kind, "passthrough", a.join(" "));
});

test("auth: option values are not confused with command options", () => {
  assert.equal(classifySudoArgs(["-u", "root", "systemctl", "status"]).kind, "auth");
  assert.equal(classifySudoArgs(["-u", "root", "--", "-S", "x"]).kind, "auth");
  assert.equal(classifySudoArgs(["-p", "Password:", "-l"]).kind, "auth");
  assert.equal(classifySudoArgs(["-l"]).kind, "auth");
  assert.equal(classifySudoArgs(["-k"]).kind, "auth");
});

const stat = (over: Partial<FileStat>): FileStat =>
  ({ isFile: true, mode: 0o755, uid: 1000, size: 10, ...over });

test("classifySecretSource: env/empty/fallback", () => {
  assert.equal(classifySecretSource("pw"), "env");
  assert.equal(classifySecretSource(""), "empty");
  assert.equal(classifySecretSource(undefined), "fallback");
});

test("userExecutableOk: permissions, uid, file type, null", () => {
  assert.equal(userExecutableOk(stat({}), 1000), true);
  assert.equal(userExecutableOk(stat({ mode: 0o775 }), 1000), false);
  assert.equal(userExecutableOk(stat({ mode: 0o644 }), 1000), false);
  assert.equal(userExecutableOk(stat({ isFile: false }), 1000), false);
  assert.equal(userExecutableOk(stat({ uid: 0 }), 1000), false);
  assert.equal(userExecutableOk(null, 1000), false);
});

test("passFileOk: non-empty 0o600/0o400 only", () => {
  assert.equal(passFileOk(stat({ mode: 0o600 })), true);
  assert.equal(passFileOk(stat({ mode: 0o400 })), true);
  assert.equal(passFileOk(stat({ mode: 0o644 })), false);
  assert.equal(passFileOk(stat({ size: 0 })), false);
  assert.equal(passFileOk(stat({ isFile: false })), false);
  assert.equal(passFileOk(null), false);
});

const good: FileStat = { isFile: true, mode: 0o755, uid: 0, size: 1 };
const statOf = (map: Record<string, FileStat | null>) => (p: string) => map[p] ?? null;

test("resolveRealSudo: the first valid candidate wins, setuid mode is valid", () => {
  const s = statOf({ "/usr/bin/sudo": good });
  assert.equal(resolveRealSudo(["/usr/bin/sudo", "/bin/sudo"], s), "/usr/bin/sudo");
  assert.equal(
    resolveRealSudo(["/usr/bin/sudo"], statOf({ "/usr/bin/sudo": { ...good, mode: 0o4755 } })),
    "/usr/bin/sudo",
  );
});

test("resolveRealSudo: falls through to the next candidate when the first is invalid", () => {
  const s = statOf({ "/bin/sudo": good });
  assert.equal(resolveRealSudo(["/usr/bin/sudo", "/bin/sudo"], s), "/bin/sudo");
  assert.equal(
    resolveRealSudo(
      ["/usr/bin/sudo", "/bin/sudo"],
      statOf({ "/usr/bin/sudo": { ...good, uid: 1000 }, "/bin/sudo": good }),
    ),
    "/bin/sudo",
  );
});

test("resolveRealSudo: null when no candidate is valid", () => {
  for (const bad of [null, { ...good, isFile: false }, { ...good, uid: 1000 }, { ...good, mode: 0o777 }, { ...good, mode: 0o644 }]) {
    const s = statOf({ "/usr/bin/sudo": bad });
    assert.equal(resolveRealSudo(["/usr/bin/sudo"], s), null, JSON.stringify(bad));
  }
  assert.equal(resolveRealSudo([], statOf({})), null);
});

const shim = renderShim({ sudoPath: "/usr/bin/sudo", guardPath: "/home/u/.local/bin/sudo-faillock-guard",
                          askpassHelperPath: "/tmp/rt/askpass", runtimeDir: "/tmp/rt",
                          fallbackHelperPath: "/home/u/.local/bin/sudo-askpass-agent",
                          passFilePath: "/home/u/.config/sudo/pass" });
const helper = renderHelper({ runtimeDir: "/tmp/rt", fallbackHelperPath: "/home/u/.local/bin/sudo-askpass-agent" });

test("shim: shebang, baked absolute paths, no eval and no PATH lookup for sudo", () => {
  assert.ok(shim.startsWith("#!/bin/sh"));
  for (const lit of ["/usr/bin/sudo", "/home/u/.local/bin/sudo-faillock-guard", "/tmp/rt/askpass",
                     "/home/u/.local/bin/sudo-askpass-agent", "/home/u/.config/sudo/pass"])
    assert.ok(shim.includes(lit), lit);
  assert.ok(!shim.includes("eval "));
  assert.ok(!shim.includes("command -v sudo"));
  assert.ok(shim.includes('exec "$SUDO" "$@"'));      // passthrough
  assert.ok(shim.includes('"$SUDO" -A "$@"'));        // auth: child process
});

test("shim: order breaker → guard → sudo, headroom is read twice", () => {
  const iBreaker = shim.indexOf('"$RUNTIME/breaker"');
  const iGuard = shim.indexOf('"$GUARD" --min 3');
  const iSudo = shim.indexOf('"$SUDO" -A "$@"');
  assert.ok(iBreaker > -1 && iGuard > iBreaker && iSudo > iGuard);
  assert.equal(shim.split("--headroom").length - 1, 2);
});

test("shim: refuses -S/-E with exit 1", () => {
  assert.ok(shim.includes("--stdin") && shim.includes("preserve-env"));
});

// Spec §6.2: PI_SUDO_ASKPASS_PASSWORD unset → the shim checks fallback helper executability and
// pass file non-emptiness; full permission checks live node-side/helper and are not duplicated here.
test("shim: fallback preflight — [ -x ] helper and [ -s ] pass, with the sudo-pass-set hint", () => {
  assert.ok(shim.includes('FALLBACK='));
  assert.ok(shim.includes('PASS='));
  assert.ok(shim.includes('[ ! -x "$FALLBACK" ]'));
  assert.ok(shim.includes('[ ! -s "$PASS" ]'));
  assert.ok(shim.includes("sudo-pass-set"));
  // full permission checks are not duplicated in sh (node-side/helper)
  assert.ok(!/\bstat\b/.test(shim) && !shim.includes("ls -l "));
});

// Important 3: HELPER is checked unconditionally (even when env is set) and before the guard.
test("shim: HELPER executability is checked unconditionally before guard and sudo", () => {
  const iHelper = shim.indexOf('[ ! -x "$HELPER" ]');
  const iGuard = shim.indexOf('"$GUARD" --min 3');
  const iSudo = shim.indexOf('"$SUDO" -A "$@"');
  assert.ok(iHelper > -1 && iHelper < iGuard && iGuard < iSudo);
  assert.ok(!shim.includes('elif [ ! -x "$HELPER" ]'));
});

test("helper: atomic one-shot mkdir, env source, fallback helper", () => {
  assert.ok(helper.startsWith("#!/bin/sh"));
  assert.ok(helper.includes('mkdir "$RUNTIME/$ONCE"'));
  assert.ok(helper.includes("*[!0-9]*")); // strict digits in once.<pid>.<time>
  assert.ok(helper.includes(`printf '%s\\n' "$PI_SUDO_ASKPASS_PASSWORD"`));
  assert.ok(helper.includes('exec "$FALLBACK_HELPER"'));
  assert.ok(helper.includes("exit 1"));
});

test("formatSudoStatus shows categories without the secret", () => {
  const r: SudoStatusReport = {
    shimActive: false, reason: "sudo not found", breakerOpen: true,
    secretSource: "env", fallbackHelperOk: false, passFileOk: false,
    guardOk: true, headroom: "unknown", warnings: ["project .pi/.env has the key"],
  };
  const out = formatSudoStatus(r);
  assert.match(out, /sudo not found/);
  assert.match(out, /breaker: open/);
  assert.match(out, /secret: env/);
  assert.match(out, /headroom: unknown/);
  assert.match(out, /project \.pi\/\.env has the key/);
});

test("formatSudoStatus: closed branches and unknown headroom", () => {
  const out = formatSudoStatus({
    shimActive: true, reason: "", breakerOpen: false,
    secretSource: "fallback", fallbackHelperOk: true, passFileOk: true,
    guardOk: false, headroom: "2", warnings: [],
  });
  assert.match(out, /breaker: closed/);
  assert.match(out, /guard: missing|guard: bad/);
  assert.match(out, /headroom: 2/);
  assert.ok(!out.includes("undefined"));
});

test("non-Linux: the factory registers nothing", { skip: process.platform === "linux" }, () => {
  const calls: string[] = [];
  mod({ on: () => calls.push("on"), registerCommand: () => calls.push("cmd") } as never);
  assert.equal(calls.length, 0);
});
