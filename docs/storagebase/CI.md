# The fork's CI

How the StorageBase fork runs CI, and what happens to the upstream workflows that also run in this repository.

## The fork's gate

`.github/workflows/storagebase-ci.yml` runs on every pull request and on pushes to `main`. It is fork-owned: the fork may edit it freely (P6).

| Job | Step | What it proves |
| --- | --- | --- |
| `lint-and-build` | Seam ledger check (`node scripts/storagebase/seam-check.mjs`) | every seam in SEAMS.md is within its ledger budget |
| `lint-and-build` | chart / README / security drift guards, Biome format, oxlint + ESLint, typecheck, knip | the fork's code is formatted, linted, typed and free of dead exports |
| `lint-and-build` | `bun run build` | the Next.js app builds and the standalone payload carries no stray files |
| `lint-and-build` | `bun run lib:build`, `attw`, `bun run lib:closure`, `bun run lib:load` | the published library packs, its types resolve, its entry closures load, and the packed library loads under Node |
| `test` | `bun run test` with `coverage:check` | every test passes and line coverage stays at 100% on `src/storagebase/**` |

## Upstream workflows that also run

Upstream's workflows live in the same `.github/workflows/` directory. The fork must not edit them (P6); each runs as written.

| Workflow | Triggers on PR / push | Verdict | Reason |
| --- | --- | --- | --- |
| ci.yml | pull request, push to main/ci | build/test, keep | the full build, test and attw gate (its SonarCloud job is excluded, see below) |
| codeql.yml | pull request to main, push to main, weekly cron | build/test, keep | security scanning of the code, no secrets needed |
| integration-check.yml | pull request, push to main | build/test, keep | runs the test suite on more runners |
| cross-platform-tests.yml | called by other workflows (workflow_call) | build/test, keep | Windows/macOS leg, no secrets |
| vscode-extension.yml | called by other workflows (workflow_call) | build/test, keep | extension build, no secrets needed |
| storagebase-ci.yml | pull request, push to main | build/test, keep | the fork's gate (above) |
| security-scan.yml | pull request, push to main, daily cron | build/test, keep | dependency and posture scans, no secrets needed |
| distribution-check.yml | PR touching distribution files, weekly cron | build/test, keep | checks the distribution channels file |
| helm-index-check.yml | weekly cron only | needs secrets or external services, excluded | publishes/checks the chart index against the remote registry |
| flatpak-smoke.yml | PR touching desktop/packaging paths | build/test, keep | builds the Flatpak and smoke-tests it, no secrets |
| agent-eval.yml | weekly cron, dispatch | needs secrets or external services, excluded | calls a hosted LLM (LLM_API_KEY) |
| aws-ami-build.yml | release published, dispatch | release/publish, excluded | ships an AWS AMI |
| aws-marketplace-version.yml | dispatch | release/publish, excluded | submits an AWS Marketplace change set |
| azure-marketplace-package.yml | dispatch | release/publish, excluded | publishes an Azure Marketplace package |
| caprover-fork.yml | dispatch, release | release/publish, excluded | pushes the staged fork to Caprover (CAPROVER_CATALOG_TOKEN) |
| claude-plugin-mirror.yml | push to main (plugin paths), dispatch | release/publish, excluded | mirrors the plugin to the marketplace (PLUGIN_MIRROR_TOKEN) |
| docker-build-push.yml | push to main, release | release/publish, excluded | pushes images to GHCR/Docker Hub (GHCR_PAT, DOCKER_HUB_TOKEN) |
| helm-release.yml | push to main (charts), dispatch | release/publish, excluded | publishes the Helm chart |
| npm-publish.yml | release published, dispatch | release/publish, excluded | publishes the npm package |
| npx-engine-smoke.yml | after NPM Publish, dispatch | release/publish, excluded | live smoke test of the published package |
| operator-release.yml | release published, dispatch | release/publish, excluded | ships the operator |
| package-rehearsal.yml | dispatch | release/publish, excluded | installs a published artifact against a live database |
| payload-rehearsal.yml | dispatch | release/publish, excluded | rehearses the published payload |
| release-artifacts.yml | semver tag push, dispatch | release/publish, excluded | attaches release artifacts |
| storagebase-image.yml | push to main (fork paths) | release/publish, excluded | builds and pushes the fork's image to GHCR (GITHUB_TOKEN write) |
| storagebase-upstream-sync.yml | weekly cron, dispatch | needs secrets or external services, excluded | opens the weekly upstream sync against libredb |
| update-sponsors.yml | weekly cron, dispatch | needs secrets or external services, excluded | contacts an external sponsors service |
| macos-daily.yml | weekly cron, dispatch | needs secrets or external services, excluded | long-running macOS runner job on a schedule |
| vscode-extension-insiders.yml | daily cron, dispatch | needs secrets or external services, excluded | publishes a nightly extension build |
| vscode-extension-release.yml | `vscode-extension-*` tag push | release/publish, excluded | publishes the extension |

SonarCloud (the `sonarcloud` job of ci.yml) is excluded from the fork's concern: it needs the owner's `SONAR_TOKEN` and the SonarCloud project.

## How the owner switches an excluded workflow off

GitHub repo **Settings > Actions > the workflow > Disable**, or `gh workflow disable <name>`. This is the owner's action to take: the fork must not change repository settings, and disabling a workflow leaves its file untouched (P6), so the upstream merge never re-enables anything by conflict.

