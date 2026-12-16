# NUL RDC infrastructure: recommendations

Proposed changes to make the deployment system easier to maintain and more uniform,
while leaving each project free to choose its own tools and structure. Based on the
findings in [architecture.md](architecture.md) and [deployment.md](deployment.md).

## Summary

The system's design is sound: small components, separate state, a shared secret
namespace that already lets one codebase run in dev, staging and production. The
maintenance cost comes from four things:

1. **Contracts between components are implicit.** Five wiring channels plus hand-copied
   values, with no record of who consumes what. This is how `fcrepo` and Arch came to
   reference outputs that no longer exist.
2. **Configuration and secrets are mixed** in one private repo and reach deploys by
   symlink, so every deploy depends on local checkout state.
3. **Infrastructure deploys are manual and unrecorded**, while application deploys are
   automated. The two halves of a release can drift.
4. **Each repo solved the same problems separately**: three copies of the ECS deploy
   script, three release-notes workflows, two SAM config layouts, two CI auth methods.

The recommended direction: **one published contract per environment, per-repo
ownership of everything else, and a small set of shared building blocks** (modules and
reusable workflows) that repos opt into.

| # | Recommendation | Effort | Risk | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Repair what is broken now | Small | Low | |
| 2 | Publish a single platform contract | Medium | Low | |
| 3 | Split secrets from configuration; retire symlinks | Medium | Medium | 2 |
| 4 | Plan and apply infrastructure from CI | Medium | Medium | 3 |
| 5 | Shared reusable workflows | Medium | Low | |
| 6 | Immutable images and awaited migrations | Small | Low | 5 |
| 7 | One deploy interface per repo; simplify multi-step deploys | Medium | Medium | 2 |
| 8 | Bring the dev tier onto the same contract | Small | Low | 2 |
| 9 | Tighten credentials | Small to medium | Medium | 4 |
| 10 | Housekeeping | Small | Low | |

Do 1 immediately. 2 is the foundation for most of the rest. 5 and 6 are independent
and give the quickest reliability gain.

## 1. Repair what is broken now

These block the next change to the affected component and get harder to fix the longer
they sit. None has been fixed; [known-issues.md](known-issues.md) records each with
file and line references.

- **`fcrepo`**: replace the six `data_services.outputs.postgres.*` references with the
  Aurora outputs, and replace the two `modules/dbschema` calls with an invocation of the
  `db-user` Lambda, as Meadow, AVR and Arch already do. Plan against staging and
  confirm it shows no unintended replacement of the Fedora services or their databases.
- **`modules/dbschema`**: delete once `fcrepo` no longer uses it.
- **Arch**: commit the working-tree fix that removes
  `postgres.client_security_group`.
- **dc-api-v2 workflows**: fix the path filter typo (`**/template/yaml`), add `mcp/**`
  to the deploy filter, and fix `validate-template.yml`, which watches a filename that
  does not exist and so never runs.
- **`iiif-server/template.yaml`**: it is committed pointing at a local path
  (`../../serverless-iiif/package.yml`). Either return to a pinned Serverless
  Application Repository version, or document and script how the local package is
  produced. See recommendation 7.
- **`config/c2pa_cert`**: two applications read it and nothing creates it. Add it to
  `configuration` or to the component that owns the certificate.
- **Component READMEs** for `core` and `data_services`: correct the output lists, or
  generate them (recommendation 10).

## 2. Publish a single platform contract

### Problem

A consumer today may learn the OpenSearch endpoint from remote state, from the
`infrastructure/index` secret, or from a value typed into its tfvars. SAM stacks cannot
read Terraform state at all, which is why the secret namespace exists and why values
get copied by hand. Remote state also gives every consumer read access to the whole
state object, including the Aurora admin password.

### Proposal

Make **SSM Parameter Store the one place non-secret infrastructure facts are
published**, and keep Secrets Manager for actual secrets. Both Terraform and
CloudFormation read SSM natively, it costs nothing, and parameters have history.

```
/nul/<env>/<component>/<name>          non-secret facts (SSM String)
<env>/infrastructure/<name>            secrets (Secrets Manager; unchanged)
<env>/config/<app>                     app-owned config (Secrets Manager; unchanged)
```

For example `/nul/staging/core/vpc_id`, `/nul/staging/data_services/aurora_endpoint`,
`/nul/staging/meadow/pyramid_bucket`, `/nul/staging/dcapi/endpoint`.

Implementation:

- **A `modules/contract` module** in this repo. Each component passes it a map of the
  values it publishes; the module writes the parameters. The map is the component's
  declared interface, in one file, reviewable in a pull request.
- **A `modules/platform` module** for consumers. It reads the parameters for a named
  component and returns them, replacing `modules/remote_state` call for call.
- **SAM templates** take them as typed parameters with defaults, so no samconfig entry
  is needed:

  ```yaml
  Parameters:
    Env:
      Type: String
    IndexEndpoint:
      Type: AWS::SSM::Parameter::Value<String>
      Default: /nul/staging/data_services/index_endpoint
  ```

  A parameter default cannot interpolate `Env`, so either keep one line per environment
  in the samconfig, or resolve inline with `{{resolve:ssm:/nul/${Env}/...}}` in the
  resource that uses it.
- **Applications publish too.** Meadow publishes its bucket names and load balancer
  ARN; dc-api-v2 publishes its endpoint. This removes the hand-copied values listed in
  architecture.md section 4.6, and it removes the awkward ordering for `firewall` and
  `monitoring`: they read `/nul/<env>/*/load_balancer_arn` by path instead of taking
  ARNs in tfvars, so adding an application no longer means editing this repo's tfvars.

### What this keeps

Every project still owns its own resources, state and tool. The contract is additive:
publish first, migrate consumers one at a time, and remove a remote-state read only
when its consumer has moved. `modules/remote_state` can stay for as long as anything
uses it.

### What it costs

SSM reads are eventually visible only after the writer applies, as now. A consumer that
reads a parameter with a Terraform data source gets the value at plan time, so a change
upstream still needs a re-plan downstream. That is the same behaviour as remote state;
the gain is a declared interface, a single channel, and reach into SAM.

A parameter that is renamed or removed breaks consumers exactly as a removed output
does. Because the paths are greppable strings, add a CI check in this repo that
searches the org's repositories for a path before allowing its removal, or adopt a
rule that parameters are deprecated for a release before deletion.

## 3. Split secrets from configuration; retire symlinks

### Problem

`tfvars` holds two different things in the same files: settings that are safe to read
(task sizes, hostnames, bucket names, feature flags) and credentials. Because of the
credentials, the whole file is private, lives in another repository, is absent from
pull request review, and arrives by symlink. A deploy's inputs are whatever happens to
be checked out on the operator's machine.

### Proposal

- **Non-secret settings move into each project**, committed next to the code that uses
  them: `environments/staging.tfvars`, `environments/production.tfvars`, or
  `samconfig.<env>.yaml`. They are then reviewed with the change that needs them, and
  the pull request shows the whole change.
- **Secrets move into Secrets Manager**, entered once per environment, and are
  referenced by name. `configuration` already does this for EZID, NUSSO and Azure
  OpenAI; extend the same pattern to Honeybadger keys, the DC API token secret, LTI
  keys and the rest. A consuming Terraform root reads the secret with a data source; a
  SAM template uses `{{resolve:secretsmanager:...}}`; an ECS task uses the `secrets`
  block so the value never appears in the task definition.
- **Values that are facts about other components disappear** from tfvars entirely,
  because they come from the contract (recommendation 2).

After this, most tfvars files shrink to a handful of settings, and `tfvars` as a
repository is no longer needed for deploys.

How secrets get into Secrets Manager in the first place is a choice. Keeping an
encrypted source of truth in git (for example with SOPS and a KMS key per account)
preserves the current ability to review and restore secret changes. Entering them
directly in Secrets Manager is simpler but leaves no history beyond the service's own
versions. The first fits a team that already treats `tfvars` as its record.

### Interim step

If the full split is too much at once, make the current arrangement dependable without
changing its shape:

- one layout in `tfvars`, mirroring repo names and paths
  (`dc-api-v2/`, `dc-nextjs/`, `meadow/infrastructure/pipeline/`,
  `infrastructure/iiif-server/`);
- one SAM config shape; prefer one file with a section per environment, which
  `iiif-server`, `fixity` and Meadow's pipeline already use;
- a `bin/link <repo>` script that creates the symlinks, so the convention is executable;
- a README that describes what is there, and removal of the retired SSM import and
  export scripts and the directories with no repository.

## 4. Plan and apply infrastructure from CI

### Problem

No apply is tied to a commit, a review, or a record. Applies run with personal admin
credentials from working trees that may hold uncommitted changes (the Arch fix and the
current `iiif-server` work are examples). The state of production is whatever was last
applied by whoever last applied it.

### Proposal

A workflow per Terraform root, using a shared reusable workflow (recommendation 5):

- **On pull request:** `terraform plan` for each affected component and workspace, with
  the plan posted to the pull request. In this repo, a path filter selects the
  component.
- **On merge to the default branch:** apply to staging automatically; apply to
  production behind a GitHub environment approval.
- **Concurrency group per component and workspace**, and S3 state locking
  (`use_lockfile = true` in the backend, available in the pinned Terraform version) so
  a CI apply and a manual one cannot overlap.

This requires recommendation 3 first: CI cannot use symlinked tfvars. It also makes
tflint and `terraform validate` worth enforcing, since they would gate a real apply.

Start with low-risk components (`configuration`, `monitoring`, `firewall`) and leave
stateful ones (`data_services`, `solrcloud`, `fcrepo`) on plan-in-CI with manual apply
until the team trusts the pipeline. A plan on every pull request is most of the value:
it would have flagged the `fcrepo` breakage on the day `data_services` changed, if
dependants are planned too.

### Detecting cross-component breakage

Add a scheduled workflow that runs `terraform plan` for every component and every
consumer repo, against both workspaces, and reports any that fail or show unexpected
changes. This catches drift from manual changes and breakage from upstream edits
without waiting for someone to need the component.

## 5. Shared reusable workflows

Put reusable GitHub Actions workflows in one place (`nulib/.github`, or
`.github/workflows` in this repo) and have each project call them with its own inputs.
Projects keep their own workflow files and can stop using a shared one at any time.

| Reusable workflow | Replaces |
| --- | --- |
| `terraform.yml`: init, select workspace, plan or apply, post plan | Nothing today; enables recommendation 4 |
| `sam-deploy.yml`: build, deploy, redact parameters | dc-api-v2's deploy job; enables CI for `iiif-server`, `fixity`, Meadow's pipeline |
| `ecs-deploy.yml`: build, push, migrate, wait, deploy | Three near-identical `update_ecs_service.sh` scripts in meadow, avr, arch |
| `release.yml`: tag, release notes, next-version pull request | Separate copies in meadow, dc-api-v2, dc-nextjs |
| `honeybadger-notify.yml` | Per-repo curl scripts |

While consolidating, pin third-party actions to commit SHAs. Meadow uses
`aws-actions/configure-aws-credentials@master` and several repos use old major
versions.

## 6. Immutable images and awaited migrations

Two changes to the ECS deploy, both contained in the shared workflow.

**Wait for the migration.** Today the workflow starts the migration task and
immediately redeploys. Change it to:

```bash
task_arn=$(aws ecs run-task ... --query 'tasks[0].taskArn' --output text)
aws ecs wait tasks-stopped --cluster "$ECS_CLUSTER" --tasks "$task_arn"
exit_code=$(aws ecs describe-tasks --cluster "$ECS_CLUSTER" --tasks "$task_arn" --query 'tasks[0].containers[0].exitCode' --output text)
[ "$exit_code" = "0" ] || exit 1
```

and redeploy only on success. Long reindexes need thought here: Meadow's migration task
also reindexes, which can outlast a job timeout. Split the reindex into its own task
that is started but not awaited.

**Tag images by commit.** Push `<app>:<git sha>`, register a new task definition
revision with that image, and update the service to it. Rollback then becomes
selecting the previous revision. Terraform keeps ownership of everything else in the
task definition by ignoring changes to the image (or by reading the current tag from an
SSM parameter that CI writes). Make the ECR repositories immutable once nothing pushes
`latest`.

Also in Meadow's script: `aws ecs list-services --cluster meadow` is hard-coded while
the update uses `$ECS_CLUSTER`, which is wrong for tenant deploys.

## 7. One deploy interface per repo; simplify multi-step deploys

### A common interface

Each repo keeps its own tooling but exposes the same entry points, so nobody has to
remember which repo uses which command:

```
make plan ENV=staging        show what would change
make deploy ENV=staging      deploy everything this repo owns, in the right order
```

For this repo, `make plan COMPONENT=core ENV=staging`. The Makefile is where a repo's
internal ordering lives: Meadow's would run the pipeline SAM deploy and then Terraform.
CI calls the same targets, so the manual and automated paths cannot diverge.

### Meadow: remove the SAM-then-Terraform coupling

Terraform reads the pipeline stack's `StreamAuthorizerArn` output, so the two must be
deployed in order and an authorizer change needs both. Options:

- **(Recommended) Keep SAM, publish through the contract.** The pipeline stack writes
  the authorizer's version ARN to an SSM parameter. Terraform reads the parameter.
  Ordering is still required for an authorizer change, but `make deploy` encodes it and
  the two steps share one command. SAM stays because `sam local` is used for pipeline
  development and tests.
- **Move the stream authorizer alone into Terraform.** It is the only pipeline function
  Terraform cares about, and it is a Lambda@Edge function with different deployment
  rules from the rest. This removes the cross-tool dependency entirely and leaves the
  SAM stack self-contained.
- **Move all pipeline Lambdas to Terraform.** One tool, but it gives up `sam local`,
  which the test suite relies on. Not recommended.

### dc-api-v2: remove build-time editing

- The `sed -Ei.orig` step in the Makefile no longer changes anything: no file contains
  the `#*` markers it looks for. Delete it and the `make reset` target. What remains is
  a plain `sam build`.
- Remove parameters from samconfigs and `bin/make_deploy_config.sh` that the template
  no longer declares (`DeployAPI`, `DeployAVDownload`, `ElasticsearchEndpoint`,
  `NussoApiKey`, `NussoBaseUrl`, `BuildMode`, `Dependencies`, `AzureOpenai*`). They are
  silently ignored now and mislead readers.
- `make version` edits seven files to keep one version number in step. Have each
  package read the version from a single source at build time, or accept the current
  approach but note that it is a permanent, committed edit, not a build-time one.
- Vendor or pin the ffmpeg binary. It is downloaded from a third-party site on every
  clean build.

### Sibling-checkout dependencies

`iiif-server` and `fixity` build against whatever is in `../../serverless-iiif` and
`../../serverless-fixity`. Replace with a pinned reference: a Serverless Application
Repository version (as `iiif-server` used until recently and the dev environment still
does), a packaged template at a versioned S3 URL, or a git submodule. Any of these
makes the deployed version a reviewed line in this repo.

### SAM stacks in CI

With recommendation 3 done, `iiif-server`, `fixity` and Meadow's pipeline can deploy
from CI with the shared `sam-deploy.yml`, the same way dc-api-v2 does.

## 8. Bring the dev tier onto the same contract

The dev environment's best property is that it publishes the same secret layout under
a different prefix. Finish the job:

- Rename `dev-environment/infrastructure/db` to `aurora` with the same keys as the
  deployed secret, and remove the duplicate `iiif` definition in
  `aws-developer-environment/common/secrets.tf`.
- Publish the dev tier under `/nul/dev-environment/...` using the same
  `modules/contract`, so recommendation 2 covers all three tiers.
- Consider sourcing the shared resource definitions (Aurora, OpenSearch, the embedding
  connector) from modules in this repo, so the dev copy and the deployed copy cannot
  drift. They are currently parallel implementations.
- Rewrite `app-environment` to generate an `.envrc` from the contract for any
  application, instead of hard-coded values for two. Correct the description in
  `nul-claude-context.md`, which says it reads `dev-environment/config/<app>`; it reads
  `dev-environment/config/meadow` for both supported apps.
- Give AVR and Arch a Secrets Manager or contract-based configuration path over time,
  so all applications resolve infrastructure the same way.

## 9. Tighten credentials

- **Scope the CI role.** `github-actions-role` has `AdministratorAccess` and is
  assumable by every listed repository on any branch. Create one role per repository
  with the permissions its deploy needs, and restrict the trust policy to deploy
  branches or GitHub environments. With Terraform in CI, split plan (read-only) and
  apply roles.
- **Move Arch to OIDC.** It still uses static IAM access keys from repository secrets,
  although it is already in the OIDC trust list.
- **Stop passing secrets as plain task environment variables.** `DATABASE_URL`,
  `SECRET_KEY_BASE`, Honeybadger keys and others are visible in task definitions and in
  state. Use the ECS `secrets` block.
- **Remove credentials from outputs.** `aurora.admin_password`, `zookeeper.password`
  and the Fedora 6 endpoint with embedded credentials are readable by anything with
  state access. Publish them as secrets and have consumers read those. Moving off
  remote state (recommendation 2) removes the exposure for other outputs too.
- **Let Aurora manage the master password** (`manage_master_user_password`), which also
  enables rotation.
- **Clean up local credential files.** `.plan` files, the untracked
  `docker-compose.staging.yml` files in `avr` and `arch`, and `bin/meadow-staging`
  hold live credentials in plain text. The AVR file includes the CloudFront signing
  private key. Add ignore rules and replace them with scripts that fetch at run time.

## 10. Housekeeping

- **Align provider versions** across components (three AWS provider majors today), and
  add `required_providers` to Arch's Terraform, which has none.
- **Pin module sources** to a tag (`?ref=v1.2.0`) and tag this repo when modules change.
  Only AVR pins anything, and it pins to `main`.
- **Generate component READMEs** with `terraform-docs` in CI, so inputs and outputs
  cannot go stale.
- **Make tflint blocking**, and include `configuration` and `switchboard`.
- **Delete** `modules/dbschema` (after `fcrepo` is fixed), the legacy
  `iiif-server-terraform` and `nul-iiif-server` repos (archive them), Elastic Beanstalk,
  Jenkins and Travis files in the Rails apps, unused variables in Meadow's Terraform,
  the unused SSM parameters Meadow writes, and tfvars directories with no repo.
- **Replace** deprecated pieces as they are touched: the `template_file` data source in
  Meadow, `nodejs14.x` Lambdas in AVR and Arch, `nodejs18.x` in `data_services`.
- **Move this documentation** to the team docs site when it has been reviewed. The
  natural homes are `3._Operations_Guides/Build/` (currently a 2023 stub) and
  `2._Developer_Guides/Architecture_Diagrams/architecture_overview.md` (currently
  empty). The existing pages on Meadow's Terraform setup, the IIIF server and git
  branching describe retired mechanisms and should be updated or removed at the same
  time.

## Suggested sequence

**Now (days).** Recommendation 1. Awaited migrations from recommendation 6. Delete the
vestigial `sed` step in dc-api-v2.

**Next (weeks).** Build `modules/contract` and publish from `core` and `data_services`.
Migrate one consumer end to end as a proof; `firewall` and `monitoring` are good
candidates because they remove hand-copied ARNs and are low risk. Stand up the shared
`ecs-deploy.yml` and move Meadow, AVR and Arch onto it. Add plan-on-pull-request to
this repo.

**Then (a quarter).** Split secrets from configuration, repo by repo. Turn on CI
applies for low-risk components. Bring `iiif-server`, `fixity` and Meadow's pipeline
into CI. Commit-tagged images. Scoped CI roles.

**Ongoing.** Migrate remaining remote-state readers to the contract as each is touched.
Housekeeping.

## Questions to settle first

These could not be answered from the code and affect the design:

1. Where does production's Terraform state live, and how do production credentials
   reach it? This determines how CI authenticates to the backend.
2. Is state locking in use today? No backend block in this repo, Meadow, AVR or Arch
   configures a lock table or lockfile, so if it is, it is set at `terraform init`.
3. Are there GitHub environment protection rules on `production`, and who approves?
4. Which account-level resources (bastion, `ecsTaskExecutionRole`, `allow-ecs-exec`,
   the pyramid bucket, `ffmpegLayer`) were created by hand, and should they be brought
   under Terraform?
5. Is the single-account, multi-tenant pattern (`meadow-ai`, `prototype`, `dc-test`) a
   lasting requirement? If so the contract paths need a tenant segment from the start.
6. Should `tfvars` remain the reviewable record of secret values, or is Secrets Manager
   version history enough?
