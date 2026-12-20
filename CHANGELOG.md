# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- README badges: link the pi.dev package page and npm package, add downloads, zero
  dependencies, zero prompt footprint, security policy, and conventional commits badges.
- `npm run coverage` (`node --test --experimental-test-coverage`) and Linux-only tests for
  `src/index.ts` wiring (session lifecycle, `/sudo-status`, warnings), with coverage run in CI.

## [0.1.0] - 2026-12-20

### Added

- pi extension that installs a per-session `PATH` shim for `sudo` on Linux with zero prompt
  footprint: no custom tools, no system-prompt text, no `before_agent_start` hook.
- Askpass helper that answers exactly one password prompt per `sudo` call (atomic one-shot
  marker via `mkdir`) and reads `PI_SUDO_ASKPASS_PASSWORD` from the environment at call time.
- Fail-closed `sudo-faillock-guard --min 3` check before every authentication attempt.
- Per-session circuit breaker: a drop in faillock headroom after a `sudo` call blocks further
  authentication attempts until reset.
- `/sudo-status` slash command (read-only report; `--reset` clears the circuit breaker) that
  never prints the password.
- Warnings for a project `.pi/.env` defining `PI_SUDO_ASKPASS_PASSWORD` (shim disabled for the
  session) and for a `~/.pi/agent/.env` accessible by group/other.
- Option classification: reject `-S`/`--stdin`/`-E`/`--preserve-env*`, pass through
  `-n`/`-h`/`-V` and long forms, treat everything else as an authentication attempt.
- Unit tests, a `/bin/sh` differential harness against `classifySudoArgs`, and functional
  tests for the askpass helper using stub binaries only.

### Security

- The secret is never rendered into scripts or files and never appears in arguments, logs,
  `/sudo-status`, or generated runtime files.
- Runtime directory and scripts are created `0700`, owned by the current user, and verified
  before the shim becomes active.
- Empty `PI_SUDO_ASKPASS_PASSWORD` is an error, not a fallback to the kit helper.
- The extension is a complete no-op on non-Linux platforms.

[Unreleased]: https://github.com/mucklorna/pi-sudo-askpass-agent/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/mucklorna/pi-sudo-askpass-agent/releases/tag/v0.1.0
