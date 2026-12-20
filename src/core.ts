/** Prepends dir to PATH, dropping any earlier occurrences of dir. */
export function prependPath(pathEnv: string | undefined, dir: string): string {
  const rest = splitPath(pathEnv).filter((entry) => entry !== dir);
  return [dir, ...rest].join(":");
}

/** Removes all occurrences of dir from PATH; empty result → undefined (delete the variable). */
export function removePathEntry(pathEnv: string | undefined, dir: string): string | undefined {
  const result = splitPath(pathEnv).filter((entry) => entry !== dir).join(":");
  return result === "" ? undefined : result;
}

const PASSWORD_KEY_PATTERN = /^[ \t]*(?:export[ \t]+)?PI_SUDO_ASKPASS_PASSWORD[ \t]*=/m;

/** Whether .env content assigns PI_SUDO_ASKPASS_PASSWORD (the value is never read). */
export function projectEnvHasPasswordKey(content: string): boolean {
  return PASSWORD_KEY_PATTERN.test(content);
}

// Parsing per spec §6: sudo options are scanned up to `--` or the first non-option token.
// Single source of lists: both classifySudoArgs and renderShim build shell cases from here.
const SUDO_VALUE_SHORT = new Set("ugpCDrtUTRca");
const SUDO_REJECT_SHORT = new Set(["S", "E"]);
const SUDO_REJECT_LONG = new Set(["stdin", "preserve-env"]);
const SUDO_PASSTHROUGH_LONG = new Set(["non-interactive", "help", "version"]);
const SUDO_PASSTHROUGH_SHORT = new Set("nhV");

/**
 * Classifies sudo arguments: reject — password/environment options (-S, -E, --stdin,
 * --preserve-env, or any S/E character in a bundle); passthrough — the call needs no askpass
 * (-n, -h, -V and long forms; a bundle only if all characters are n/h/V); auth — everything
 * else. Option values are consumed, so `sudo -u root -- -S x` is auth.
 * reject reason is a short string without the secret (for --x=y the name without the value).
 */
export function classifySudoArgs(
  args: readonly string[],
): { kind: "reject" | "passthrough" | "auth"; reason?: string } {
  let passthrough = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--" || !token.startsWith("-") || token.length < 2) break;
    if (token.startsWith("--")) {
      const name = token.slice(2).split("=")[0]!;
      if (SUDO_REJECT_LONG.has(name)) return { kind: "reject", reason: `--${name} is not supported` };
      if (SUDO_PASSTHROUGH_LONG.has(name)) passthrough = true;
      continue;
    }
    const bundle = token.slice(1);
    let purePassthrough = true;
    for (let j = 0; j < bundle.length; j++) {
      const ch = bundle[j]!;
      if (SUDO_REJECT_SHORT.has(ch)) return { kind: "reject", reason: `${token} is not supported` };
      if (SUDO_PASSTHROUGH_SHORT.has(ch)) continue;
      purePassthrough = false;
      if (SUDO_VALUE_SHORT.has(ch)) {
        if (j === bundle.length - 1) i++; // value is the next token
        break; // otherwise the rest of the bundle is the value
      }
    }
    if (purePassthrough) passthrough = true;
  }
  return passthrough ? { kind: "passthrough" } : { kind: "auth" };
}

/** Secret source: non-empty PI_SUDO_ASKPASS_PASSWORD → env, empty → empty (error, no fallback), unset → fallback. */
export function classifySecretSource(password: string | undefined): "env" | "empty" | "fallback" {
  if (password === undefined) return "fallback";
  return password === "" ? "empty" : "env";
}

/** Minimal stat fields needed for the fallback helper, guard and pass file checks. */
export interface FileStat {
  isFile: boolean;
  mode: number;
  uid: number;
  size: number;
}

/** Executable file of the current user without group/other write: fallback helper or guard. */
export function userExecutableOk(s: FileStat | null, currentUid: number): boolean {
  return (
    s !== null &&
    s.isFile &&
    (s.mode & 0o111) !== 0 &&
    (s.mode & 0o022) === 0 &&
    s.uid === currentUid
  );
}

/** Pass file is safe: regular file, non-empty, mode exactly 0o600 or 0o400. */
export function passFileOk(s: FileStat | null): boolean {
  return s !== null && s.isFile && s.size > 0 && (s.mode === 0o600 || s.mode === 0o400);
}

/**
 * First usable absolute candidate of the real sudo: regular file, owned by root (uid 0),
 * not group/other-writable, executable by someone (a setuid bit does not hurt). Otherwise
 * null (Linux without sudo is a normal no-op, the shim is not installed). Permissions are
 * checked via mode bits only; candidate absoluteness and symlink protection (realpath outside
 * the runtime directory) are the caller's responsibility.
 */
export function resolveRealSudo(
  candidates: readonly string[],
  stat: (p: string) => FileStat | null,
): string | null {
  for (const candidate of candidates) {
    const s = stat(candidate);
    if (
      s !== null &&
      s.isFile &&
      s.uid === 0 &&
      (s.mode & 0o022) === 0 &&
      (s.mode & 0o111) !== 0
    ) {
      return candidate;
    }
  }
  return null;
}

function splitPath(pathEnv: string | undefined): string[] {
  return (pathEnv ?? "").split(":").filter((entry) => entry !== "");
}

/** Shell literal in single quotes: `'` → `'\''`. */
function shQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** POSIX case patterns for long passthrough options: `--help|--help=*`. */
function longPassthroughPatterns(names: Iterable<string>): string {
  return [...names].flatMap((n) => [`--${n}`, `--${n}=*`]).join("|");
}

/** Ready case branches for reject options: each with its own value-free message. */
function rejectLongCases(names: Iterable<string>): string {
  return [...names]
    .map((n) => `--${n}|--${n}=*)\n      echo "pi-sudo: --${n} is not supported" >&2\n      exit 1 ;;`)
    .join("\n    ");
}

/** POSIX case character class for short flags: `[nhV]`. */
function shortCaseClass(chars: Iterable<string>): string {
  return `[${[...chars].join("")}]`;
}

/** Shared header of generated `/bin/sh` scripts. */
function scriptHeader(kind: string, generator: string): string {
  return `#!/bin/sh\n# pi-sudo-askpass-agent ${kind}. Generated by ${generator}, do not edit.\n`;
}

const EMPTY_PASSWORD_MESSAGE =
  "pi-sudo: PI_SUDO_ASKPASS_PASSWORD is set but empty; unset it to use the fallback helper";

/**
 * Text of the `/bin/sh` `sudo` shim with baked-in absolute paths. Option parsing mirrors
 * classifySudoArgs; passthrough `-n`/help/version — exec the real sudo; auth branch:
 * breaker → secret preflight (when env is unset — fallback readiness: `[ -x` helper,
 * `[ -s` pass) → askpass helper executability → guard → sudo -A as a child process →
 * breaker on headroom drop. Full permission checks (owner, mode, directory) live behind the
 * shim: the fallback helper (fail-closed) and node-side preflight (userExecutableOk/passFileOk).
 * The secret is never rendered: the script reads PI_SUDO_ASKPASS_PASSWORD at call time.
 */
export function renderShim(p: {
  sudoPath: string;
  guardPath: string;
  askpassHelperPath: string;
  runtimeDir: string;
  fallbackHelperPath: string;
  passFilePath: string;
}): string {
  return `${scriptHeader("shim", "renderShim")}SUDO=${shQuote(p.sudoPath)}
GUARD=${shQuote(p.guardPath)}
HELPER=${shQuote(p.askpassHelperPath)}
RUNTIME=${shQuote(p.runtimeDir)}
FALLBACK=${shQuote(p.fallbackHelperPath)}
PASS=${shQuote(p.passFilePath)}

# Parse options up to -- or the first non-option token (classifySudoArgs semantics).
passthrough=0
skip=0
for arg in "$@"; do
  if [ "$skip" -eq 1 ]; then skip=0; continue; fi
  case "$arg" in
    [!-]*) break ;;
    "") break ;;
    --) break ;;
    ${rejectLongCases(SUDO_REJECT_LONG)}
    ${longPassthroughPatterns(SUDO_PASSTHROUGH_LONG)})
      passthrough=1 ;;
    --*) ;;
    -?*)
      rest=\${arg#-}
      pure=1
      while [ -n "$rest" ]; do
        ch=\${rest%"\${rest#?}"}
        rest=\${rest#?}
        case "$ch" in
          ${shortCaseClass(SUDO_REJECT_SHORT)})
            echo "pi-sudo: $arg is not supported" >&2
            exit 1 ;;
          ${shortCaseClass(SUDO_PASSTHROUGH_SHORT)}) ;;
          ${shortCaseClass(SUDO_VALUE_SHORT)})
            pure=0
            if [ -z "$rest" ]; then skip=1; fi
            rest="" ;;
          *) pure=0 ;;
        esac
      done
      if [ "$pure" -eq 1 ]; then passthrough=1; fi ;;
    *) break ;;
  esac
done

# Passthrough: no attempt is spent, no breaker needed.
if [ "$passthrough" -eq 1 ]; then
  exec "$SUDO" "$@"
fi

# Circuit breaker: a failed attempt already happened in this session.
if [ -e "$RUNTIME/breaker" ]; then
  echo "sudo authentication failed; fix password, then /sudo-status --reset" >&2
  exit 1
fi

# Secret preflight: empty variable — refuse without fallback; unset — fallback readiness
# ([ -x ] fallback helper and [ -s ] pass file; permissions are checked by the helper and node-side).
if [ -n "\${PI_SUDO_ASKPASS_PASSWORD+set}" ]; then
  if [ -z "$PI_SUDO_ASKPASS_PASSWORD" ]; then
    echo "${EMPTY_PASSWORD_MESSAGE}" >&2
    exit 1
  fi
elif [ ! -x "$FALLBACK" ] || [ ! -s "$PASS" ]; then
  echo "pi-sudo: PI_SUDO_ASKPASS_PASSWORD is not set and the fallback is not ready (askpass helper + ~/.config/sudo/pass); run ~/.local/bin/sudo-pass-set" >&2
  exit 1
fi

# The askpass helper must be executable for any secret source — otherwise sudo would
# burn an attempt on an unresponsive askpass.
if [ ! -x "$HELPER" ]; then
  echo "pi-sudo: askpass helper is missing or not executable; reinstall the pi-sudo-askpass-agent runtime" >&2
  exit 1
fi

# Guard: fail-closed; guard permissions are checked node-side (§6.3 rev.), the guard prints why.
if [ ! -x "$GUARD" ]; then
  echo "pi-sudo: sudo-faillock-guard is missing or not executable; install sudo-askpass-agent" >&2
  exit 1
fi
"$GUARD" --min 3 || exit 1

headroom() {
  case "$1" in ""|*[!0-9]*) echo unknown ;; *) echo "$1" ;; esac
}
before=$(headroom "$("$GUARD" --headroom)")
ONCE="once.$$.$(date +%s)"
export SUDO_ASKPASS="$HELPER"
export PI_SUDO_ASKPASS_ONCE="$ONCE"

"$SUDO" -A "$@"
rc=$?

after=$(headroom "$("$GUARD" --headroom)")
if [ "$before" != unknown ] && [ "$after" != unknown ] && [ "$after" -lt "$before" ]; then
  : > "$RUNTIME/breaker"
  echo "sudo authentication failed; fix password, then /sudo-status --reset" >&2
fi

exit $rc
`;
}

/**
 * Text of the `/bin/sh` askpass helper (SUDO_ASKPASS for the shim): answers exactly one
 * password prompt per sudo call — atomic one-shot via mkdir. Secret source: non-empty
 * PI_SUDO_ASKPASS_PASSWORD from the environment (to stdout), empty — refuse without
 * fallback, unset — exec the fallback helper. The secret is never stored or printed to stderr.
 */
export function renderHelper(p: { runtimeDir: string; fallbackHelperPath: string }): string {
  return `${scriptHeader("askpass helper", "renderHelper")}RUNTIME=${shQuote(p.runtimeDir)}
FALLBACK_HELPER=${shQuote(p.fallbackHelperPath)}

ONCE="\${PI_SUDO_ASKPASS_ONCE:-}"
case "$ONCE" in
  once.*.*) ;;
  *) exit 1 ;;
esac
# Strict once.<digits>.<digits>: the * glob would accept non-digits and extra dots.
once_pid=\${ONCE#once.}
once_pid=\${once_pid%%.*}
once_time=\${ONCE#once."$once_pid".}
case "$once_pid" in ""|*[!0-9]*) exit 1 ;; esac
case "$once_time" in ""|*[!0-9]*) exit 1 ;; esac

# Atomic one-shot: the directory exists — the prompt was already answered (sudo retries on a wrong password).
if ! mkdir "$RUNTIME/$ONCE" 2>/dev/null; then
  echo "pi-sudo: password already provided for this sudo call" >&2
  exit 1
fi

if [ -n "\${PI_SUDO_ASKPASS_PASSWORD+set}" ]; then
  if [ -z "$PI_SUDO_ASKPASS_PASSWORD" ]; then
    echo "${EMPTY_PASSWORD_MESSAGE}" >&2
    exit 1
  fi
  printf '%s\\n' "$PI_SUDO_ASKPASS_PASSWORD"
else
  exec "$FALLBACK_HELPER"
fi
`;
}

/** Package state for `/sudo-status`; there is no secret value in the type by design. */
export interface SudoStatusReport {
  shimActive: boolean;
  /** Why the shim is inactive, or "". */
  reason: string;
  breakerOpen: boolean;
  /** Secret source category (classifySecretSource vocabulary). */
  secretSource: "env" | "empty" | "fallback";
  fallbackHelperOk: boolean;
  passFileOk: boolean;
  guardOk: boolean;
  /** A number or "unknown" (counter unavailable / guard fail-open). */
  headroom: string;
  warnings: readonly string[];
}

/** `/sudo-status` report text: categories and warnings only, never the secret value. */
export function formatSudoStatus(r: SudoStatusReport): string {
  const lines = [`shim: ${r.shimActive ? "active" : "inactive"}`];
  if (r.reason !== "") lines.push(`reason: ${r.reason}`);
  lines.push(
    `breaker: ${r.breakerOpen ? "open" : "closed"}`,
    `secret: ${r.secretSource}`,
    `fallback helper: ${r.fallbackHelperOk ? "ok" : "missing"}`,
    `pass file: ${r.passFileOk ? "ok" : "missing"}`,
    `guard: ${r.guardOk ? "ok" : "missing or bad"}`,
    `headroom: ${r.headroom}`,
  );
  if (r.warnings.length > 0) {
    lines.push("warnings:", ...r.warnings.map((w) => `- ${w}`));
  }
  return lines.join("\n");
}
