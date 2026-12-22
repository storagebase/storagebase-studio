# The fork's CI

One workflow, `.github/workflows/storagebase-ci.yml`, runs on every pull request. Nothing runs on a push to
`main` and nothing runs on a schedule.

| Job | What it proves |
| --- | --- |
| Lint and typecheck | the seams are within budget (`seam-check.mjs`), and format, lint, types and knip are clean |
| Tests | the whole suite passes and line coverage holds |
| Build image | `deploy/storagebase/Dockerfile.storagebase` builds, starts, answers `/api/db/health` and loads the fork's SDKs |

The image job runs the same `docker build` as the Jenkins job that deploys StorageBase. Run it locally with:

```bash
docker build -t storagebase-studio:local -f deploy/storagebase/Dockerfile.storagebase .
bash scripts/storagebase/image-smoke.sh storagebase-studio:local
```

Two more fork workflows start by hand only, from the Actions tab: `storagebase-image.yml` publishes
`ghcr.io/storagebase/storagebase-studio`, and `storagebase-upstream-sync.yml` opens an upstream sync PR.

## Upstream's workflows

Upstream's workflow files stay in `.github/workflows/`, unedited (P6): upstream's own tests read them, and
deleting or editing one conflicts on every sync. They are switched off in the repository settings instead, which
no merge undoes:

```bash
gh workflow disable <file> -R storagebase/storagebase-studio
gh workflow list --all -R storagebase/storagebase-studio
```

Only the `storagebase-*.yml` workflows should be active. A workflow that upstream adds arrives switched on, so check
the list after each sync.
