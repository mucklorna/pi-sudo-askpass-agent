# Contributing

Thanks for taking the time to improve `pi-sudo-askpass-agent`.

## Development setup

- Node.js **>= 22.19** (native TypeScript type stripping, no build step).
- A POSIX shell (`/bin/sh` on Linux/macOS; Git for Windows `sh.exe` on Windows) for the
  differential shell tests. Without it those tests are skipped.
- No runtime dependencies and no install step:

```sh
npm test          # node --test (auto-discovers test/*.test.ts)
npm run check     # tests + npm pack --dry-run
```

To run the shell tests under a specific POSIX shell (for example `dash`):

```sh
PI_TEST_SHELL=/usr/bin/dash npm test
```

## Ground rules

- **Never run real `sudo` or `sudo -A` in tests.** On a host with `pam_faillock` a failed
  prompt can lock out SSH. All tests use stub `sudo`, guard, and askpass scripts in temporary
  directories.
- **Never commit secrets or real passwords** — not even in fixtures or docs.
- The secret env variable name is `PI_SUDO_ASKPASS_PASSWORD`; never log its value, length, or
  hash.
- Keep the package dependency-free unless standard library/Node built-ins cannot solve the
  problem.
- Code, comments, docs, commit messages, and test names are in English.
- Keep the prompt footprint at zero: no custom tools, no system-prompt text, no
  `before_agent_start` hooks.

## Making changes

1. Open an issue for non-trivial behavior changes first.
2. Add or update a test that describes the expected behavior. Test names are specifications
   (`Estimate_rejectsNegativeCalls` style: a readable statement, one property per test).
   `test/*.test.ts` are the behavioral contract — do not weaken existing assertions.
3. Implement the change.
4. Run `npm run check`.
5. Update `README.md` when the public API, CLI, env variables, or installation changes, and
   add an entry under `[Unreleased]` in `CHANGELOG.md` when user-visible behavior changes.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/): `feat(scope): ...`,
  `fix(scope): ...`, `docs(scope): ...`, `ci(scope): ...`.
- The commit body explains **why** (broken behavior, decision, scope limits), not just what.
- Keep pull requests focused; fill in the pull request template.
- Report security issues privately via [SECURITY.md](SECURITY.md), not in a pull request.

## Release checklist (maintainers)

1. Update the version in `package.json` and move `[Unreleased]` notes in `CHANGELOG.md` into
   a dated section.
2. Run `npm run check` and the manual acceptance test on a Linux host (see README).
3. Commit, tag `vX.Y.Z`, push the tag and create a GitHub release with the changelog notes.
4. The `Publish` workflow (on the release) runs tests and publishes to npm with provenance.
