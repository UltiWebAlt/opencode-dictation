# GitHub Checks Design

## Goal

Gate pull requests and pushes to `main` with three independent jobs: Linux Node tests, CodeQL for JavaScript and TypeScript, and OpenGrep.

## Approaches considered

1. **One workflow, one sequential job.** Simplest YAML, but a failing test prevents the scanners from reporting and a scanner failure hides the test result.
2. **One workflow, three independent jobs.** Each check reports on its own, but all jobs share the same workflow triggers.
3. **Three separate workflow files (chosen).** Each check reports independently, and CodeQL can run on its own weekly schedule.

## Design

- `.github/workflows/tests.yml`: matrix over Node 22 and 24 on `ubuntu-latest`, runs `node --test`. No `package.json` exists, so no `npm ci` and no cache.
- `.github/workflows/codeql.yml`: CodeQL v3 `javascript-typescript` analysis with `build-mode: none` on pull requests, `main` pushes, and a weekly schedule.
- `.github/workflows/opengrep.yml`: downloads the pinned OpenGrep v2.1.0 Linux x86 binary, verifies its published SHA-256, clones the pinned ruleset, runs `opengrep scan`, prints findings, and fails on any finding.
- The repository is public, so no secrets are required.

## Constraints

- Permissions stay read-only except `security-events: write` for CodeQL.
- Pin action majors and the OpenGrep release; pin the OpenGrep ruleset to a commit SHA for reproducibility.
- Workflows must be valid YAML and run successfully on the branch that pushes them.

## My calls

- Node versions 22 and 24 cover the supported LTS lines without a matrix explosion.
- OpenGrep fails the job on findings, per the approved approach.
