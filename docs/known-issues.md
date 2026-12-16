# NUL RDC infrastructure: known issues

Defects found while documenting the system on 2026-12-16. **None of these has been
fixed.** This is a record of what is wrong, where, and what it affects; no code,
configuration or deployed resource was changed.

Findings come from reading the code. Nothing was planned, applied or checked against
live AWS state, so "cannot plan" below means the code references something that the
code elsewhere no longer provides.

Paths are relative to the parent directory that holds the repositories
(`~/environment`).

| # | Issue | Affects | Severity |
| --- | --- | --- | --- |
| 1 | `fcrepo` references removed `data_services` outputs | Any change to Fedora 4 or 6 | Blocks the component |
| 2 | `modules/dbschema` references removed outputs | `fcrepo` | Blocks the component |
| 3 | Arch's committed Terraform references a removed output | Any Arch infrastructure change from `HEAD` | Blocks the component |
| 4 | `iiif-server` requires a parameter that production does not supply | Production and `meadow-ai` IIIF deploys | Blocks those deploys |
| 5 | `iiif-server` and `fixity` nest templates from sibling checkouts | Reproducibility of both deploys | Medium |
| 6 | `config/c2pa_cert` secret has no writer | dc-api-v2, Meadow `pyramid-tiff` Lambda | Medium |
| 7 | Migration task is not awaited in CI | Meadow, AVR, Arch deploys | High when a migration fails |
| 8 | Meadow deploy script lists services from a hard-coded cluster | Meadow tenant deploys | Low |
| 9 | dc-api-v2 workflow path filters miss changes | dc-api-v2 deploys and template validation | Medium |
| 10 | dc-api-v2 build contains a vestigial in-place edit | dc-api-v2 builds | Low |
| 11 | dc-api-v2 samconfigs carry parameters the template ignores | dc-api-v2 configuration | Low |
| 12 | Credentials exposed in outputs, task definitions and local files | Several | Medium |
| 13 | CI role is over-privileged; Arch uses static keys | All CI deploys | Medium |
| 14 | Documentation that contradicts the code | Several | Low |

## 1. `fcrepo` references removed `data_services` outputs

**Where**

- `infrastructure/fcrepo/fedora4.tf` lines 3, 4, 244
- `infrastructure/fcrepo/fedora6.tf` lines 3 (two references), 221

**What.** Six references to `module.data_services.outputs.postgres.address`,
`.postgres.port` and `.postgres.client_security_group`. Commit `7f72ab8` (2026-09-08,
"Eliminate legacy RDS PostgreSQL cluster") reduced the `postgres` output in
`infrastructure/data_services/outputs.tf` to a single key, `maintenance_lambda`. The
database is now reached through the `aurora` output.

**Impact.** `terraform plan` in `fcrepo` will fail on the missing attributes. The
running Fedora services keep working, but no change can be made to them through
Terraform until this is resolved. `fcrepo` was last changed on 2026-07-20, before the
outputs were removed.

**What a fix involves.** Point the Fedora database settings at `aurora.endpoint` and
`aurora.port`, and replace the removed client security group (Aurora admits the VPC
CIDR directly). The first plan needs careful reading: the database host is part of each
task definition, so a change there replaces the tasks.

## 2. `modules/dbschema` references removed outputs

**Where**

- `infrastructure/modules/dbschema/main.tf` lines 45, 47, 54, 60
- Called from `infrastructure/fcrepo/fedora4.tf` line 108 and `fedora6.tf` line 96

**What.** The module builds a `psql` command from `postgres.admin_user`,
`postgres.admin_password`, `postgres.address` and `postgres.port`, none of which exist
any more, and runs it over SSH through the bastion.

**Impact.** A second reason `fcrepo` cannot plan. Nothing else uses the module; Meadow,
AVR, Arch and goobi-install create their database users by invoking the
`<namespace>-db-user` Lambda from `data_services`.

**What a fix involves.** Replace the two module calls with the Lambda invocation the
applications use, then delete the module. The existing `fcrepo` and `fedora6` databases
must be left intact; check how the Lambda behaves when the role and database already
exist.

## 3. Arch's committed Terraform references a removed output

**Where.** `arch/terraform/ecs_services.tf` lines 81 and 121, at `HEAD`.

**What.** Both ECS services list
`module.data_services.outputs.postgres.client_security_group` among their security
groups.

**Impact.** A plan from a clean checkout of Arch fails. The working tree on the dev box
has uncommitted changes to `terraform/ecs_services.tf` and
`terraform/modules/arch_task/main.tf` that remove the references (and add unrelated
concurrency settings), so a plan from that working tree may succeed while one from the
repository does not. `staging.plan` and `production.plan` files sit in the directory;
whether they were applied cannot be told from the files.

AVR is not affected: its only `postgres` reference is `maintenance_lambda`, which still
exists.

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

## 12. Credentials exposed in outputs, task definitions and local files

**Terraform outputs readable by anything with state access**

- `infrastructure/data_services/outputs.tf`: `aurora.admin_password`
- `infrastructure/solrcloud/outputs.tf`: `zookeeper.password`
- `infrastructure/fcrepo/outputs.tf`: `fedora6_endpoint` embeds the admin username and
  password in the URL

**Plain environment variables in ECS task definitions** (visible in the console and in
state): `DATABASE_URL` with password, `SECRET_KEY_BASE`, Honeybadger keys, LTI key and
secret, ActiveRecord encryption keys, and AVR's `FEDORA_URL` with embedded credentials.
In Meadow, `RELEASE_COOKIE` is set to the same value as `SECRET_KEY_BASE`.

**SSM parameters stored as plain `String`** in Arch: DOI password, reCAPTCHA secret key
and others under `/arch/Settings/`.

**Untracked files holding live credentials in plain text**

- `avr/docker-compose.staging.yml`: the full staging environment, including the
  CloudFront signing private key
- `arch/docker-compose.staging.yml`: AWS session credentials and the database URL
- `arch/docker-compose.dev.yml`: a database password
- `meadow/bin/meadow-staging`: a full staging environment
- `*.plan` files in most Terraform directories, which contain every variable value

**Other**

- `/avr/Settings/streaming/signing_key` is created by hand, outside Terraform.
- `meadow/infrastructure/deploy/elasticsearch_user.tf` creates an IAM user and access
  key that nothing outputs or stores.
- `tfvars/dc-test-environment/harvester/config.json` contains static AWS keys.

## 13. CI role is over-privileged; Arch uses static keys

**Where.** `infrastructure/core/github_actions.tf` lines 61 to 73;
`arch/.github/scripts/configure_aws.sh`.

**What.** `github-actions-role` has `AdministratorAccess` and can be assumed by any
workflow on any branch of every repository in `oidc_github_repositories`. Arch does not
use it: its workflow selects static IAM access keys out of the full GitHub secrets
context.

## 14. Documentation that contradicts the code

| Document | Says | Code |
| --- | --- | --- |
| `infrastructure/core/README.md` | Core includes Redis and Elasticsearch | They are in `data_services` |
| `infrastructure/data_services/README.md` | Lists `postgres.address`, `.port`, `.client_security_group`, `.admin_user`, `.admin_password` | Removed |
| `infrastructure/fcrepo/README.md` | Fedora 4.7.5 only; output `endpoint` | Also Fedora 6; outputs are `fedora4_endpoint`, `fedora6_endpoint`, `fedora6_ocfl_bucket` |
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
