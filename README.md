# My Bespoke Terraform CI/CD Masterpiece (Multi-Cloud, Multi-Account, Monorepo)

A reference implementation for managing Terraform at scale with GitHub Actions.

---

## The Problem: Terraform at Scale is a Nightmare

When you start with Terraform, a single state file and a `terraform apply` command is fine. But as your organization grows — more environments, more cloud accounts, more teams — that simple workflow falls apart fast.

| Pain Point | What Actually Happens |
|---|---|
| **Which environments did I break?** | A module change touches 6 roots. You manually run plan on each. You miss one. It breaks in production. |
| **The plan was green yesterday...** | Someone applied a manual change directly. The code and reality are out of sync. You find out during the next outage. |
| **Who approved this apply?** | Anyone with repo access can apply. No audit trail. No guardrails. |
| **Multi-account credentials are a mess** | You maintain a sprawling secrets config. Rotating credentials is an all-day task. |
| **The plan output is buried in logs** | Reviewers can't tell what's actually changing. They rubber-stamp PRs. Surprises happen. |
| **CI takes 20 minutes for a 2-line change** | All 30 environments plan sequentially. The queue backs up. Everyone waits. |

This repository addresses all of these.

---

## What You Get

### Smart Change Detection — Plan Only What Changed

A dependency graph (`.tfdeps.json`) maps every Terraform root to the modules it uses. When a PR modifies `modules/networking`, the pipeline automatically identifies and plans only the roots that consume that module — not all 30 environments.

```
PR changes: modules/networking/main.tf
    ↓
Dependency graph lookup
    ↓
Affected roots: environments/prod-us, environments/prod-eu, environments/staging
    ↓
terraform plan × 3 (in parallel)    ← Only these. Nothing else.
```


### Parallel Execution — Finish in Minutes, Not Hours

Every affected environment runs as an independent GitHub Actions matrix job. Three roots run in parallel and finish together. Thirty roots? Still fast. The pipeline scales horizontally with your infrastructure.

Note: GitHub Actions matrix has practical limits (e.g., up to 256 jobs per workflow run). Very large monorepos may need workflow sharding or hierarchy.

### Drift Detection — Catch Reality Diverging from Code

Infrastructure drift is easy to miss. A manual hotfix, a cloud console click, an auto-scaling event — these all diverge your actual state from your Terraform code. Left unchecked, the next `terraform apply` produces surprises.

The scheduled `DriftDetection` workflow runs `terraform plan` across **all** environments on a regular cadence. If any plan shows a diff, the workflow fails. Slack notifications are optional via GitHub notifications/Slack subscription (see the Slack integration section).

### PR-First Workflow — Review Infrastructure Like Code

`terraform plan` output lands directly in your PR as a formatted comment. Every reviewer sees exactly what changes before they approve. Old plan comments are replaced automatically — no noise, no confusion about which result is current.

```
environments/prod-us  │ +2 to add, ~1 to change, 0 to destroy
environments/staging  │ +2 to add, ~1 to change, 0 to destroy
```

Collapsible details. Change counts at a glance. Full output is posted inline when it fits the comment size limit; otherwise, only the summary table is posted with a link to the workflow run summary. The table itself is trimmed with an omission row only if it still exceeds the limit. The workflow run summary holds up to about 900 KB per root; the complete `plan.txt`/`apply.txt` files are in the run artifacts (retained for 1 day). Infrastructure review becomes as natural as code review.

### ChatOps — Apply from the PR Comment Thread

No need to leave the PR to trigger an apply. Comment directly:

```
$terraform apply
$terraform apply environments/prod-us environments/prod-eu
$terraform plan environments/staging
$terraform apply -target=aws_instance.web
$terraform apply -target aws_instance.web
$terraform apply -target aws_instance.web -target module.vpc
$terraform apply environments/prod-us -target=aws_instance.web -target=module.vpc
$terraform help
```

The pipeline parses the command, validates the targets, checks permissions against `APPLIERS` before any Terraform code runs, executes the operation, and posts the result — all in the same thread. Full audit trail in the PR history.

Note: directory targets must match Terraform root paths in `.tfdeps.json` (i.e., `dirs[].path`, relative to the repository root). Resource addresses for `-target` follow standard Terraform address syntax (e.g., `aws_instance.example`, `module.frontend`, `aws_instance.web[0]`, `aws_instance.web["blue"]`). Both `-target=<resource>` and `-target <resource>` (space-separated) forms are supported.

### Role-Based Access Control — Not Everyone Should Apply

| Role | Permissions | Assignment |
|---|---|---|
| `planner` | `terraform plan` only | Default for all users |
| `applier` | `terraform plan` + `terraform apply` | Listed in `APPLIERS` variable |

Update `APPLIERS` in GitHub repository settings. No code changes required. Add or revoke production access in seconds.

Note: `APPLIERS` is a repo-wide allowlist (coarse-grained). If you need per-environment RBAC, you’ll need additional policy/design.

### OIDC Authentication — No Long-Lived Credentials

Every environment authenticates to its cloud provider using OIDC. No static AWS access keys. No service account JSON files rotting in secrets. Each environment's `.env` (in `.github/env.d/`) specifies exactly which IAM role to assume, which subscription to target, which workload identity provider and service account to use.

Multi-account AWS? Each environment assumes its own role. Multi-cloud? Each environment configures its own provider. The pipeline detects the required provider from the dependency graph and sets up authentication automatically.

### Version Pinning Per Environment — No Surprise Upgrades

A `.terraform-version` file in each environment root pins the exact Terraform version. `environments/legacy` can run 1.5.7 while `environments/greenfield` runs 1.14.5 — simultaneously, in the same pipeline. Upgrade on your own schedule.

---

## Architecture Overview

```
GitHub Event (PR open/update, comment, schedule, manual dispatch)
         │
         ▼
┌────────────────────────────────-─┐
│  detect-changes / select-targets │  ← CLI: git diff × .tfdeps.json
└───────────────────────────────-──┘
         │  affected roots list
         ▼
┌─────────────────────────────────-┐
│  GitHub Actions Matrix           │  ← One job per root (parallel)
│  ┌──────────┐  ┌──────────┐      │
│  │  root-A  │  │  root-B  │      │
│  │  plan/   │  │  plan/   │      │
│  │  apply   │  │  apply   │      │
│  └──────────┘  └──────────┘      │
└─────────────────────────────────-┘
         │  artifacts (per job)
         ▼
┌────────────────────────────────-─┐
│  Aggregate & Post Results        │  ← Single PR comment with all results
└────────────────────────────────-─┘
```

### Workflows at a Glance

| Workflow | Trigger | What It Does |
|---|---|---|
| **PRReview** | PR created / updated | Detects changed roots → plans in parallel → posts comment |
| **PRComment** | PR comment `$terraform ...` | Parses command → validates auth → runs plan/apply → posts result |
| **ManualOps** | `workflow_dispatch` | Runs plan/apply for specified targets with auth check |
| **DriftDetection** | Schedule (+ manual) | Plans all roots → fails on drift (Slack optional) |

---

## Directory Structure

```
.
├── environments/          # Terraform root modules (one per env/account)
│   ├── test1/
│   │   ├── main.tf
│   │   └── .terraform-version   ← Required: pins TF version
│   └── test2/
├── modules/               # Shared Terraform modules
├── .github/
│   ├── env.d/             # Per-environment CI config (.env files)
│   ├── workflows/         # GitHub Actions workflow definitions
│   └── tfman/             # tfman scripts (self-contained, mirrored by deploy-tfman)
│       ├── cli/           # Node.js CLI (generate-deps, detect-changes, …)
│       ├── gh-scripts/    # Actions runtime scripts (comment posting)
│       ├── lib/           # Shared logic
│       └── tests/         # node:test suites for the above
├── .tfdeps.json           # Generated dependency graph (commit this)
└── .tfdepsignore          # Ignore patterns excluded from dep scanning
```

\* `.github/env.d/<path>/.env` is optional. If the file is missing, workflows will log a skip message and continue.

---

## State & Backend (Important)

- This repository may include sample `terraform.tfstate` / `terraform.tfstate.backup` files for demonstration.
- In real projects, do **not** commit state files. Configure a **remote backend** (e.g., S3 + DynamoDB, Terraform Cloud, AzureRM backend) and keep state out of git.
- The included `.gitignore` already ignores `terraform.tfstate.*`.

`.tfdepsignore` format:

- Whitespace-separated patterns (recommended: one pattern per line)
- Blank lines are ignored
- Lines starting with `#` are comments

---

## Adopting This in Your Repository

> [!TIP]
> If you have access to a tfman checkout and an agent runtime that supports skills, you can use the bundled **`deploy-tfman`** skill to open a PR that copies the scripts and workflows into your repository automatically. See [Quick start with an AI agent](#quick-start-with-an-ai-agent).

### 1. Prerequisites

- Node.js 18+ (20+ recommended)
- Terraform CLI
- GitHub repository with Actions enabled

### 2. Copy the tfman scripts and workflows

Copy `.github/tfman/` (excluding `.github/tfman/tests/`, which is maintainer-only and never ships) and the workflow files listed in `deploy-tfman`'s `SKILL.md` (`WORKFLOW_FILES`) from this repository into your own. If you have access to a tfman checkout and an agent runtime that supports skills, the bundled `deploy-tfman` skill does this for you — see [Quick start with an AI agent](#quick-start-with-an-ai-agent).

### 3. Create your Terraform environments

Create a directory for each Terraform root under `environments/`. Each directory requires:

- Terraform configuration files (e.g., `main.tf`)
- `.terraform-version` **(required)** — pins the Terraform version; environments without this file are ignored by the pipeline
- `.github/env.d/<path>/.env` *(optional\*)* — loaded automatically before each CI job; used to configure per-environment cloud credentials via OIDC

\* Note: If `.env` is missing, the workflow logs ".env not found, skipping" and continues. Empty files and files containing only comments or whitespace also continue without adding variables.

Example `.env` for AWS (placed in `.github/env.d/<path>/.env`):

```
AWS_PLAN_ROLE_ARN=arn:aws:iam::<account-id>:role/<plan-role-name>
AWS_ROLE_ARN=arn:aws:iam::<account-id>:role/<role-name>
AWS_REGION=<region>
```

`AWS_PLAN_ROLE_ARN` is used by every `terraform plan` (PRReview, PRComment plan, ManualOps plan, DriftDetection) and should be a read-only role; `AWS_ROLE_ARN` is used only by `apply`. `AWS_PLAN_ROLE_ARN` is optional: when it is empty or unset, `plan` falls back to `AWS_ROLE_ARN`, so existing roots keep working, and the run shows a warning for each root that still relies on the fallback. The fallback is temporary and will be removed once all roots define it. Set it to a read-only role to separate plan from apply. To find roots that have not been migrated yet: `grep -rL AWS_PLAN_ROLE_ARN .github/env.d --include=.env`.

Example `.env` for Azure (placed in `.github/env.d/<path>/.env`):

```
ARM_CLIENT_ID=<client-id>
ARM_TENANT_ID=<tenant-id>
ARM_SUBSCRIPTION_ID=<subscription-id>
```

For multi-subscription setups — where each `provider "azurerm"` (or `azuread`/`azapi`) block pins its own `subscription_id` via an alias — leave `ARM_SUBSCRIPTION_ID` empty and set `ARM_ALLOW_NO_SUBSCRIPTIONS=true`. This lets the `azure/login` step succeed without binding a default subscription, while Terraform selects the correct one per provider block. `ARM_ALLOW_NO_SUBSCRIPTIONS` is optional; if unset it defaults to `false`.

Example `.env` for GCP (placed in `.github/env.d/<path>/.env`):

```
GCP_WORKLOAD_IDENTITY_PROVIDER=projects/<project-number>/locations/global/workloadIdentityPools/<pool-id>/providers/<provider-id>
GCP_SERVICE_ACCOUNT=<service-account-email>
```

### 4. Configure cloud provider authentication

Use OIDC-based authentication (no long-lived credentials):

- **AWS**: Create an IAM Role with a GitHub OIDC trust policy and reference it in `.github/env.d/<path>/.env`
- **Azure / GCP**: Configure the corresponding OIDC credentials in `.github/env.d/<path>/.env`

### 5. Generate the dependency graph

Run once to scan all Terraform roots and build the dependency graph:

```bash
node .github/tfman/cli/index.mjs generate-deps
```

Commit the generated `.tfdeps.json`. Re-run whenever the graph inputs change:

- a Terraform root is added, removed, or moved
- a root starts or stops using a local module (any `module` block whose `source` points inside the repository)
- a root's provider set changes (a provider is added to or removed from `.terraform.lock.hcl`)

Git module sources are matched against the host, owner and repository name of the `origin` remote; sources pinned with `?ref=` are excluded.

Change detection and cloud authentication read this file, so a stale graph means a changed module may not trigger its consumers, or a root may run without the credentials its new provider needs.

> [!NOTE]
> `generate-deps` uses `terraform modules -json` (Terraform 1.10+). Only when Terraform reports that the `modules` subcommand does not exist, it falls back to the `.terraform/modules/modules.json` manifest written by `terraform init`, so run `terraform init` in those roots first. If module or provider extraction fails for any root, the command exits non-zero and does not write a partial `.tfdeps.json`.

> [!TIP]
> For reproducible provider selection (and better CI caching), commit each root's `.terraform.lock.hcl` after running `terraform init`.

This file drives two critical behaviors:
- **Change detection**: determines which roots are affected by a PR's changes
- **Drift detection**: provides the list of all roots to plan on a schedule

### 6. Configure operator permissions

Go to **Settings > Secrets and variables > Actions > Variables** and create `APPLIERS`:

```json
["your-github-username"]
```

Users not listed default to `planner` (plan only). If `APPLIERS` is not set, apply operations are blocked for all users.

`plan` runs with the same cloud identity as `apply` unless the OIDC role's trust policy / permissions are scoped; use a read-only role or a separate role for plan where possible.

> [!IMPORTANT]
> The `applier` role is required for `ManualOps` and `PRComment` workflows to execute `apply`.

### 7. (Recommended) Require up-to-date branches before merging

A PR plan becomes stale the moment new commits land on the base branch. Merging a stale plan can produce unexpected changes.

Prevent this by enabling **"Require branches to be up to date before merging"**:

1. Go to **Settings > Rules > Rulesets** (or **Settings > Branches** for classic protection)
2. Create or edit the ruleset targeting your main branch
3. Enable **"Require branches to be up to date before merging"**
4. Save

### 8. (Optional) Slack integration (via GitHub → Slack subscription)

```
/github subscribe <org>/<repo> workflows:{name: "DriftDetection,PRReview,ManualOps,PRComment"}
```

---

## CLI Reference

The CLI lives in `.github/tfman/cli/` and is used both by the workflows and locally.

```bash
node .github/tfman/cli/index.mjs <command> [options]
```

| Command | Description |
|---|---|
| `generate-deps` | Scan all Terraform roots and generate `.tfdeps.json` |
| `detect-changes --base <sha> --head <sha>` | Map a git diff to affected roots |
| `select-targets --targets "dir1 dir2"` | Validate and format targets for the matrix |
| `operate-command --comment-body "..." --base-sha ... --head-sha ...` | Parse a PR comment command |
| `write-result --path <root> --command <plan\|apply> --outcome <outcome>` | Write result metadata and the Job Summary |

For full option details, see [`.github/workflows/README.md`](.github/workflows/README.md). For maintainer-only tooling (linting the workflows themselves, running the test suite, the e2e test driver), see [`CONTRIBUTING.md`](CONTRIBUTING.md).

---

## Quick Start with an AI Agent

The repository ships a [`deploy-tfman`](.agents/skills/deploy-tfman/SKILL.md) skill at [`.agents/skills/deploy-tfman/`](.agents/skills/deploy-tfman/) that an AI coding agent (Claude Code, etc.) can run from inside a tfman checkout to open a pull request that mirrors `.github/tfman/` (excluding tests) and the allowlisted `.github/workflows/` files into your target repository.

### How to use it

1. Ask your agent to deploy tfman to the target repository:

   ```
   Deploy tfman to myorg/my-infra-repo.
   ```

   ```
   tfman の最新を myorg/my-infra-repo に PR で提案して。
   ```

   The agent will clone the target, create a branch, copy files from the local tfman tree, and open a pull request.

2. Review and merge the PR. Same-named workflow files in the target are overwritten — check the diff for any local customizations before merging.

---

## Why This Over Alternatives?

| Feature | This Repo | Atlantis | HCP Terraform (Terraform Cloud) | OpenTaco (Digger) | Custom Scripts |
|---|---|---|---|---|---|
| Monorepo change detection | ✅ Dependency-aware | ⚠️ Directory-based by default (module-aware requires config) | ⚠️ Workspace working directory + trigger config required for monorepos | ⚠️ Config-driven (patterns/layers); not an auto dependency graph | ⚠️ Possible, but you build/maintain it |
| Parallel execution | ✅ Matrix per root | ⚠️ Parallel plan/apply is configurable | ✅ (org-level concurrency; 1 run/workspace) | ⚠️ Layer-based parallelism (requires config) | ⚠️ Possible, but you build/maintain it |
| Drift detection | ✅ Scheduled (Slack optional\*) | ⚠️ Not a built-in feature; requires surrounding automation | ✅ (typically paid tier) | ⚠️ Available, but typically requires additional components/integration | ⚠️ Possible, but you build/maintain it |
| PR comment ChatOps | ✅ | ✅ | ⚠️ PR-based workflows exist, but not PR-comment ChatOps | ✅ | ⚠️ Possible, but you build/maintain it |
| Zero new infrastructure | ✅ GitHub Actions only | ❌ Needs server | ❌ Needs SaaS | ⚠️ Often adds components beyond GitHub Actions | ✅ |
| Per-env version pinning | ✅ `.terraform-version` | ✅ | ✅ (workspace setting) | ✅ | ✅ |
| RBAC without extra tooling | ⚠️ `APPLIERS` allowlist (repo-wide) | ✅/⚠️ (server-side config) | ✅ (workspace-level RBAC) | ✅ (policy-based, e.g., OPA) | ⚠️ Usually needs VCS/CI policy + custom logic |

† `⚠️` means "achievable, but requires configuration / extra components / additional automation" — not "impossible".

\* Slack is not implemented inside the workflows (no webhook/bot). Use GitHub → Slack integration to subscribe to workflow notifications.

This repository runs entirely on GitHub Actions — no additional servers, no SaaS subscriptions, no new infrastructure to manage.

---

*For CI/CD pipeline details and CLI documentation, see [`.github/workflows/README.md`](.github/workflows/README.md).*
