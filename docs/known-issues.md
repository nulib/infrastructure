# NUL RDC infrastructure: known issues

Defects found while documenting the system on 2026-12-16. Issues 1, 2 and 3 have since
been fixed in code and are kept here, marked resolved, as a record. **The rest are
open.** For each, this records what is wrong, where, and what it affects.

Findings come from reading the code. Nothing was planned, applied or checked against
live AWS state, so "cannot plan" below means the code references something that the
code elsewhere no longer provides.

Paths are relative to the parent directory that holds the repositories
(`~/environment`).

| # | Issue | Affects | Status or severity |
| --- | --- | --- | --- |
| 1 | `fcrepo` referenced removed `data_services` outputs | Any change to Fedora 4 or 6 | **Resolved 2026-12-16** |
| 2 | `modules/dbschema` referenced removed outputs | `fcrepo` | **Resolved 2026-12-16** |
| 3 | Arch's committed Terraform referenced a removed output | Any Arch infrastructure change | **Resolved 2026-12-16** |
| 4 | `iiif-server` requires a parameter that production does not supply | Production and `meadow-ai` IIIF deploys | Blocks those deploys |
| 5 | `iiif-server` and `fixity` nest templates from sibling checkouts | Reproducibility of both deploys | Medium |
| 6 | `config/c2pa_cert` secret has no writer | dc-api-v2, Meadow `pyramid-tiff` Lambda | Medium |
| 7 | Migration task is not awaited in CI | Meadow, AVR, Arch deploys | High when a migration fails |
| 8 | Meadow deploy script lists services from a hard-coded cluster | Meadow tenant deploys | Low |
| 9 | dc-api-v2 workflow path filters miss changes | dc-api-v2 deploys and template validation | Medium |
| 10 | dc-api-v2 build contains a vestigial in-place edit | dc-api-v2 builds | Low |
| 11 | dc-api-v2 samconfigs carry parameters the template ignores | dc-api-v2 configuration | Low |
| 12 | Credential handling (details kept privately) | Several | Medium |
| 13 | CI access (details kept privately) | All CI deploys | Medium |
| 14 | Documentation that contradicts the code | Several | Low |

## 1. `fcrepo` referenced removed `data_services` outputs (resolved)

**Status.** Resolved in code on 2026-12-16 by commits `5532188` (merge of the
`fedora6-aurora` branch) and `bb46464`. `fcrepo` now reads only `aurora.endpoint`,
`aurora.port` and `aurora.user_lambda` from `data_services`, all of which exist.
`terraform validate` passes. A `terraform plan` against each workspace is the remaining
confirmation; this document does not record one.

**What was wrong.** `fcrepo/fedora4.tf` and `fcrepo/fedora6.tf` held six references to
`module.data_services.outputs.postgres.address`, `.postgres.port` and
`.postgres.client_security_group`. Commit `7f72ab8` (2026-09-08, "Eliminate legacy RDS
PostgreSQL cluster") had reduced the `postgres` output to a single key,
`maintenance_lambda`, so `terraform plan` in `fcrepo` would fail.

**How it was fixed**

- The database host and port for both Fedora versions come from the `aurora` output.
- The legacy RDS client security group is removed from both ECS services. Aurora's own
  security group admits the VPC CIDR, and both Fedora service groups allow all outbound
  TCP.
- `fedora6_endpoint` now ends in `/fcrepo/rest`, matching the container health check.
  AVR passes this output to the application as `FEDORA_URL`.
- The Fedora 4 database user is `fedora4` (previously `fcrepo`); the database name is
  still `fcrepo`.
- S3 versioning is enabled on the Fedora 6 OCFL bucket.

**Why it went unnoticed.** The Aurora changes were made on the `fedora6-aurora` branch
between 2026-08-05 and 2026-09-01 and, as far as can be told, applied from that branch
without being merged. `main` then fell behind what was deployed. See "Applying from an
unmerged branch" in [deployment.md](deployment.md), section 7.

## 2. `modules/dbschema` referenced removed outputs (resolved)

**Status.** Resolved on 2026-12-16. The merge in `5532188` replaced both module calls in
`fcrepo` with invocations of the `<namespace>-db-user` Lambda from `data_services`, as
Meadow, AVR, Arch and goobi-install already did. Commit `31314e5` then deleted the
module, and `bb46464` removed the `bastion_user` variable that only the module used.

**What was wrong.** The module built a `psql` command from `postgres.admin_user`,
`postgres.admin_password`, `postgres.address` and `postgres.port`, none of which
existed any more, and ran it over SSH through the bastion. It was a second reason
`fcrepo` could not plan.

**Still to check.** Other repositories keep a stale `db_schema` entry in their local
`.terraform/modules/modules.json` from an old `terraform init` (seen in `avr` and
`arch`). No `.tf` file references the module, so this is harmless; a fresh
`terraform init` clears it.

## 3. Arch's committed Terraform referenced a removed output (resolved)

**Status.** Resolved in code on 2026-12-16 by Arch commit `37833ee` ("Update
terraform") on `deploy/staging`. No file under `arch/terraform` references a
`postgres` output any more.

**What was wrong.** `arch/terraform/ecs_services.tf` listed
`module.data_services.outputs.postgres.client_security_group` among the security groups
of both ECS services. The fix existed only as uncommitted changes in a working tree, so
a plan from a clean checkout failed while one from that working tree could succeed.

**How it was fixed.** The commit removes the security group from both services. It
also adds `WEB_CONCURRENCY` and `RAILS_MAX_THREADS` settings and computes the database
pool size, which are unrelated to this issue.

**Still to do**

- Plan and apply in both workspaces. A staging plan run on 2026-12-16 from the working
  tree, before the commit, succeeded and proposed 2 to add, 2 to change and 2 to
  destroy; what those were was not reviewed. `staging.plan` and `production.plan` files
  dated 2026-09-21 sit in the directory, and whether they were applied cannot be told
  from the files.
- `arch/.tool-versions` pins only Ruby, so Terraform there resolves to the global mise
  default (1.7.4 on the dev box) and only after a `cd` into the repo. Running a command
  with a newer Terraform against a directory initialised by 1.7.4 fails with "Backend
  initialization required ... Backend configuration block has changed", because the
  stored backend hash depends on the Terraform version. Arch's Terraform also declares
  no `required_version`, and applying with a newer version upgrades the state so that
  older versions can no longer read it.

AVR was not affected: its only `postgres` reference is `maintenance_lambda`, which
still exists.

## 4. `iiif-server` requires a parameter that production does not supply

**Where**

- `infrastructure/iiif-server/template.yaml` line 10: `C2PASecret`, type `String`, no
  default
- `tfvars/iiif-server/samconfig.yaml`: only the `staging` section sets `C2PASecret`

**What.** The parameter was introduced with commit `76afbee` (2026-12-03, "Add C2PA
Signing Module").

**Impact.** `sam deploy --config-env production` or `--config-env meadow-ai` fails for
a missing required parameter. The deployed production stack is unaffected until someone
tries to update it.

**Related.** The C2PA work is still changing: `iiif-server/template.yaml`,
`iiif-server/c2pa-layer/Makefile`, `iiif-server/c2pa-layer/bun.lock` and two files under
`iiif-c2pa-signer/` are modified in the working tree. In the modified Makefile, the
`build-C2PASigningLayer` recipe uses `$(bun list | ...)` and `${C2PA_VERSION}`, which
`make` expands itself before the shell runs; unless that is intended, the version
passed to `npm install` will be empty.

## 5. `iiif-server` and `fixity` nest templates from sibling checkouts

**Where**

- `infrastructure/iiif-server/template.yaml` line 42:
  `Location: ../../serverless-iiif/package.yml`
- `infrastructure/fixity/template.yaml`: `Location: ../../serverless-fixity/template.yaml`

**What.** Both stacks build against whatever is checked out in a neighbouring
directory. For `iiif-server` this replaced a pinned Serverless Application Repository
version (still present as a comment, and still what the dev environment uses) in the
same 2026-12-03 commit. The `ServerlessIiifVersion` parameter remains in the template
and the samconfig but no longer selects anything.

**Impact.** The deployed version of `serverless-iiif` or `serverless-fixity` is not
recorded in this repo and depends on the operator's local checkout. How
`serverless-iiif/package.yml` is produced is not documented here.

## 6. `config/c2pa_cert` secret has no writer

**Where it is read**

- `dc-api-v2/api/src/handlers/middleware.ts` lines 43, 71 to 73
- `meadow/lambdas/pyramid-tiff/c2pa.js` line 14

**What.** Both read `<SECRETS_PATH>/config/c2pa_cert` (keys `certificate`, `key`,
`tsa_url`). No Terraform or SAM template in any repository examined creates it. The
only other mentions are values in `tfvars/iiif-server/samconfig.yaml` and
`tfvars/aws-developer-environment/common/terraform.tfvars`.

**Impact.** The secret exists only where someone created it by hand. A new environment
will not have it. In addition, the `pyramidTiff` function's policies in
`meadow/infrastructure/pipeline/template.yaml` grant no `secretsmanager:GetSecretValue`,
so the Lambda may be unable to read it even where it exists.

## 7. Migration task is not awaited in CI

**Where**

- `meadow/.github/scripts/update_ecs_service.sh` lines 19 and 21
- `avr/.github/scripts/update_ecs_service.sh` lines 5 and 7
- `arch/.github/scripts/update_ecs_service.sh` lines 5 and 7

**What.** Each script calls `aws ecs run-task` to start a migration, then immediately
loops over the cluster's services calling `update-service --force-new-deployment`.
There is no `aws ecs wait`, no check of the task's exit code, and no `set -e`.

**Impact.** New application code can start before the migration finishes, or after it
has failed. A failed migration does not fail the workflow, so the deploy appears
successful. In Meadow the same task may also run a reindex.

In AVR and Arch the test job is additionally skipped on deploy branches, and in no
application do tests gate the deploy.

## 8. Meadow deploy script lists services from a hard-coded cluster

**Where.** `meadow/.github/scripts/update_ecs_service.sh` line 20.

**What.** Services are listed with `--cluster meadow` but updated with
`--cluster ${ECS_CLUSTER}`.

**Impact.** For a tenant deploy such as `deploy/meadow-ai`, the script lists the main
cluster's services and updates services of the same name in the tenant cluster. It
works only while both clusters have identically named services.

## 9. dc-api-v2 workflow path filters miss changes

**Where**

- `dc-api-v2/.github/workflows/deploy.yml` lines 7 to 14
- `dc-api-v2/.github/workflows/validate-template.yml` line 6

**What**

- Line 14 of `deploy.yml` is `**/template/yaml`, a typo for `**/template.yaml`. A
  change only to `docs/template.yaml` does not trigger a deploy.
- `mcp/**` is not in the list, although the MCP Lambda is built from `mcp/`. An
  MCP-only change is not deployed.
- `node/**` is listed but no such directory exists.
- `validate-template.yml` watches `./template.yml`; the file is `template.yaml`. The
  workflow runs only when the workflow file itself changes.

**Impact.** Some merged changes are not deployed until an unrelated change triggers the
workflow, and template validation effectively does not run.

Separately, the release step tags `v<version>` on every push to `main` with no check
for an existing tag, so a push to `main` without a version change fails after the
deploy has already happened.

## 10. dc-api-v2 build contains a vestigial in-place edit

**Where.** `dc-api-v2/Makefile` lines 43 to 45.

**What.** Before `sam build`, the recipe runs `sed -Ei.orig` on `chat/template.yaml` to
strip `#* ` markers, then restores the original with `mv`. No tracked file contains
such a marker any more, so the edit changes nothing.

**Impact.** None on a successful build. If `sam build` fails, `make` stops before the
restore and leaves a stray `chat/template.yaml.orig`; `make reset` cleans it up. The
README still describes the old behaviour that the markers supported.

## 11. dc-api-v2 samconfigs carry parameters the template ignores

**Where.** `tfvars/dc-api/samconfig.*.yaml` and
`dc-api-v2/bin/make_deploy_config.sh`.

**What.** `DeployAPI`, `DeployAVDownload`, `ElasticsearchEndpoint`, `NussoApiKey`,
`NussoBaseUrl`, `BuildMode`, `Dependencies` and the `AzureOpenai*` parameters are set
in samconfigs but are not parameters of the current root template.

**Impact.** They are passed and silently dropped. `WITH=API` and `WITH=AV_DOWNLOAD` in
the per-developer config generator no longer toggle anything. The files suggest
settings and credentials are in use when they are not.

Also, `HoneybadgerRevision` is a template parameter that no samconfig sets, and the
`HONEYBADGER_REVISION` environment variable in the deploy workflow is not connected to
it, so the Lambdas receive an empty revision.

## 12. Credential handling

Details are kept privately, in `docs/infrastructure-security-notes.md` in the private
`tfvars` repository.

## 13. CI access

Details are kept privately, in `docs/infrastructure-security-notes.md` in the private
`tfvars` repository.

## 14. Documentation that contradicts the code

| Document | Says | Code |
| --- | --- | --- |
| `infrastructure/core/README.md` | Core includes Redis and Elasticsearch | They are in `data_services` |
| `infrastructure/data_services/README.md` | Lists `postgres.address`, `.port`, `.client_security_group`, `.admin_user`, `.admin_password` | Removed |
| `infrastructure/iiif-server/README.md` | Lists `ServerlessIiifVersion` as selecting the version | No longer used; omits `C2PASecret`, `ApiTokenKey` |
| `tfvars/README.md` | SSM JSON import and export | No JSON files remain; SAM configs not mentioned |
| `repodev_planning_and_docs/nul-claude-context.md` | `app-environment <app-id>` pulls `dev-environment/config/<app>` | Reads `dev-environment/config/meadow`; supports only `arch` and `avr` |
| Team docs, `Terraform-Setup-on-Meadow.md` | Terraform in `meadow/terraform` | `meadow/infrastructure/deploy` |
| Team docs, `IIIF_Server.md` | Deployed from `nulib/iiif-server-terraform` | SAM, in `infrastructure/iiif-server` |
| Team docs, `Git-Branching-and-Automated-Deployment.md` | CircleCI, Docker Hub, Elastic Beanstalk | GitHub Actions, ECR, ECS |
| `avr/docs/AVR_CUSTOMIZATIONS.md` | SSM path `/avr/staging/Settings/...`; "no Redis" | `/avr/Settings/...`; Redis is wired in |
| `avr/docs/AVR_DEVELOPMENT.md` | `app-environment` writes `DATABASE_URL`, `SSL_CERT`, `SSL_KEY` | Writes `DB_HOST` and related; no SSL variables |
| `dc-api-v2/README.md` | `make serve` uses SAM; `apiDependencies` layer; local URLs without `/api/v2` | Bun server; layer removed; app mounted at `/api/v2` |
| `dc-nextjs/README.md` | No mention of `terraform/`; edit `server.js` to change hostname | Amplify app is in `terraform/`; hostname is `DEV_SERVER_HOSTNAME` |
| `arch/README.md` | CircleCI, Ruby 2.3, devstack | GitHub Actions; nothing on Terraform or SSM |

## Smaller observations

Not defects in their own right, recorded so they are not rediscovered.

- **Unpinned module sources.** Meadow, Arch, aws-scaling and goobi-install reference
  `modules/remote_state` with no ref; AVR pins `?ref=main`.
- **Provider drift.** AWS provider `~> 4.0` in `core` and `switchboard`, `~> 5.x` in
  `fcrepo`, `configuration`, `firewall`, `~> 6.0` in `data_services`, `solrcloud`,
  `monitoring`. Arch's Terraform declares no provider or Terraform version.
- **Deprecated runtimes.** `nodejs14.x` Lambdas in AVR and Arch; `nodejs18.x` for
  `deploy_model_lambda` in `data_services`.
- **Embedding model failure is silent.** If the model deployment Lambda fails,
  `data_services` writes `"DEPLOY ERROR"` into the `infrastructure/index` secret
  instead of failing the apply.
- **Dev and deployed secret names differ.** `dev-environment/infrastructure/db` against
  `<env>/infrastructure/aurora`; `db.user` against `username`. The `iiif` key is defined
  twice in `aws-developer-environment/common/secrets.tf`.
- **Unused items.** Meadow Terraform variables with no reference (`fixity_function`,
  `ffmpeg_layer_sha256`, `ec2_instance_users` are still required by tfvars); two Meadow
  SSM parameters nothing reads; `infrastructure/wildcard_cert`, `cache`, `ldap`,
  `fcrepo` and `inference` secrets with no reader found; `enable_autoscaling` set in
  AVR's production tfvars but not declared.
- **Arch autoscaling.** The memory policy uses `var.cpu_target`
  (`arch/terraform/ecs_services.tf` line 175).
- **Arch branches have diverged.** `origin/main` has 47 commits that are not on
  `origin/deploy/staging`.
- **tflint is advisory** (`continue-on-error`) and skips `configuration` and
  `switchboard`.
- **Stale tfvars directories** with no repository on the dev box: `elastic-proxy`,
  `fen`, `modelofmodels`, `nul-finding-aids-pdf`, `understory`, `docs`.
