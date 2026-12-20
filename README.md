# pi-sudo-askpass-agent

[![pi.dev package](https://img.shields.io/badge/pi.dev-package-6f42c1)](https://pi.dev/packages/pi-sudo-askpass-agent)
[![npm version](https://img.shields.io/npm/v/pi-sudo-askpass-agent?color=cb3837&logo=npm&logoColor=white)](https://www.npmjs.com/package/pi-sudo-askpass-agent)
[![npm downloads](https://img.shields.io/npm/dm/pi-sudo-askpass-agent?color=cb3837)](https://www.npmjs.com/package/pi-sudo-askpass-agent)
[![status](https://img.shields.io/badge/status-beta-yellow)](#status-and-limitations)
[![CI](https://github.com/mucklorna/pi-sudo-askpass-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/mucklorna/pi-sudo-askpass-agent/actions/workflows/ci.yml)
[![tests](https://img.shields.io/badge/tests-31-brightgreen)](#development-and-testing)
[![coverage](https://img.shields.io/badge/coverage-96%25-brightgreen)](#development-and-testing)
[![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![zero prompt footprint](https://img.shields.io/badge/prompt%20footprint-zero-blueviolet)](#why-this-exists)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![security policy](https://img.shields.io/badge/security-policy-blue)](SECURITY.md)
[![conventional commits](https://img.shields.io/badge/commits-conventional-blue)](https://www.conventionalcommits.org/)
[![node](https://img.shields.io/badge/node-%3E%3D22.19-3c873a?logo=nodedotjs&logoColor=white)](#requirements)
[![platform](https://img.shields.io/badge/platform-Linux-fcc624?logo=linux&logoColor=black)](#requirements)
[![stack](https://img.shields.io/badge/stack-TypeScript%20%2B%20POSIX%20sh-3178c6?logo=typescript&logoColor=white)](#how-it-works)
[![companion](https://img.shields.io/badge/companion-pi--env--loader-0a7ea4)](https://pi.dev/packages/pi-env-loader)

**Passwordless `sudo` for pi.dev agent sessions on Linux — with zero prompt footprint.**

This pi package lets the agent run `sudo` without ever asking the user for a password, while
adding **nothing** to the system prompt or the tool list: no custom tools, no
`before_agent_start` hook, no `promptGuidelines`. The agent just runs `sudo ...` and it works.

It is a thin, defensive wrapper around the real `sudo` and the `sudo-askpass-agent`:
a per-session `PATH` shim that supplies
the password through `SUDO_ASKPASS`, guards against locking yourself out with `pam_faillock`,
and keeps the secret out of arguments, logs and files.

> **Strongly recommended companion: [`pi-env-loader`](https://pi.dev/packages/pi-env-loader).**
> This package does not read `.env` files itself. Install
> [`pi-env-loader`](https://github.com/mucklorna/pi-env-loader)
> ([npm](https://www.npmjs.com/package/pi-env-loader),
> [pi.dev](https://pi.dev/packages/pi-env-loader)) to load
> `PI_SUDO_ASKPASS_PASSWORD` from `~/.pi/agent/.env` (mode `600`) into pi's environment,
> scoped to the session:
>
> ```sh
> pi install npm:pi-env-loader
> # or: pi install git:github.com/mucklorna/pi-env-loader
> ```
>
> Without `pi-env-loader` you can still export `PI_SUDO_ASKPASS_PASSWORD` manually before
> starting pi.

> **Platform:** Linux only. On Windows and macOS the extension is a complete no-op.

---

## Table of contents

- [Why this exists](#why-this-exists)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [Verify it works](#verify-it-works)
- [`/sudo-status`](#sudo-status)
- [Password rotation](#password-rotation)
- [Security model and limitations](#security-model-and-limitations)
- [Development and testing](#development-and-testing)
- [Project layout](#project-layout)
- [Status and limitations](#status-and-limitations)
- [Contributing and security](#contributing-and-security)
- [License](#license)

---

## Why this exists

Giving an AI agent root access is risky if you do it naively. This package aims to make it
boring and bounded:

- **No prompt pollution.** No tool, no system-prompt section, no guidance text — the model's
  context stays exactly as it was.
- **One password, one place.** The secret comes from `PI_SUDO_ASKPASS_PASSWORD`, populated by
  [`pi-env-loader`](https://pi.dev/packages/pi-env-loader) from `~/.pi/agent/.env` (mode
  `600`).
- **One try, not three.** The askpass helper answers exactly one password prompt per `sudo`
  call (atomic one-shot marker). A wrong password costs a single `pam_faillock` entry instead
  of three.
- **Guard before attempt.** `sudo-faillock-guard --min 3` runs before every authentication
  attempt; if there is no headroom left, `sudo` is never started.
- **Automatic stop.** If the faillock headroom drops after a `sudo` call, a per-session
  circuit breaker trips and blocks further authentication attempts until you reset it.
- **Clean cleanup.** Each session gets its own private runtime directory (`0700`), removed on
  shutdown together with its `PATH` entry.

## How it works

```text
~/.pi/agent/.env (600) ──pi-env-loader──► process.env.PI_SUDO_ASKPASS_PASSWORD
                                                     │
pi session_start (Linux only)                        │
  mkdtemp 0700: <runtime>/sudo + <runtime>/askpass-helper
  prepend <runtime> to process.env.PATH ─────────────┘
        │
bash tool / pi.exec / MCP / subagents: `sudo ...`
        ▼
<runtime>/sudo shim
  1. parse options        reject -S/-E, pass through -n/-h/-V, otherwise auth path
  2. circuit breaker      refuse if <runtime>/breaker exists
  3. secret preflight     env set & non-empty → ok
                          env set & empty     → error, no fallback
                          env not set         → fallback helper + pass file must be ready
  4. helper check         askpass helper must be executable
  5. guard                sudo-faillock-guard --min 3 (fail-closed if absent)
  6. headroom before      before=$(... --headroom)
  7. run sudo             SUDO_ASKPASS=<runtime>/askpass-helper
                          PI_SUDO_ASKPASS_ONCE=once.<pid>.<time>
                          "$REAL_SUDO" -A "$@"
  8. headroom after       if after < before → create <runtime>/breaker
        ▼
real sudo calls the askpass helper (one shot)
        ├─ PI_SUDO_ASKPASS_PASSWORD non-empty → prints it to stdout
        ├─ PI_SUDO_ASKPASS_PASSWORD empty     → error, exit 1 (no fallback)
        └─ PI_SUDO_ASKPASS_PASSWORD unset     → exec ~/.local/bin/sudo-askpass-agent
        ▼
PAM / pam_faillock → command runs
```

Everything the shim calls is baked in as an absolute path at render time; the shim never
searches `PATH` for `sudo` and never runs `eval`. The secret itself is never rendered into a
script or written to disk — the scripts read it from the environment at call time.

### Option classification

Only options before `--` or the first non-option argument are inspected. Options that take a
value (`-u`, `-g`, `-p`, `-C`, `-D`, `-r`, `-t`, `-U`, `-T`, `-R`, `-c`, `-a`) swallow their
argument, so a command's arguments are never mistaken for `sudo` options. Short bundles are
parsed per character with getopt semantics: `-uS` means `-u S` (auth path), not `-u` plus a
rejected `-S`.

| Options | Behavior |
| --- | --- |
| `-S`, `--stdin`, `-E`, `--preserve-env`, `--preserve-env=...` | **Rejected** (exit 1): no stdin passwords, no environment passthrough |
| `-n`, `--non-interactive`, `-h`, `--help`, `-V`, `--version` | **Passed through** to real `sudo` without guard or askpass |
| Everything else (`-v`, `-k`, `-l`, `-i`, `-s`, commands) | **Auth path**: breaker → preflight → guard → askpass |

`-h` without a value means help. The `-h host` (remote host) form is **not supported**.

### Circuit breaker

If `before` and `after` are both numbers and `after < before`, the shim writes
`<runtime>/breaker` and warns on stderr. Further auth calls fail fast with:

```text
sudo authentication failed; fix password, then /sudo-status --reset
```

Pass-through commands (`-n`, `--help`, `--version`) keep working. Reset with
`/sudo-status --reset` or a fresh `/reload`.

## Requirements

- **Linux** (the extension is a no-op elsewhere).
- **Node.js ≥ 22.19** (native TypeScript type stripping; no build step).
- **pi.dev** with package support (`pi install`).
- **`sudo-askpass-agent`** installed for your user:
  - `~/.local/bin/sudo-faillock-guard` — required for every auth call (fail-closed);
  - `~/.local/bin/sudo-askpass-agent` — fallback askpass helper;
  - `~/.config/sudo/pass` — fallback pass file (mode `600` or `400`, non-empty).
- **`pi-env-loader`** (strongly recommended):
  [`pi.dev`](https://pi.dev/packages/pi-env-loader) ·
  [`npm`](https://www.npmjs.com/package/pi-env-loader) ·
  [`GitHub`](https://github.com/mucklorna/pi-env-loader) — loads
  `PI_SUDO_ASKPASS_PASSWORD` from `~/.pi/agent/.env` (mode `600`) into pi's `process.env`, or
  the variable is exported in the environment manually. Install it with:

  ```sh
  pi install npm:pi-env-loader
  ```
- In `sudoers`: `Defaults env_reset`; do **not** add `PI_SUDO_ASKPASS_PASSWORD` to `env_keep`.

## Installation

### Step 1 — companion: `pi-env-loader` (strongly recommended)

[`pi-env-loader`](https://pi.dev/packages/pi-env-loader) reads `.env` files and injects the
variables into pi's environment for the duration of the session — the shell tool, `pi.exec`,
MCP `${VAR}` substitution and child processes all see them. It refreshes values on every
`session_start` (so `/reload` picks up a rotated password) and removes the values it owns on
`session_shutdown`.

```sh
pi install npm:pi-env-loader
# or: pi install git:github.com/mucklorna/pi-env-loader
```

Put the password in `~/.pi/agent/.env` with mode `600`:

```sh
install -m 600 /dev/null ~/.pi/agent/.env
# edit ~/.pi/agent/.env:
#   PI_SUDO_ASKPASS_PASSWORD=<your sudo password>
# or let the loader fetch it on session start:
#   PI_SUDO_ASKPASS_PASSWORD=!pass show sudo/password
```

Loader behavior worth knowing ([full README](https://github.com/mucklorna/pi-env-loader)):

- Precedence: real environment > project `.pi/.env` > user `~/.pi/agent/.env`.
- A project `.pi/.env` is read only in a trusted project. If it defines
  `PI_SUDO_ASKPASS_PASSWORD`, this package disables the shim for the session and warns — keep
  the key in `~/.pi/agent/.env`.
- A value that is an entire `!command` is executed and its stdout is used as the value.
- Messages name keys only, never values.

### Step 2 — this package

Install the package with pi:

```sh
# From npm
pi install npm:pi-sudo-askpass-agent
pi install npm:pi-sudo-askpass-agent@0.1.1   # pin a version

# From git
pi install git:github.com/mucklorna/pi-sudo-askpass-agent
pi install git:github.com/mucklorna/pi-sudo-askpass-agent@v0.1.1   # pin a tag

# From a local checkout
pi install ./pi-sudo-askpass-agent
```

Try it for a single run without installing:

```sh
pi -e ./pi-sudo-askpass-agent
```

`pi install` writes the package into `~/.pi/agent/settings.json` (personal) or, with
`--local`, into `.pi/settings.json` (project, loaded after project trust). Package changes are
reconciled with `pi update --extensions`; remove with `pi remove <source>`.

## Verify it works

After starting a pi session on Linux:

```sh
sudo -n true   # pass-through: no guard, no askpass
sudo true      # auth path: breaker → preflight → guard → askpass → real sudo
```

Then check the status:

```text
/sudo-status
```

A healthy output looks like:

```text
shim: active
breaker: closed
secret: env
fallback helper: ok
pass file: ok
guard: ok
headroom: 7
```

## `/sudo-status`

```text
/sudo-status          # read-only report: shim, breaker, secret source, askpass files, guard, headroom
/sudo-status --reset  # clear the circuit breaker
```

- Read-only by default: it does not run `sudo` or the askpass helper.
- Never prints the password, its length or its hash — only categories (`env` / `empty` /
  `fallback`).
- In `print` and `json` modes `ctx.ui.notify` is a standard no-op.
- Possible categories and warnings:
  - `shim: inactive` + `reason:` — e.g. `real sudo not found` or `project .pi/.env defines
    PI_SUDO_ASKPASS_PASSWORD`;
  - `secret: env | empty | fallback`;
  - `guard: missing or bad` — checklist for installing the askpass helpers;
  - `headroom: <number> | unknown`;
  - `warnings:` — project `.env` defines the key; `~/.pi/agent/.env` is group/other
    accessible.

## Password rotation

- **Primary path:** edit `~/.pi/agent/.env`, then `/reload` in pi (or restart pi).
- **Fallback path** (used only when `PI_SUDO_ASKPASS_PASSWORD` is unset): run
  `~/.local/bin/sudo-pass-set`; keep `~/.config/sudo/pass` at mode `600` or `400`.

## Security model and limitations

- **The secret lives in `process.env`.** [`pi-env-loader`](https://github.com/mucklorna/pi-env-loader)
  places `PI_SUDO_ASKPASS_PASSWORD` into the pi process environment, so it is inherited by the bash
  tool, `pi.exec`, MCP servers, subagents and their children; `env`, `printenv` and
  `/proc/<pid>/environ` can reveal it. This is an accepted trade-off for simple environment
  delivery. This package does not make it worse: the value is never put into argv, stderr,
  logs, files or `/sudo-status`.
- **`Defaults env_reset` is required.** Do not add `PI_SUDO_ASKPASS_PASSWORD` to `env_keep`.
  The shim rejects `-E` and `--preserve-env*`.
- **Project `.env` is forbidden.** If `<cwd>/.pi/.env` assigns `PI_SUDO_ASKPASS_PASSWORD`, the
  shim is disabled for the whole session and a warning is shown. Move the key to
  `~/.pi/agent/.env`.
- **Loose permissions warn.** If `~/.pi/agent/.env` is accessible to group/other (wider than
  `600`), a warning is shown; the shim stays active.
- **Missing guard is fail-closed.** Without an executable `~/.local/bin/sudo-faillock-guard`,
  auth calls are refused with a hint to install the askpass helpers.
- **Empty variable is an error, not a fallback.** `PI_SUDO_ASKPASS_PASSWORD=""` fails; unset it
  to use the fallback helper. When the variable is unset, the fallback helper and pass file are checked
  in the shim (`-x` / `-s`) and fully validated node-side (`/sudo-status` and the fallback helper
  itself).
- **Legacy invocation keeps working.** `SUDO_ASKPASS=... sudo -A` still resolves `sudo` to the
  shim and gets our askpass helper; the fallback helper is not invoked when
  `PI_SUDO_ASKPASS_PASSWORD` is set.
- **Bypasses.** `sudoedit` and direct calls to `/usr/bin/sudo` go around the shim. The helper's
  `--profile-export` option bypasses the guard — do not use it in agent sessions.
- **No secret at rest in the runtime.** If pi crashes, an empty `0700` runtime directory with
  scripts and markers is left behind; no password is stored there. Stale directories from
  other processes are never touched.
- **Same-user threat model.** Another process running as the same user can read the
  environment and the runtime files anyway; that is out of scope.

## Development and testing

Requires Node.js ≥ 22.19. There are no runtime dependencies and no build step — Node strips
the TypeScript types natively.

```sh
npm test          # node --test (auto-discovers test/*.test.ts)
npm run coverage  # node --test --experimental-test-coverage
npm run check     # tests + npm pack --dry-run
```

CI reports 96% line coverage (100% in `src/core.ts`, 90.84% in `src/index.ts`, 100%
function coverage) on the Ubuntu / Node 24 job.

CI runs `npm test` on Ubuntu, macOS and Windows with Node 22.19 and 24 (see
[`.github/workflows/ci.yml`](.github/workflows/ci.yml)), plus a package-content check. All
shell tests use stub binaries; the live acceptance test below is run manually on the target
Linux host.

What the tests cover:

- unit tests for the pure functions in `src/core.ts` (path handling, option classification,
  secret source, helper/pass/guard checks, sudo resolution, script rendering, status formatting);
- a differential harness that executes the real rendered `/bin/sh` shim against stub
  `sudo`/`guard`/`askpass` programs and compares its branch with `classifySudoArgs` on hand
  picked vectors and a deterministic fuzz set;
- functional tests for the askpass helper (one-shot marker, strict `once.<digits>.<digits>`
  format, secret sources).

Without a POSIX shell, shell tests are skipped. The live acceptance test is run manually on
the target Linux host:

1. `sudo true` from the pi bash tool without any prefix.
2. Wrong password → exactly one `pam_faillock` entry, second askpass request refused.
3. Guard refuses when headroom < 3.
4. Headroom drop opens the breaker; `/sudo-status --reset` and `/reload` clear it.
5. On Windows/macOS the extension does nothing.

## Project layout

```text
pi-sudo-askpass-agent/
├── package.json        pi manifest: pi.extensions → ./src/index.ts, keywords ["pi-package"]
├── src/
│   ├── index.ts        pi wiring: session_start/session_shutdown, PATH, runtime dir, /sudo-status
│   └── core.ts         pure functions: option parsing, checks, shim/helper rendering, status format
├── test/
│   ├── core.test.ts        unit + rendering tests
│   └── shim-parity.test.ts real /bin/sh differential + helper functional tests
├── .github/
│   ├── workflows/      CI (tests on Linux/macOS/Windows) and release publish
│   ├── ISSUE_TEMPLATE/ bug/feature forms; security links to private advisories
│   └── PULL_REQUEST_TEMPLATE.md
├── README.md
├── CHANGELOG.md        Keep a Changelog; pi shows updates from here
├── CONTRIBUTING.md     dev setup, ground rules, release checklist
├── SECURITY.md         private vulnerability reporting and scope
├── CODE_OF_CONDUCT.md  Contributor Covenant 2.1
└── LICENSE             MIT
```

## Status and limitations

- **Version 0.1.1, beta.** Linux-only; Windows/macOS is a no-op.
- **Live acceptance is manual.** CI and `prepublishOnly` run the unit and stub-based shell
  tests; checks against a real `sudo`, `pam_faillock` and `dash` are manual on the target
  Linux host.
- **`sudo-rs` not verified live.** One-shot askpass relies on sudo inheriting
  `PI_SUDO_ASKPASS_ONCE` into `tgetpass.c` before `env_reset`; confirmed by source reading for
  sudo 1.8/1.9, live check on the target host is still pending.
- **Fail-open guard edge case.** When `--headroom` reports `unknown`, the circuit breaker
  cannot trip; `--min 3` and the one-shot marker still apply where the guard can read the
  counter.

## Contributing and security

- Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and the
  [Code of Conduct](CODE_OF_CONDUCT.md).
- Report vulnerabilities privately via [SECURITY.md](SECURITY.md); please do not open a public
  issue for secret leaks or guard/breaker bypasses.
- Changes are tracked in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
