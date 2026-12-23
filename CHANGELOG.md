# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- CI matrix trimmed to Ubuntu and Windows with Node 22.19 and 24 (macOS removed; the
  package is a no-op there); jobs get a 10-minute timeout and manual dispatch. The publish
  workflow drops the redundant OIDC probe and restricts manual runs to `main`.

## [0.1.3] - 2026-12-20

### Changed

- The external helper set is now referenced as `sudo-askpass-agent` (fallback helper)
  everywhere: docs, error messages, generated shell variables (`FALLBACK` /
  `FALLBACK_HELPER`) and test fixtures use one vocabulary. No behavior change.

## [0.1.2] - 2026-12-20

### Changed

- Repository migrated to the SHA-256 Git object format: commit, tree and tag IDs are now 64
  hex characters. History, tags and file contents are unchanged, but every ID differs from the
  pre-migration SHA-1 one, so existing clones must be re-cloned (Git cannot fetch across object
  formats). Releases were recreated from the same tags; the old SHA-1 repository is gone, so
  only the SHA-256 history exists.

## [0.1.1] - 2026-12-20

### Added

- Linux-only wiring tests for `src/index.ts` (session lifecycle, `PATH` shim install and
  cleanup, `/sudo-status` and `--reset`, project `.env` and loose-permission warnings, missing
  askpass files, empty/unset secret), bringing line coverage to 96% (`core.ts` 100%).
- `npm run coverage` (`node --test --experimental-test-coverage`) and a coverage step in CI.
- `PI_TEST_SHELL` override for the shell differential tests, so they can run under `dash`.

### Changed

- README badges: link the pi.dev package page and npm package, show downloads, zero
  dependencies, zero prompt footprint, security policy, conventional commits, test count and
  measured coverage.
- CI uses `actions/checkout@v7` and `actions/setup-node@v7`; the publish workflow is
  idempotent for already-published versions.
- `npm test` uses test auto-discovery (`node --test`) instead of a directory argument.
- Internal design/plan documents are no longer part of the public repository.

### Fixed

- Shell test fixtures mark stub scripts executable (required on Linux; hidden by Git Bash on
  Windows).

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
- Empty `PI_SUDO_ASKPASS_PASSWORD` is an error, not a fallback to the askpass helper.
- The extension is a complete no-op on non-Linux platforms.

[Unreleased]: https://github.com/mucklorna/pi-sudo-askpass-agent/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/mucklorna/pi-sudo-askpass-agent/releases/tag/v0.1.3
[0.1.2]: https://github.com/mucklorna/pi-sudo-askpass-agent/releases/tag/v0.1.2
[0.1.1]: https://github.com/mucklorna/pi-sudo-askpass-agent/releases/tag/v0.1.1
[0.1.0]: https://github.com/mucklorna/pi-sudo-askpass-agent/releases/tag/v0.1.0
