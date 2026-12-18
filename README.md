# gaffer-uploader

GitHub Action that uploads test reports to [Gaffer](https://gaffer.sh).

`v2` is a thin wrapper around the `gaffer` CLI. The Action installs a prebuilt
binary on the runner, then invokes `gaffer upload` with your inputs. The CLI is
fully open source — source, release pipeline, and a per-release sha256 checksums
file all live at [`gaffer-sh/gaffer`](https://github.com/gaffer-sh/gaffer); the
upload command itself is in
[`packages/cli/src/commands/upload.rs`](https://github.com/gaffer-sh/gaffer/blob/main/packages/cli/src/commands/upload.rs).

Files larger than 40 MiB automatically route through Gaffer's R2 multipart
upload endpoints, so individual reports up to 5 GB upload end-to-end without any
extra configuration. Plan storage caps are the only practical ceiling.

## Usage

```yaml
- name: Upload test reports to Gaffer
  uses: gaffer-sh/gaffer-uploader@v2
  if: always()
  with:
    gaffer_upload_token: ${{ secrets.GAFFER_UPLOAD_TOKEN }}
    report_path: ./test-results
    test_framework: playwright
    test_suite: e2e
```

## Authenticate without a stored token (OIDC)

> **Compatibility:** this needs a `gaffer` CLI release that contains the OIDC
> exchange (`packages/cli/src/oidc.rs` in
> [`gaffer-sh/gaffer`](https://github.com/gaffer-sh/gaffer)). This Action
> defaults to CLI
> [`0.13.12`](https://github.com/gaffer-sh/gaffer/releases/tag/cli-v0.13.12),
> which has it (it first shipped in `0.7.0`), so this works out of the box. Pass
> a `cli_version` input only if you need a different release.

Skip the `GAFFER_UPLOAD_TOKEN` secret entirely by granting the job
`id-token: write`. The `gaffer` CLI inside this Action exchanges the runner's
own GitHub Actions OIDC identity token for a project-scoped upload token, so
there's nothing to create or rotate:

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      id-token: write # required: lets gaffer request a runner identity token
      contents: read
    steps:
      - uses: actions/checkout@v4

      - name: Run tests
        run: npm test

      - name: Upload test reports to Gaffer
        uses: gaffer-sh/gaffer-uploader@v2
        if: always()
        with:
          report_path: ./test-results
          # no gaffer_upload_token
```

On the first upload from a repository, Gaffer automatically provisions an
unclaimed organization and project for that repository, no signup step required.
The job log prints a claim URL; a repo admin visits it once to claim the org
into their own account. If `gaffer_upload_token` (or the deprecated
`gaffer_api_key`) is set, it still works and takes precedence: OIDC is only the
fallback when no token is configured.

## Inputs

| Input                 | Required | Description                                                                                                                                                                                                                 |
| --------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gaffer_upload_token` | No       | Project upload token (`gfr_...`). Create one in **Project Settings > Upload Tokens**. Optional under `permissions: id-token: write` — see [Authenticate without a stored token](#authenticate-without-a-stored-token-oidc). |
| `report_path`         | Yes      | File or directory containing reports to upload. Directories are walked recursively.                                                                                                                                         |
| `commit_sha`          | No       | Commit recorded as a tag on the upload session. Default: detected, see [Commit details](#commit-details).                                                                                                                   |
| `branch`              | No       | Branch recorded as a tag on the upload session. Default: detected, see [Commit details](#commit-details).                                                                                                                   |
| `test_framework`      | No       | Test framework label, e.g. `playwright`, `jest`, `pytest`.                                                                                                                                                                  |
| `test_suite`          | No       | Test suite label, e.g. `unit`, `integration`, `e2e`.                                                                                                                                                                        |
| `shard`               | No       | Shard label for this upload, e.g. `2/4` from a test matrix (1 to 32 characters). See [CI run details](#ci-run-details).                                                                                                     |
| `api_endpoint`        | No       | Override the dashboard URL. Use `https://preview.gaffer.sh` for preview deploys. Both bare URLs and the legacy `/api/upload` form are accepted.                                                                             |
| `upload_timeout`      | No       | Per-request HTTP timeout in seconds (default: `30`). Bump to `300` or higher for multi-gigabyte uploads — each multipart `PUT` runs against this timeout.                                                                   |
| `max_file_size_mb`    | No       | Per-file size limit in MB (default: `100`, platform max: `5000`). Files above this are rejected up front. Multipart elevation above 40 MiB is automatic — there is no separate flag for it.                                 |
| `cli_version`         | No       | Pin the `gaffer` CLI version installed by this Action. Defaults to the version this Action was released with. Set this only if you need a newer CLI feature without waiting for a new `gaffer-uploader` release.            |
| `debug`               | No       | Print per-part throughput and the CLI's structured response (default: `false`).                                                                                                                                             |
| `gaffer_api_key`      | No       | **Deprecated.** Use `gaffer_upload_token`. Still accepted for v1 compatibility, with a warning at runtime.                                                                                                                  |

### Commit details

From v2.7.0 you can leave `commit_sha` and `branch` out. The upload then records
the pull request's head commit and branch on `pull_request` and
`pull_request_target` runs, and the run's commit and ref name (`github.sha` and
`github.ref_name`) on `push`, `merge_group`, `schedule` and `workflow_dispatch`
runs. From v2.7.1 a tag push records the commit and no branch; v2.7.0 recorded
the tag name as the branch. On other events, such as `workflow_run`, pass both
inputs: GitHub's own variables name the default branch there. On a pull request
`github.sha` is the merge commit, and a status posted there does not show on the
pull request, so leave the input out there.

When the commit is in the checkout, the upload also carries its author name,
committer name, dates and message, so run cards can show the author. Email
addresses are never sent. If the commit isn't in the checkout, the upload still
succeeds without these details. On a pull request the default shallow
`actions/checkout` holds only the merge commit, not the head commit, so to get
these details there set `fetch-depth: 0` on `actions/checkout`, or
`ref: ${{ github.event.pull_request.head.sha }}`.

### CI run details

The `gaffer` CLI runs inside this Action's step, so it sees the runner's own
environment: the workflow run id (`GITHUB_RUN_ID`), the attempt number
(`GITHUB_RUN_ATTEMPT`) and, on pull request events, the pull request number from
the event payload. There is no input for these.

GitHub has no shard value, so pass one yourself when you split tests across a
matrix. The Action hands it to the CLI as the `GAFFER_SHARD` environment
variable. A value longer than 32 characters is dropped with a warning and the
upload goes ahead without it.

```yaml
strategy:
  matrix:
    shard: [1, 2, 3, 4]
steps:
  - run: npx playwright test --shard=${{ matrix.shard }}/4
  - uses: gaffer-sh/gaffer-uploader@v2
    if: always()
    with:
      gaffer_upload_token: ${{ secrets.GAFFER_UPLOAD_TOKEN }}
      report_path: ./test-results
      shard: ${{ matrix.shard }}/4
```

> **Compatibility:** these details are sent with `gaffer` CLI
> [`0.12.0`](https://github.com/gaffer-sh/gaffer/releases/tag/cli-v0.12.0) or
> newer, which this Action installs by default. An older pinned `cli_version`
> ignores them and the upload still succeeds without them.

## Outputs

| Output        | Description                                                                     |
| ------------- | ------------------------------------------------------------------------------- |
| `status`      | `success` when the upload completed cleanly. `set-failed` is invoked otherwise. |
| `test_run_id` | The upload session ID (`upl_...`) when the CLI emits one.                       |
| `project_id`  | The project ID (`prj_...`) the upload landed in.                                |

## Stream the job's log (`logs`)

The `logs` sub-action sends the job's own runner log to Gaffer while the job
runs, and keeps sending until the runner stops the job's processes at the end.
Put it first in the job, or right after `actions/checkout` when you call it as a
local action:

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      id-token: write # lets the action authenticate with the runner's OIDC token
      contents: read
    steps:
      - uses: gaffer-sh/gaffer-uploader/logs@v2
      - uses: actions/checkout@v6
      - run: npm ci && npm test
```

It starts a small background reader that follows the runner's log files and
sends them every 2 seconds, then returns. It prints one notice, for example
`Gaffer log streaming is on: job log <id>`.

| Input                 | Required | Description                                                                                                          |
| --------------------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `gaffer_upload_token` | No       | Project upload token (`gfr_...`). Optional under `permissions: id-token: write`, which uses the runner's OIDC token. |
| `api_url`             | No       | Gaffer URL. Default: `https://app.gaffer.sh`.                                                                        |

The step exports `GAFFER_CI_JOB_KEY` to the rest of the job. It identifies this
job's log in Gaffer. An upload step later in the same job links its test run to
this job log, from `gaffer` CLI 0.13.10 (this Action's default from v2.6.0).

It never fails your job. It prints one `Gaffer log streaming is off: <reason>`
notice and does nothing when:

- the runner is not a Linux GitHub-hosted runner (macOS, Windows, self-hosted);
- the job runs in a container (`container:`), where the runner's log files are
  not visible;
- there are no credentials, for example a pull request from a fork with no token
  and no `id-token: write`;
- Gaffer cannot be reached or refuses to open the log (for example a full Free
  plan).

The log counts toward your project's storage and expires with its retention.

## Large file support

Above 40 MiB, the CLI transparently routes each file through Gaffer's
[R2 multipart upload endpoints](https://gaffer.sh/docs/upload-api/) instead of
the multipart POST to `/api/upload`. Parts are PUT 8-way concurrent with
exponential-backoff retries on transient 5xx and network errors. Per-file
ceiling: 5 GB. Total upload size is gated only by your plan's storage cap.

For very large uploads, raise `upload_timeout` so each part PUT has room to
complete:

```yaml
- uses: gaffer-sh/gaffer-uploader@v2
  with:
    gaffer_upload_token: ${{ secrets.GAFFER_UPLOAD_TOKEN }}
    report_path: ./playwright-trace.zip
    upload_timeout: '600'
    max_file_size_mb: '5000'
```

## Upgrading from v1

The workflow YAML diff is one line: `@v0.5.1 → @v2`. All v1 inputs and outputs
are preserved. The deprecated `gaffer_api_key` alias still works (with a
warning).

The new upload path runs through the `gaffer` CLI binary released from the
public [`gaffer-sh/gaffer`](https://github.com/gaffer-sh/gaffer) repo. Audit the
[release workflow](https://github.com/gaffer-sh/gaffer/blob/main/.github/workflows/release-cli.yml)
or browse the upload implementation at
[`packages/cli/src/commands/upload.rs`](https://github.com/gaffer-sh/gaffer/blob/main/packages/cli/src/commands/upload.rs)
and
[`packages/gaffer-core/src/upload.rs`](https://github.com/gaffer-sh/gaffer/blob/main/packages/gaffer-core/src/upload.rs).

What changes operationally:

- **Cold runners download a 5–15 MB binary** from
  `github.com/gaffer-sh/gaffer/releases` on the first job run, then cache it via
  `actions/tool-cache`. The Action passes the runner's `GITHUB_TOKEN` to the
  download to lift the anonymous rate limit (60/hr → ~1000/hr).
- **Debug log format changed.** v1 dumped axios response objects; v2 forwards
  the CLI's structured success line plus, on failure, a human-readable block
  with problem/cause/fix and the upload session ID + Cloudflare Ray ID.
  Workflows that grep for specific v1 strings will need updates.
- **Supported runner targets** are `linux-amd64`, `linux-arm64`, `darwin-amd64`,
  `darwin-arm64`, and `windows-amd64`. v1 runs anywhere `node24` runs (it does
  the upload in TypeScript, no native binary); if you have self-hosted runners
  on other architectures, see the escape hatch below.

If any of those are dealbreakers in your environment, **pin `@v1`** to stay on
the proven TypeScript path. `gaffer-sh/gaffer-uploader@v1` is preserved
indefinitely:

```yaml
- uses: gaffer-sh/gaffer-uploader@v1
  with:
    gaffer_api_key: ${{ secrets.GAFFER_UPLOAD_TOKEN }}
    report_path: ./test-results.html
```

The v1 path keeps the original axios/form-data implementation, which works in
any Node 24 environment but tops out at ~100 MB per request (Cloudflare edge
cap).

## When uploads fail

The `gaffer` CLI exits non-zero and writes structured failure metadata. The
Action surfaces the CLI's stderr block directly, and the run ends with
`core.setFailed`. Look for two things in the failed step's logs:

- The single JSON line summarizing the error
  (`{"status":"error","kind":"...","sessionId":"upl_...","rayId":"..."}`).
- The human-readable block below it: a one-line problem statement, probable
  cause, suggested fix, the upload session ID, and the Cloudflare Ray ID.

When filing an issue, paste the JSON line and the Ray ID — those are enough to
look the upload up in Gaffer's logs and trace it through Cloudflare.

Exit codes:

| Code | Meaning                                                                              |
| ---- | ------------------------------------------------------------------------------------ |
| `0`  | Success.                                                                             |
| `1`  | User error (missing token, file too large, path not found).                          |
| `2`  | Server error (4xx after retries, repeated 5xx, network failure).                     |
| `3`  | Unexpected (panic in a part task, JSON parse failure, runtime initialization error). |

## Development

```sh
pnpm install
pnpm test          # unit tests (jest)
pnpm run bundle    # rebuild dist/ via @vercel/ncc; required after any src/ change
pnpm run all       # full pre-PR pass: format + lint + test + coverage + bundle
```

The committed `dist/index.js` is the runtime artifact GitHub Actions executes.
The `logs` sub-action runs `dist/logs/index.js`, which spawns
`dist/logs/reader/index.js`. CI (`check-dist.yml`) fails any PR whose `dist/` is
out of sync with `src/`.

## Releasing

1. Land your `src/` changes; rebuild `dist/` and commit.
1. Run `pnpm run release`, pick the new version (e.g. `2.0.0`). `bumpp` bumps
   `package.json`, commits, and tags `vX.Y.Z`.
1. The release workflow auto-creates a GitHub Release with generated notes.
1. Update the major-version alias so `@v2` resolves to the new release:
   `git tag -f v2 vX.Y.Z && git push -f origin v2`.
1. For the first release in a new major, manually publish to GitHub Marketplace
   from the Release UI ("Publish this Action to the GitHub Marketplace").
   Subsequent same-major releases auto-republish.

## License

[MIT](LICENSE)
