# Development

## Setup and validation

Requires `mise`, Pi at or above the `devDependencies` version, and native build tooling for `@lydell/node-pty`.

```bash
mise install --locked
mise exec --locked -- bun install
mise exec --locked -- bun fmt
mise exec --locked -- bun run validate
mise exec --locked -- bun run pack:inspect
```

`bun run validate` runs `tsc --noEmit`, `bun fmt --check`, every `extensions/**/*.test.ts` file under Node (including real-`AgentSession` contract and Paseo tool-collision tests in `extensions/shared/pi-contract.test.ts`), and `scripts/validate-package.mjs`.

`scripts/validate-package.mjs` checks that declared extensions, skills, themes, and `docs/CHANGELOG.md` exist and are sorted, that every extension has a `README.md` and tests, that `package-lock.json#version` matches `package.json#version`, and that the npm tarball excludes tests, secrets, caches, logs, and session databases.

To skip the bulk reformat commit in `git blame`, run `git config blame.ignoreRevsFile .git-blame-ignore-revs`.

## Adding an extension

1. Create `extensions/<name>/index.ts`, `extensions/<name>/README.md`, and focused `*.test.ts` tests.
2. Add `"./extensions/<name>/index.ts"` to `package.json#pi.extensions` in sorted order (no nested `package.json` or lockfiles).
3. Put third-party runtime modules in root `dependencies`; import `extensions/shared/` only for behavior already shared across extensions.
4. Set `exposure` and `annotations` on every tool, keep model-facing text concise (see `docs/ARCHITECTURE.md`), and classify any new session-only planning tool in `extensions/subagents/src/backends/pi.ts`.
5. Add a row to `README.md` and run `bun run validate` + `bun run pack:inspect`.

## Upgrading Pi

1. Bump `@earendil-works/pi-*` in `devDependencies`, then refresh both lockfiles with `mise exec --locked -- bun install` and `npm install --package-lock-only --ignore-scripts`.
2. Review Pi's changelog for tool, event, and TUI API changes.
3. Run `bun run validate` and smoke-test interactive commands/overlays in Pi (`pi -ne -e ./extensions/<name>/index.ts`).

## Releases

Bump `package.json#version` (and refresh `package-lock.json`) on functional changes and add an entry to `docs/CHANGELOG.md`. Pushing to `main` runs `.github/workflows/ci.yml` and `.github/workflows/publish-npm.yml`, which publishes to npm with OIDC provenance whenever the version is not yet on npm.

Confirm publication with `npm view pi-power-pack version`, then update installed machines with `pi update --extensions`.
