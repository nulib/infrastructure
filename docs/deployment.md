# NUL RDC infrastructure: deployment method and order

How to deploy each piece, and the order that the dependencies require. Read
[architecture.md](architecture.md) first for what the pieces are.

This was derived from the code, workflows and Makefiles as of 2026-12-16. No deploy was
run to test it. Steps marked **(unverified)** could not be confirmed from the code
alone.

`iiif-server` cannot currently be deployed to production as committed. It is flagged
where it appears below and listed with file references in
[known-issues.md](known-issues.md).

## 1. What is automated and what is not

| What | How it is deployed |
| --- | --- |
| Every Terraform root (this repo, meadow, avr, arch, dc-nextjs, others) | By hand from a workstation or dev box. No CI job plans or applies Terraform anywhere |
| `iiif-server`, `fixity`, Meadow's ingest pipeline (SAM) | By hand |
| `dc-api-v2` (SAM) | GitHub Actions on push to `deploy/*` or `main` |
| Meadow, AVR, Arch application images | GitHub Actions: build, push to ECR, run migration task, force ECS redeploy |
| `dc-nextjs` application | AWS Amplify builds on push to the configured branch |

The practical consequence: **a merge deploys application code only.** Any change to
infrastructure, Lambda code in a manual SAM stack, task definitions, environment
variables, SSM settings or secrets needs someone to run Terraform or SAM by hand, before
or after the merge as the change requires.

### Branch to environment

| Repo | Staging | Production | Build only, no deploy |
| --- | --- | --- | --- |
| meadow | `deploy/staging` | `main` | `build/<name>` |
| dc-api-v2 | `deploy/staging` | `main` | |
| dc-nextjs | `deploy/staging` (Amplify) | `main` (Amplify) | |
| avr | `nu/deploy/staging` | `nu/deploy/production` | `nu/build/<env>` |
| arch | `deploy/staging` | `main` | `build/<env>` |
| infrastructure | none; nothing deploys from any branch | | |

Other `deploy/<name>` branches deploy a named tenant into the staging account:
`deploy/meadow-ai` for Meadow, `deploy/prototype` for dc-api-v2.

## 2. Prerequisites for any manual deploy

1. **Sibling checkouts.** Clone under one parent directory, because symlinks and some
   templates use relative paths:
   - `infrastructure`, `tfvars`, and the application repo you are deploying
   - `serverless-iiif` (for `iiif-server`) and `serverless-fixity` (for `fixity`)
2. **Current tfvars.** `git pull` in `tfvars` before every deploy. A stale checkout
   silently reverts someone else's change.
3. **Toolchain.** `cd` into the repo so `mise` resolves `.tool-versions`. Check
   `terraform version` before trusting a plan.
4. **AWS credentials.** An SSO admin profile for the target account. The
   `nul-rdc-devtools` helpers assume profiles named `staging-admin` and
   `production-admin`.
5. **Symlinks.** `.tfvars` and `samconfig` files are gitignored. If a component
   directory lacks them, link them:

   ```bash
   ln -s ../../tfvars/infrastructure/core/staging.tfvars core/staging.tfvars
   ```

## 3. Standard procedures

### 3.1 Terraform component

The same for every Terraform root. Shown for `core` in staging, using the helper
functions from `nul-rdc-devtools/scripts/terraform-helpers.sh`.

```bash
cd ~/environment/infrastructure/core
```

```bash
terraform init -backend-config="bucket=nulterra-state-sandbox" -backend-config="region=us-east-1"
```

```bash
tfselect staging
```

```bash
tfplan
```

Read the plan. Then:

```bash
tfapply
```

What the helpers do:

- `tfselect <env>` exports `AWS_PROFILE=<env>-admin`, logs in with SSO if needed, and
  runs `terraform workspace select <env>`, creating the workspace if it does not exist.
- `tfplan` runs `terraform plan -var-file <workspace>.tfvars -out <workspace>.plan`.
- `tfapply` runs `terraform apply <workspace>.plan`.

Without the helpers:

```bash
export AWS_PROFILE=staging-admin && terraform workspace select staging && terraform plan -var-file staging.tfvars -out staging.plan
```

```bash
export AWS_PROFILE=staging-admin && terraform apply staging.plan
```

Rules:

- **The workspace name must match the environment and the profile.** Nothing stops you
  applying the `production` workspace with staging credentials. `tfselect` sets both
  together; if you set them separately, check `terraform workspace show` and
  `aws sts get-caller-identity` before applying.
- **`tfselect` creates a workspace if the name is new.** A typo makes an empty
  workspace, and the next plan proposes creating everything.
- **Always apply a saved plan**, never a bare `terraform apply`.
- **Do staging first**, then repeat for production.
- **Delete the `.plan` file afterwards.** Plan files contain every variable value,
  including secrets.
- Modules sourced from `git::https://github.com/nulib/infrastructure.git` are fetched at
  `init`. Run `terraform init -upgrade` to pick up a module change.

Single-workspace roots (`aws-developer-environment/common`, `dc-test-environment`) use
an auto-loaded `terraform.tfvars` and the `default` workspace.
`aws-developer-environment` uses the state bucket `nul-dev-environment-tfstate`.

### 3.2 SAM stack with one samconfig and several config-envs

Applies to `iiif-server`, `fixity` and Meadow's pipeline.

```bash
cd ~/environment/infrastructure/fixity
```

```bash
export AWS_PROFILE=staging-admin && sam build && sam deploy --config-env staging
```

`confirm_changeset` is on in these configs, so the deploy stops for you to approve the
changeset. Read it.

For Meadow's pipeline, use the Makefile from the repo root, which also fetches the
Lambda layers:

```bash
cd ~/environment/meadow
```

```bash
export AWS_PROFILE=staging-admin && make pipeline-deploy ENV=staging
```

For `iiif-server`, the template nests `../../serverless-iiif/package.yml`. That file
must exist in a sibling `serverless-iiif` checkout before `sam build`. How it is
produced is not recorded in this repo **(unverified)**.

The template also declares `C2PASecret` as a required parameter with no default, and
only the `staging` section of the samconfig sets it. A `production` or `meadow-ai`
deploy from the current template will fail until that parameter is added to those
sections.

### 3.3 dc-api-v2

Normal path: merge to `deploy/staging` or `main`. The workflow checks out `tfvars`,
links `samconfig.<env>.yaml`, runs `make build`, then
`sam deploy --no-confirm-changeset`.

Things the workflow does not catch:

- **A change only in `tfvars`** does not trigger a deploy. Run the "Deploy" workflow by
  hand (`workflow_dispatch`) on the right branch.
- **A change only under `mcp/`** or only to `docs/template.yaml` does not match the
  workflow's path filter. Dispatch the workflow by hand.

Manual deploy of a tenant with no deploy branch (`dc-test`, `meadow-ai`)
**(unverified; no Makefile target or document covers it)**:

```bash
cd ~/environment/dc-api-v2
```

```bash
make secrets
```

```bash
export AWS_PROFILE=staging-admin && make build && sam deploy --config-file samconfig.dc-test.yaml
```

If `make build` fails partway, run `make reset` before doing anything else. The build
temporarily rewrites `chat/template.yaml` and restores it only on success.

Per-developer stack:

```bash
make samconfig.$DEV_PREFIX.yaml WITH=CHAT,DOCS
```

```bash
make deploy
```

### 3.4 Application image (Meadow, AVR, Arch)

Merge to the deploy branch. The workflow:

1. builds the image and pushes it to ECR under a mutable tag (`latest` for Meadow, the
   environment name for AVR and Arch);
2. starts a one-off ECS task that runs database migrations;
3. immediately forces a new deployment of every service in the cluster.

The workflow does not wait for the migration task or check its result. **After any
deploy that includes a migration, check the migration task's logs** (`/ecs/meadow`,
`/ecs/avr`, `/ecs/arch`). A failed migration leaves new code running on the old schema
and the workflow green.

Rollback means reverting the commit and letting CI rebuild. Task definitions always
point at the mutable tag, so there is no previous revision to fall back to.

### 3.5 dc-nextjs

Merge to `deploy/staging` or `main`; Amplify builds and deploys. Environment variable
or Amplify configuration changes need Terraform in `dc-nextjs/terraform` (procedure
3.1), followed by a rebuild in Amplify for the new values to take effect.

## 4. Dependency order

This is the order for building an environment from nothing, and the order in which to
apply a change that spans several layers. For routine changes, see section 5.

```mermaid
flowchart LR
  A0["0. account prerequisites"] --> A1["1. core"]
  A1 --> A2a["2. data_services"]
  A1 --> A2b["2. solrcloud"]
  A1 --> A2c["2. configuration"]
  A2a --> A3["3. fcrepo"]
  A1 --> A4a["4. fixity"]
  A2a --> A4b["4. dc-api-v2"]
  A2c --> A4b
  A4b --> A4c["4. iiif-server"]
  A4b --> A5a["5. meadow pipeline"]
  A5a --> A5b["5. meadow terraform"]
  A4a --> A5b
  A4c --> A5b
  A5b --> A5c["5. meadow image"]
  A3 --> A6["6. avr, arch"]
  A2b --> A6
  A4b --> A7["7. dc-nextjs"]
  A5c --> A8["8. firewall, monitoring"]
  A6 --> A8
```

### Stage 0: account prerequisites

Resources that the code looks up but does not create. They must exist in the account
before `core` is applied:

- the state bucket and the SSO admin role
- IAM role `ecsTaskExecutionRole` and IAM policy `allow-ecs-exec`
- the bastion EC2 instance and its security group (`core` reads them as data sources)
- delegation of the environment's DNS zone from the parent zone

No repository examined creates these. Treat the list as incomplete **(unverified)**.

### Stage 1: core

Apply `core`. Then, by hand, push the Fedora 4 image to the new `fcrepo4` ECR
repository (`fcrepo4:4.7.5-s3multipart`); nothing builds it in CI.

To let a new repository deploy from GitHub Actions, add it to
`oidc_github_repositories` in `tfvars/infrastructure/core/<env>.tfvars` and apply
`core`.

### Stage 2: data_services, solrcloud, configuration

These three depend only on `core` and can be applied in any order.

- **data_services.** The apply invokes a Lambda that registers the embedding model in
  OpenSearch. If that fails, the `infrastructure/index` secret gets
  `embedding_model = "DEPLOY ERROR"` instead of failing the apply. Check the secret
  after the first apply.
- **solrcloud.** Terraform rolls ZooKeeper members one at a time, then Solr. After any
  Solr rollout, invoke `<namespace>-solr-utils` with `{"operation": "solr:prune-dead"}`
  to remove the old tasks' replicas. See `solrcloud/README.md`.
- **configuration.** Writes `infrastructure/ezid`, `infrastructure/nusso` and
  `infrastructure/azure_openai` from tfvars.

### Stage 3: fcrepo

Needs `core`, `data_services` and the Fedora 4 image.

The apply invokes the `db-user` Lambda from `data_services` to create the `fedora4`
and `fedora6` database users, so `data_services` must be fully applied first.

`fcrepo` was repaired on 2026-12-16 after a period in which `main` could not be
planned. The first plan in each workspace after that repair deserves a careful read: it
should show at most an in-place update to each ECS service's security groups. Anything
that replaces a database user, a task definition's database settings or a bucket means
the deployed state does not match `main`; stop and investigate before applying.

### Stage 4: fixity, dc-api-v2, iiif-server

- **fixity** has no dependencies beyond the sibling `serverless-fixity` checkout. It
  must exist before Meadow's Terraform.
- **dc-api-v2** needs `infrastructure/index` (stage 2) and `infrastructure/nusso`
  (stage 2). Its samconfig also names Meadow's pyramid and streaming buckets and
  MediaConvert resources; these are only names and ARNs at this point and need not
  exist yet. It writes `config/dcapi`.
- **iiif-server** needs the DC API endpoint and the same token secret as dc-api-v2
  (`ApiTokenKey` must equal `ApiTokenSecret`), the certificate ARN, and the pyramid
  bucket name. It writes `infrastructure/iiif`.

The pyramid bucket is looked up, not created, by Meadow in staging and production
(`create_pyramid_bucket` is false). No repository examined creates it, so on a new
environment it has to be created before stage 5 **(unverified)**.

### Stage 5: Meadow

Strictly in this order:

1. **Pipeline (SAM).** `make pipeline-deploy ENV=<env>`. Resolves
   `config/dcapi:base_url` at deploy time, so dc-api-v2 must already be deployed.
   Creates `config/meadow-pipeline` and the `StreamAuthorizerArn` output.
2. **Terraform** in `meadow/infrastructure/deploy`. Reads the pipeline stack and the
   fixity stack by name; fails if either is missing. Creates the ECS cluster, services
   and task definitions, and `config/meadow`.
3. **Image.** Merge to `deploy/staging` or `main`. On a brand-new environment the ECS
   services created in step 2 cannot start until an image exists in ECR; push to a
   `build/<name>` branch first, or expect the services to fail until the first deploy
   completes.
4. **Post-deploy tasks** from the production pull request template (reindexing, pipeline
   setup), when the release calls for them.

Meadow reads `infrastructure/iiif`, `infrastructure/index`, `infrastructure/ezid`,
`infrastructure/nusso`, `infrastructure/firewall` and `config/dcapi` at boot, so stages
2 and 4 must be complete. `infrastructure/firewall` comes from stage 8; see the note
there.

### Stage 6: AVR and Arch

Need `core`, `data_services`, `fcrepo` and `solrcloud`.

1. AVR only: put the CloudFront signing private key in SSM at
   `/avr/Settings/streaming/signing_key` (SecureString), and make sure the `ffmpegLayer`
   Lambda layer exists.
2. Terraform in `<app>/terraform`. Needs `npm` locally to package the Lambdas.
3. Merge to the deploy branch for the image. The migration task also uploads the Solr
   configuration and creates the collection.

Arch's Terraform was repaired on 2026-12-16 (it referenced a removed `data_services`
output, as `fcrepo` did). Read the first plan in each workspace carefully.

Arch does not pin a Terraform version. Check `terraform version` after `cd`-ing into
`arch/terraform` and use that same version for `init`, `plan` and `apply`; a mismatch
shows up as "Backend initialization required ... Backend configuration block has
changed" that `terraform init` does not appear to fix.

### Stage 7: dc-nextjs

Needs the DC API endpoint. Terraform in `dc-nextjs/terraform`, then Amplify builds on
the next push. The tfvars also carry `next_public_opensearch_model_id`, which is a copy
of the model ID that `data_services` registers.

### Stage 8: firewall, monitoring, and the rest

- **firewall.** Its tfvars list the load balancer ARNs for Meadow, AVR and Arch, so it
  is applied after them. It also creates `infrastructure/firewall`, which Meadow reads.
  On a new environment that is circular: apply `firewall` once with `resources` empty
  to create the secret, deploy the applications, then add the ARNs and apply again
  **(unverified whether Meadow fails to boot without the secret; it reads the
  `security_header` key with an empty default)**.
- **monitoring.** Its tfvars list load balancer names and ECS service names.
- **aws-scaling** (staging): the nightly scale-down and morning scale-up.
- **switchboard** (production): legacy hostname redirects.

### Circular references

All of these are satisfied by deploying in the order above and then, where noted,
deploying one piece a second time.

| Cycle | Resolution |
| --- | --- |
| Meadow reads `infrastructure/firewall`; firewall needs Meadow's load balancer | Apply firewall twice, as above |
| dc-api-v2's MCP function reads `config/meadow` and `infrastructure/iiif`; both are created later | MCP falls back to hard-coded production URLs until the secrets exist. No redeploy needed; the next cold start picks them up |
| iiif-server needs the DC API endpoint; dc-api-v2's MCP reads the IIIF secret | The endpoint is a known hostname, so iiif-server can deploy second |
| Meadow's ECS services need an image; the image workflow needs the cluster | Push a `build/` branch before Terraform, or tolerate failing services until the first deploy |

## 5. Routine changes: what to redeploy

| If you change | Deploy | Then also |
| --- | --- | --- |
| A `core` output that others read | `core` | Plan every consumer (section 4.1 of architecture.md); apply those with changes |
| VPC, subnets, DNS zones | `core` | As above |
| Aurora settings | `data_services` | Nothing, unless the endpoint changes; then Meadow, AVR and Arch Terraform, because each stores the endpoint in its own secret or task definition |
| Embedding model | `data_services` | Update `next_public_opensearch_model_id` in `tfvars/dc-next` and apply `dc-nextjs/terraform`; restart Meadow; dc-api-v2 picks it up on cold start |
| Solr or ZooKeeper image or sizing | `solrcloud` | `solr:prune-dead` |
| EZID, NUSSO or Azure OpenAI credentials | `configuration` | Restart Meadow; update any app tfvars that hold their own copy |
| DC API token secret | `tfvars/dc-api` and deploy dc-api-v2 | Same value in `tfvars/iiif-server` and deploy `iiif-server`; `tfvars/aws-developer-environment/common` and apply it; restart Meadow |
| IIIF viewer function, C2PA layer, cache policy | `iiif-server` | |
| IIIF hostname | `iiif-server` | Restart Meadow; dc-api-v2 on cold start; `dc-nextjs` has IIIF hosts in `next.config.js` |
| A Meadow pipeline Lambda | Meadow pipeline (SAM) | Restart Meadow only if a function ARN changed |
| Meadow's stream authorizer | Meadow pipeline (SAM) | Meadow Terraform, to point CloudFront at the new Lambda version |
| Meadow environment variable, task size, bucket, queue | Meadow Terraform | Force a new deployment of the service |
| Meadow index schema (`app/lib/meadow/indexing/`) | Merge to Meadow; CI triggers a full reindex | Matching changes in dc-api-v2 and dc-nextjs, deployed in an order that keeps readers compatible |
| A dc-api-v2 parameter | `tfvars/dc-api` | Dispatch the Deploy workflow by hand |
| An AVR or Arch setting in SSM | App Terraform | Force a new deployment; settings are read at boot |
| A new application database | Invoke the `db-user` Lambda from the app's Terraform | |
| A new load-balanced application | App Terraform | Add to `firewall` `resources` and `monitoring` tfvars; apply both |
| A new repo that deploys from GitHub Actions | `core` (`oidc_github_repositories`) | |
| Any secret consumed by a Lambda | The writer | Lambdas read secrets on cold start; force one by publishing a new version or wait |

## 6. Release procedures by application

### Meadow

1. Merge feature pull requests into `deploy/staging`. CI deploys to staging.
2. If the release changes pipeline Lambdas or Terraform, apply those to staging by hand
   (stage 5 order).
3. A draft pull request "Deploy vX.Y.Z to production" from `deploy/staging` to `main`
   already exists, created by the previous release. Complete its checklist.
4. Before merging: `git pull` in `tfvars`, then apply the pipeline and Terraform changes
   to production by hand.
5. Merge with a merge commit. CI deploys, tags `v<version>`, publishes release notes,
   bumps the patch version on `deploy/staging` and opens the next draft pull request.
6. Check the migration task's logs. Do the post-deploy tasks.

A commit message containing `[no-deploy]` skips the workflow.

### dc-api-v2

1. Merge into `deploy/staging`. CI deploys the SAM stack.
2. The draft production pull request already exists. For a minor or major bump, run
   `make version BUMP=minor` on `deploy/staging` and commit.
3. Merge to `main`. CI deploys, tags, publishes the MCP package to npm, GHCR and the MCP
   registry, generates release notes, and bumps the next patch version.
4. If `docs/` changed, the docs workflow publishes separately. If the data types spec
   changed, a pull request is opened on `nulib/dcapi-types`; publishing that package is
   manual.

### dc-nextjs

Merge into `deploy/staging`; set the version in `package.json` on the release pull
request; merge to `main`. Amplify builds each. `[skip-release]` in the commit message
skips tagging and the version bump.

### AVR and Arch

Merge into the staging deploy branch, verify, then merge to the production branch. Check
the migration task. AVR's branch workflow is described in `avr/docs/AVR_UPGRADE.md`.

### This repository

1. Branch, change, open a pull request against `main`. tflint runs but is advisory.
2. Apply to staging from the branch (procedure 3.1 or 3.2) and verify.
3. Merge.
4. Apply to production from `main`.

Because nothing ties an apply to a commit, **record in the pull request which
workspaces were applied and when.** That is the only record there will be.

## 7. Hazards

- **Removing or renaming anything another component reads, in one step.** Readers load
  configuration at boot or cold start and fail quietly when a secret is missing, so the
  break appears later and somewhere else. Add the new thing, move every reader, confirm
  the old one is unused, and only then remove it, as two separate rounds of applies.
  The rules and the checks are in [recommendations.md](recommendations.md), "Transition
  rules: add, switch, then remove". Before applying any plan, check what it destroys.

- **Applying from a stale `tfvars` checkout** reverts other people's settings without
  warning. Pull first.
- **Applying from an unmerged branch** leaves `main` behind what is deployed. The next
  person to apply from `main` undoes your change.
- **Unpinned module sources.** Meadow, Arch and others fetch
  `modules/remote_state` from this repo's default branch at `init`. A change to a
  module here reaches them the next time anyone runs `terraform init -upgrade`.
- **Removing or renaming an output** breaks every consumer the next time it is planned,
  which may be months later. Search all consumers first; `fcrepo` and Arch were broken
  this way.
- **Staging scales down at night** (`aws-scaling`). A deploy during the scale-down
  window, or an alarm with notifications on, behaves differently from production.
- **Provider version drift.** Components pin different AWS provider majors; a resource
  argument that works in one component may not exist in another.
- **`iiif-server` and `fixity` build against whatever is checked out** in the sibling
  `serverless-iiif` and `serverless-fixity` directories. Check their branch and commit
  before deploying.
- **Working trees can hold untracked files with credentials**, `.plan` files among
  them. Check `git status` before committing and never use `git add -A` in these
  repos.
