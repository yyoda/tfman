# GitHub Configuration & Operational Tools for Terraform CI/CD

This document consolidates the documentation for GitHub Actions Workflows and the CLI scripts used within this repository.

---

## GitHub Actions Workflows

### PRReview
- **PURPOSE**:
    - Determines Terraform execution paths and posts the results of `terraform plan` as a comment when a PR is created or updated.
- **BEHAVIOR**:
    - Identifies changed directories based on the diff between the base branch and the head branch.
    - Uses scripts under `.github/tfman/cli` for change detection.
    - Roots whose job fails before `terraform plan` runs (`fmt`, `init`, or `validate`) are listed as ❌ `Plan Failed` with `(Log file not found)` because no plan output exists; only failures inside `terraform plan` itself carry the captured error output, and plans that only change outputs are reported as changes rather than "No changes".
    - Finally, collects all results from artifacts and posts them in a comment. This flow is used to consolidate reports into a single post.
    - Previous plan comments are removed on each verified current run, including when no results were produced, by scanning all comment pages. A missing plan artifact for an expected root is shown as ❌ `Plan Failed`. Pushes with zero changed Terraform roots also delete old plan comments without posting a new comment.
- **STATIC ANALYSIS** (separate `lint` job without cloud credentials, with only `contents: read` permission; per changed target, same scope as the plan):
    - **tflint** (gate) — installs the pinned `aws` plugin (cached under `~/.tflint.d/plugins`) and lints each changed root against the repo-root `.tflint.hcl`, passed via `--config` because tflint does not walk up to the repo root. Fails the job on findings at **warning severity or above** (hardcoded via `--minimum-failure-severity=warning`; edit that flag to change the threshold). Skipped when `.tflint.hcl` is absent. `.tflint.hcl`'s own `rule { enabled = false }` blocks already suppress `terraform_required_version` / `terraform_required_providers` (versions come from `.terraform-version`/tenv), so no CLI `--disable-rule` flags are needed.
    - **trivy** (informational) — scans each changed root using the repo-root `trivy.yaml`, writes a HIGH/CRITICAL summary to the Job Summary, and uploads the full JSON report as a `trivy-*` artifact. It **never fails the job** (`|| true`, no `--exit-code`) — advisory until the misconfiguration backlog is triaged. Skipped when `trivy.yaml` is absent.
    - Both run independently of the `plan` job, even when `terraform plan` fails (`if: ${{ !cancelled() }}`), so a lint failure never suppresses the plan preview — the plan comment is still posted (post-plan runs with `!cancelled()`). Results of a cancelled PRReview run are no longer posted to the PR.

### ManualOps
- **PURPOSE**:
    - Manually executes `terraform apply` for specific directories using workflow_dispatch. Multiple directories can be specified.
- **INPUT PARAMETERS**:
    - `targets`: Directory paths to apply (space-separated). Example: `app/dev app/prod`
    - `tf_targets`: *(Optional)* Terraform resource addresses to restrict the operation to (whitespace-separated). Passed as literal `-target=` flags to Terraform, preserving indexes such as `aws_instance.web[0]` and `aws_instance.web["blue"]` without shell filename expansion. Example: `aws_instance.example module.frontend`
    - `command`: The command to execute. The default is `apply`, but `plan` can be specified as an option.
- **CONDITIONS**:
    - **Execution User Restriction**: The executor (`github.actor`) must be listed in the `APPLIERS` repository variable. If not included, `terraform apply` is blocked. Re-runs also require the re-running user (`github.triggering_actor`) to be listed in `APPLIERS`.

### PRComment
- **PURPOSE**:
    - Triggers `terraform apply` or `terraform plan` when a PR comment starting with `$terraform` is posted.
- **MESSAGE COMMANDS**:
    - **`$terraform apply [targets...] [-target=<resource>...]`**
        - Executes `terraform apply`.
        - If directory targets are omitted, applies all detected changes.
        - Example: `$terraform apply`, `$terraform apply dev/frontend dev/backend`, `$terraform apply -target=aws_instance.web`, `$terraform apply -target aws_instance.web`, `$terraform apply dev/frontend -target=module.vpc -target=aws_subnet.main`
    - **`$terraform plan [targets...] [-target=<resource>...]`**
        - Executes `terraform plan`.
        - Example: `$terraform plan`, `$terraform plan dev/frontend`, `$terraform plan -target=aws_instance.web`, `$terraform plan -target aws_instance.web`
- **CONDITIONS**:
    - **Targets**: Directory targets must match Terraform root paths in `.tfdeps.json` (i.e., `dirs[].path`, relative to repo/workspace root). Leading `./` and trailing `/` are ignored, and duplicate targets are collapsed into a single job.
    - **-target**: Resource addresses follow standard Terraform address syntax (e.g., `aws_instance.example`, `module.frontend`, `aws_instance.web[0]`, `aws_instance.web["blue"]`). Both `-target=<resource>` and `-target <resource>` (space-separated) forms are supported. Multiple `-target` flags can be specified.
    - Apply requires both the comment author and the person who runs or re-runs the workflow (`github.triggering_actor`) to be listed in `APPLIERS`.
    - **Execution User Restriction**: Users not listed in `APPLIERS` can run `plan` but `apply` is blocked.
    - Command parsing and target resolution run with the tfman scripts from the repository's default branch. Terraform itself runs against the PR head commit SHA resolved at the start of the run (the same SHA the commit status is reported on), so a push to the PR branch during the run cannot change what gets planned or applied. Unauthorized `apply` requests are rejected before any cloud credentials are configured.
    - **Stale branch guard (`apply` only)**: PRReview plans against base + PR, while apply uses the PR head. Apply requires that head to contain the latest base tip, so it cannot accidentally revert changes already merged into base.
        - `operate-command` fetches the PR's `baseRefName` and completes shallow history before comparing ancestry. Up to date proceeds; confirmed stale is blocked with the missing commit count and update/plan guidance; unverifiable freshness fails closed with retry guidance without claiming the branch is behind. Setup rejection skips the run job and sets no `terraform/apply` commit status.
        - `$terraform plan` is unaffected. A merge commit containing the base counts as up to date; explicit targets and `-target` do not bypass the check.
        - The run job calls `check-base-ancestry` to repeat the same refresh and check immediately before apply. A failed refresh or missing CLI (including a PR head predating this feature) blocks apply. The check is not atomic with apply: the base can advance after it succeeds.
        - This guard prevents accidents; it is not a security boundary. The run job executes PR-controlled content, including this CLI from the PR head checkout, the PR's `.env`, and Terraform itself.
    - **Operating rule: merge right after a successful `apply`.** The guard cannot detect another PR that was applied but not yet merged; applying a different PR in that window reverts the first PR's changes. Merge each PR as soon as its `apply` succeeds.
    - Cancelled runs report an `error` commit status and a comment with ❌ rows for roots that produced no artifact, subject to the plan freshness guard described below.

### DriftDetection
- **PURPOSE**:
    - Regularly executes `terraform plan` for all environments to detect discrepancies (Drift) between the code and the actual environment. It can also be executed manually.
- **BEHAVIOR**:
    - Executes `plan` for all directories defined in `.tfdeps.json`. If the graph contains no roots, the drift job is skipped.
    - When a difference (Drift) is detected or an error occurs, the Workflow status becomes failed.
    - Notifications are optional (e.g., via GitHub Slack App workflow subscriptions; see **Slack Integration** below).

---

### Operations & Configuration

#### Execution User Restriction
`manual-ops.yml` and `pr-comment.yml` restrict executable users because they have powerful privileges.

User authorization is managed via the `APPLIERS` GitHub Actions repository variable.

**Role definitions:**

| Role | Description | Who gets it |
|---|---|---|
| `planner` | Can run `terraform plan` only | Default for all users not in `APPLIERS` |
| `applier` | Can run both `terraform plan` and `apply` | Users listed in the `APPLIERS` variable |

**`APPLIERS` variable** (Settings > Secrets and variables > Actions > Variables):

```json
["user1", "user2"]
```

- Add or remove GitHub usernames in this JSON array to grant or revoke `APPLIERS` permissions.
- If the variable is not set or the user is not listed, they default to the `planner` role (apply operations are blocked).

For AWS, `plan` uses `AWS_PLAN_ROLE_ARN` and `apply` uses `AWS_ROLE_ARN`; set both. A missing `AWS_PLAN_ROLE_ARN` makes `plan` fail, and a missing `AWS_ROLE_ARN` makes `apply` run with the plan role (it fails if that role is read-only). Scope the plan role's trust policy and permissions for read-only plan access. Azure and GCP still use a single identity.

#### Repository Settings
- **Enable "Always suggest updating pull request branches"** (Settings > General > Pull Requests; `allow_update_branch`). `$terraform apply` is rejected while a PR branch is behind its base branch (see the stale branch guard under PRComment), and this setting shows an **Update branch** button on every PR that is behind, which is the quickest way to recover.

#### Version Management
A `.terraform-version` file must exist in all working directories.

The repository root itself is never treated as a Terraform root; a root-level `.terraform-version` only pins the tool version. Nested roots are supported: a changed file is attributed to the deepest root that contains it. A local module that lives inside another root still triggers every root that consumes it.

#### Optional Environment Variables (`.env`)
When executing each job, if an `.env` file exists in `.github/env.d/<path>/`, its nonblank, noncomment lines are appended to `GITHUB_ENV`. Lines beginning with `#` after optional whitespace are comments; other lines are preserved as written. Empty files and files containing only comments or whitespace are valid and add no variables. If the file does not exist, the workflow logs a skip message and continues.

#### Dependency Definition (`.tfdeps.json`)
Root paths must be non-empty relative paths whose slash-separated segments match `[A-Za-z0-9][A-Za-z0-9._-]*`, with no empty segments or trailing slash.
`DriftDetection` and parts of the change detection logic depend on the `.tfdeps.json` file, which defines the directory structure and dependencies. Regenerate it whenever a Terraform root is added, removed, or moved, whenever a root starts or stops using a local module, or whenever a root's provider set changes (`.terraform.lock.hcl`). The workflows also select cloud credentials from the recorded providers, so a stale entry can leave a root without the credentials its new provider needs.

For update instructions, please refer to the **CLI Scripts** section below.

### Slack Integration
The following command is executed in the some channel. If you add a new workflow, you need to add the new workflow name to the command above and subscribe again.

```bash
/github subscribe org/repo workflows:{name: "DriftDetection,PRReview,ManualOps,PRComment"}
```

---

## GitHub Scripts (gh-scripts)

`.github/tfman/gh-scripts` contains GitHub integration adapters, executed via `actions/github-script` or directly with Node.js within GitHub Actions workflows.

### Features
- **Actions Runtime Integration**: Uses runtime objects such as `github` (Octokit), `context`, and `core`, or environment files such as `GITHUB_OUTPUT`, depending on the adapter.
- **Logic Separation**: Separates complex logic (e.g., PR comment formatting, artifact aggregation) from YAML files into JavaScript modules to keep workflows clean.

### Scripts
- `gh-scripts/write-outputs.mjs`: Reads CLI JSON from stdin, converts it into workflow step outputs, and appends them to the required `GITHUB_OUTPUT` file. It also prints the input JSON to stdout for workflow logs. Use `matrix` mode for `detect-changes` / `select-targets`, and `command` mode for `operate-command`.
- `gh-scripts/post-comment.mjs`: Utility script for posting comments to Pull Requests. It handles formatting of `terraform plan` and `terraform apply` results, and aggregating reports from multiple matrix jobs. The full output is posted inline when it fits the comment size budget. Oversized output falls back to only the summary table with a link to the workflow run summary. The table itself is trimmed with an omission row only if it still exceeds the limit. Comments always stay within the size limit. Each run job's **Job Summary** (`$GITHUB_STEP_SUMMARY`) contains plan/apply output truncated at approximately 900 KB per root to respect GitHub's Job Summary limit. Complete `plan.txt` / `apply.txt` files are included in the run artifacts, which are retained for 1 day.

Plan comments from PRReview and PRComment include this machine-readable line immediately after the comment header, retained even when details or table rows are omitted:

```text
> tfman-plan-provenance: pr_head=<40-hex> merge_commit=<40-hex|none> run=<runURL>/attempts/<run_attempt>
```

The stamp identifies the run's own PR head, merge commit (PRReview), and run attempt. PRComment plans check out the PR head directly and use `merge_commit=none`. Apply comments are unchanged. Immediately before deleting or posting plan comments, the script checks the current PR head through the API. Both a head mismatch and a lookup failure skip deletion and posting, including cleanup-only runs and no-results notices. A head mismatch (a superseded run) only warns, while a lookup failure fails the job so it shows as a red check. To recover from a lookup failure, re-run the failed post job (`post-plan` / `post-run`) from the workflow run page (artifacts are retained for 1 day); if it still cannot be recovered, comment `$terraform plan` on the PR. The `$terraform plan` fallback does not apply to a cleanup-only run (a push that left no changed Terraform roots), because that command finds no targets and posts nothing, so re-run the `post-plan` job instead. A residual check-then-act race window remains if the PR head changes after this check. The guard only compares PR heads, so an older run on the same PR head (for example, a re-run of an earlier attempt or a run with a different merge commit) can still replace a newer run's comment; consumers should read the `merge_commit` and `run` fields of the stamp to judge which run produced the comment. Unstamped plan comments from earlier runs are replaced on the next verified current run.

Callers that run outside a `pull_request` or `issue_comment` event (for example a workflow of your own started with `workflow_dispatch`) can pass these `post-comment.mjs` options:

- `issueNumber`: the pull request number to read, delete and post comments on, and to run the freshness check against. It must be a positive integer; otherwise the script fails without writing anything. By default the number comes from the event context.
- `artifactRoot`: the directory that holds the downloaded result artifacts (default `plans` for plan, `applies` for apply, relative to the working directory). Download them outside the checkout when the checked-out code is not trusted, because files committed in the repository could otherwise be read as results.

When `expectedPaths` is given, results for any other path are ignored with a warning, and a path with more than one result is reported as failed.

## GitHub Scripts CLI

A CLI tool designed to manage Terraform operations within a monorepo structure, located in `.github/tfman/cli`. It is implemented in Node.js and integrates seamlessly with GitHub Actions.

### Features

- **Dependency Management**: Scans the workspace to build a dependency graph of Terraform modules (`.tfdeps.json`).
- **Change Detection**: Analyzes Git diffs against the dependency graph to determine which Terraform roots need re-planning.
- **Target Selection**: Filters and validates specific target directories for manual execution.
- **Command Management**: Parses PR comments to trigger specific Terraform operations.

### Prerequisites

- Node.js 18+ (20+ recommended)
- Terraform CLI (required for `generate-deps`)

### Usage

The CLI is invoked via the `index.mjs` entry point.

```bash
node .github/tfman/cli/index.mjs <command> [options]
```

### Workspace and workflow outputs

The code directory and target repository are independent. `detect-changes`,
`select-targets`, and `operate-command` accept `--root <workspace>`.
When omitted, they discover the Git root from the current working directory,
preserving existing usage. An explicit root is resolved from the current working
directory and used as the workspace root without falling back to another repository.
The dependency graph is read from `<workspace>/.tfdeps.json`; Git change detection
runs in that workspace. Explicit `--deps-file` and `--output`
paths remain relative to the current working directory, not the code directory or
`--root`. `generate-deps --root` retains its existing behavior.
`write-result` continues to operate in the current Terraform root.

`detect-changes` and `select-targets` print a bare array unless `--output` is
provided, which writes a matrix file and suppresses stdout. To publish workflow
outputs, pipe stdout to `gh-scripts/write-outputs.mjs matrix`. The adapter appends:

- `matrix`: compact JSON in the form `{"include":[...]}`.
- `has-changes`: `true` when at least one root was selected, otherwise `false`.

An empty selection emits `{"include":[]}` and `has-changes=false`; callers should
skip matrix jobs when false. `operate-command` JSON can instead be piped to
`gh-scripts/write-outputs.mjs command`, which appends `command`, `done` as
`true`/`false`, `message`, `tf_targets_json`, and `matrix` as `{"include":[…]}` or
an empty string.

The adapter requires `GITHUB_OUTPUT`; missing output configuration, invalid JSON,
or output-write failures exit non-zero. Use Bash with `pipefail` so a CLI failure
also fails the step. These three CLI commands do not write GitHub outputs directly;
`write-result` retains its existing summary and output behavior.

The former `operate-command --github-output <file>` option is removed.
Update scripts and workflows together when copying a release; custom callers
must pipe command JSON to `gh-scripts/write-outputs.mjs command` instead.

For example, code installed outside the consumer repository can be called with
this Bash step (`GITHUB_OUTPUT` is provided by GitHub Actions):

```bash
set -o pipefail
node /opt/tfman/cli/index.mjs detect-changes \
  --root /work/infra --base <sha> --head <sha> | \
  node /opt/tfman/gh-scripts/write-outputs.mjs matrix
```

### Commands

#### 1. `generate-deps`

Scans all directories containing `.terraform-version` (Terraform roots) and analyzes their module/provider usage.

**Usage:**
```bash
node .github/tfman/cli/index.mjs generate-deps [--output <path>] [--ignore-file <path>] [--root <path>]
```

- `--output`: Path to the output JSON file (Default: `.tfdeps.json` in workspace root).
- `--ignore-file`: Path to the ignore file (Default: `.tfdepsignore` in workspace root).
- `--root`: Path to the root directory to scan (Default: workspace root).

**Note:** `generate-deps` uses `terraform modules -json` (Terraform 1.10+). Only when Terraform reports that the `modules` subcommand does not exist, it falls back to the `.terraform/modules/modules.json` manifest written by `terraform init`, so run `terraform init` in those roots first. If module or provider extraction fails for any root, the command exits non-zero and does not write a partial `.tfdeps.json`.

**Side effects:** for every root that has no `.terraform/` directory, the command runs `terraform init -backend=false -input=false` in that root, which downloads providers and modules and may take a while on first run. Roots that already have a `.terraform/` directory are used as-is; if that directory is stale (e.g. a module `source` changed but `init` was not re-run), delete it or run `terraform init` in that root before regenerating.

#### 2. `detect-changes`

Compares two Git commits (base and head) to identify changed files and maps them to affected Terraform roots using the dependency graph, including declared file dependencies in its optional `files` key. File consumers are combined with root and module matches.

**Usage:**
```bash
node .github/tfman/cli/index.mjs detect-changes --base <sha> --head <sha> [--deps-file <path>] [--output <path>]
```

- `--base`: Base commit SHA.
- `--head`: Head commit SHA.
- `--deps-file`: Path to the dependency graph file (Default: `.tfdeps.json` in the workspace root). If a path is given explicitly and is empty or cannot be read, the command exits with an error instead of falling back to the default.
- `--output`: If provided, writes `{ "include": [...] }` JSON to the given path. If omitted, prints the bare array (`[{ "path": ..., "providers": [...] }, ...]`) to stdout without the `include` wrapper, so callers must wrap it in `include` or pipe it to `gh-scripts/write-outputs.mjs matrix` for workflow outputs. Any failure exits non-zero with the error on stderr.

#### 3. `select-targets`

Validates a list of target directories against the known roots in `.tfdeps.json` and formats them for a GitHub Actions matrix.

**Usage:**
```bash
node .github/tfman/cli/index.mjs select-targets --targets "dir1 dir2" [--output <path>]
```

- `--targets`: Space-separated list of target directories.
- `--output`: If provided, writes `{ "include": [...] }` JSON to the given path. If omitted, prints the bare array (`[{ "path": ..., "providers": [...] }, ...]`) to stdout without the `include` wrapper, so callers must wrap it in `include` or pipe it to `gh-scripts/write-outputs.mjs matrix` for workflow outputs. Any failure exits non-zero with the error on stderr.

#### 4. `operate-command`

Parses a PR command comment (e.g., `$terraform apply app/dev`) and prepares the execution context.

**Usage:**
```bash
node .github/tfman/cli/index.mjs operate-command \
  --comment-body "<body>" \
  --base-sha <sha> \
  --head-sha <sha> \
  --base-ref <base-branch>
```

- `--roles`: Optional JSON array of roles. `apply` requires the string `"applier"`; invalid JSON or a non-array is treated as no roles. Omitting this option preserves behavior without a role gate. `plan` is unaffected.
- `--actor`: Optional login used in the permission-denied message.
- `--base-ref`: PR base branch name (`baseRefName`), **required for `apply`**. Missing or blank values return `done: true` with a could-not-verify rejection. The CLI fetches the latest base tip and completes shallow history before checking whether `--head-sha` contains it. Confirmed stale branches receive the missing commit count; fetch or verification failures receive a could-not-verify message with details only on stderr. The check runs after the role check and before target selection, so explicit targets and `-target` do not bypass it. `plan` and `help` do not require this option.

**Output contract:** the command always prints a single JSON object to stdout and exits 0, even when the comment is invalid or no targets match — the workflow reads `done` and `message` to decide whether to post a reply instead of relying on the exit code:

```json
{ "command": "plan" | "apply" | "help" | "error", "targetDirs": [...], "tfTargets": [...], "message": "...", "done": true | false }
```

- `done: true` means there is nothing to execute (help, parse error, denied apply, stale branch, or no matching targets) and `message` should be posted to the PR as-is. The workflow resolves roles from `APPLIERS` and passes them via `--roles`/`--actor`. When `--roles` is given, the CLI rejects `apply` for non-appliers with `done: true` before selecting targets. The `run` job still re-checks roles before `terraform apply` as defense in depth.
- Only the **first line** of the comment body is parsed; anything after the first newline is ignored.
- A non-zero exit happens only for missing required arguments or an internal failure.

#### 5. `write-result`

Writes artifact metadata, a Job Summary, and artifact naming outputs for a Terraform result.

```bash
cd <terraform-root>
node <path-to>/.github/tfman/cli/index.mjs write-result \
  --path <terraform-root> --command plan --outcome success
```

- `--path`: Required Terraform root relative path.
- `--command`: Required `plan` or `apply`; selects `plan.txt` or `apply.txt` in the working directory.
- `--outcome`: Required string; only `success` is successful, and all other values become `failure`.

The command reads the current working directory and the `GITHUB_STEP_SUMMARY` / `GITHUB_OUTPUT` environment variables directly. If the log exists and `GITHUB_STEP_SUMMARY` is non-empty, it appends a Plan/Apply heading and fenced log content capped at 900,000 bytes, with embedded triple backticks replaced by `~~~`. When `GITHUB_OUTPUT` is non-empty, it appends `clean_path` and `artifact_name`.

Always writes `info.json` in the working directory with `path` and normalized `outcome`. `clean_path` replaces slashes with hyphens and appends the first eight lowercase SHA-256 hex characters of the exact path. `artifact_name` is `<command>-<clean_path>`, preserving artifact download patterns.

#### 6. `check-base-ancestry`

Thin adapter over the same base refresh and ancestry check used by `operate-command`. PRComment's `run` job calls it immediately before `terraform apply` to detect base changes since setup.

```bash
node <path-to>/.github/tfman/cli/index.mjs check-base-ancestry \
  --base-ref <base-branch> --head-sha <sha>
```

- `--base-ref`: Required base branch name. The CLI refreshes `refs/remotes/origin/<base-ref>` and completes shallow history for the base and pinned head before comparing them.
- `--head-sha`: Required commit to check.
- `--root`: Optional repository root (defaults to the current directory).

Exits 0 and prints nothing when the commit contains the base tip. Otherwise it exits 1 with one of the same messages `operate-command` uses: the stale-branch message (confirmed behind, with the commit count), or the could-not-verify message when the ref cannot be resolved or git fails (details on stderr; it never claims the branch is behind).

### Configuration Files

#### `.tfdeps.json`
Generated by `generate-deps`. Maps each Terraform root to its local module dependencies and provider requirements. Its optional `files` key copies declarations from `.tfdepsextra.json`, sorted by path with selectors preserved as authored.

Only modules that resolve to a directory inside this repository are recorded as dependencies: relative `source` paths (`./…`, `../…`) and `git::` / `github.com/…` sources whose host, owner and repository name exactly match the `origin` remote and that are not pinned with `?ref=`. Modules from other repositories, registry modules, and ref-pinned sources are not tracked, because changes in this working tree do not affect them.

#### `.tfdepsextra.json`
Manual-only declarations of files read outside Terraform root/module directories. Add a declaration when using `file()`, `templatefile()`, `fileset()`, `filebase64()`, `yamldecode(file())`, or similar functions to read such inputs. `generate-deps` never creates this file.

```json
{"files": [
  {"path": "envs/hoge/hoge.json", "usedIn": ["envs/hoge/*"]},
  {"path": "officeIPs.json", "usedIn": ["*"]}
]}
```

The first entry selects dev/stage/prod roots directly under `envs/hoge`; the second selects all known roots. Entries must have unique paths and non-empty arrays of selectors.

Paths and selectors are repo-relative POSIX paths. Both are limited to 64 path segments and 255 characters per segment, excluding a trailing slash from the segment count. Each segment must match `[A-Za-z0-9][A-Za-z0-9._-]*`, except that `*` may appear anywhere (including at the start) and matches within one segment. A whole segment `**` matches zero or more segments; embedded `**` is invalid. Absolute paths, empty segments, leading dots/underscores/hyphens, `.`/`..`, backslashes, whitespace, Unicode, and other characters are rejected. A file path may end in one `/` for a literal directory prefix; wildcards are not allowed with the trailing slash; use `dir/**` to match all descendants. Selectors may not end in `/`. Literal paths match exactly; glob patterns match the entire path. The bare selector `*` selects all roots, including nested roots. `envs/hoge/*` excludes `envs/hoge/dev/aoai`, while `envs/hoge/**` includes it.

After editing declarations, re-run `generate-deps`, just as for module dependency changes; this is not enforced. Empty or absent declarations omit `files` from the generated output. Changes to `.tfdeps.json` or `.tfdepsextra.json` alone do not trigger plans. Roots excluded by `.tfdepsignore` are silently not selected. Selectors matching zero known roots only produce a warning during generation; detection is silent.

#### `.tfdepsignore`
Dependency scanning ignore rules.

- Format: whitespace-separated patterns. **Recommended:** one pattern per line.
- Blank lines are ignored.
- Lines starting with `#` are treated as comments.
- Patterns are **not** globs (`*` and `?` have no special meaning). A pattern matches a directory when it equals the directory's name at any depth (`node_modules` skips every `node_modules/`), or when it equals or is a path prefix of the directory's path relative to the workspace root (`envs/legacy` skips `envs/legacy/` and everything under it, but not `envs/legacy-v2/`).
- Matched directories are skipped entirely, including any Terraform roots inside them.

Example:

```text
.git
.github
.terraform
node_modules
```

## Terraform CLI verification

The installer verifies GPG-signed SHA256SUMS against the pinned HashiCorp primary fingerprint, then checks the downloaded zip's SHA256 before extracting Terraform. Every error fails closed. Only Linux amd64 and arm64 are supported; runners require Node.js, gpg, and unzip. See [signing key rotation](../tfman/keys/README.md) for the pinned key and rotation procedure.

The runner, earlier steps and Actions in the job, PATH and environment variables, the code under `.github/tfman/`, and the workflow files themselves are trusted. Verification defends against tampering with the download/distribution path (the releases host, mirrors, and MITM) and unexpected release content. It does not defend against an attacker who can already run code in the job or modify the repository; branch rulesets and required review cover that boundary. No online key-revocation check is performed: the pinned key file is the revocation authority. Supported versions are versions published with that signature file (`.72D7468F.sig`).
