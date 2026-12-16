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
   reference outputs that no longer existed, for three months, unnoticed.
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

Recommendation 1 is largely done. 2 is the foundation for most of the rest. 5 and 6 are
independent and give the quickest reliability gain.

**Every service has to stay up throughout.** No recommendation here may be carried out
by changing a thing in place. Each is done in two phases: first add the new thing
beside the old and apply everything, then, once nothing reads the old thing, remove it
and apply everything again. The next section sets out the rules; each recommendation
below says what its add step and its remove step are, and the sequence at the end is
organised by phase.

## Transition rules: add, switch, then remove

### Why in-place changes are not safe here

Three properties of the current system make a removed or renamed value dangerous:

- **Readers fail late.** Meadow reads its secrets at boot. Lambdas read theirs on cold
  start. AVR and Arch read SSM at boot. ECS tasks carry values baked into the task
  definition. So a consumer keeps running on what it loaded and breaks at its next
  restart, scale-out or cold start, which may be hours or days after the change that
  caused it.
- **Readers fail quietly.** Meadow's secret loader returns `nil` for a secret it cannot
  fetch, and dc-api-v2 leaves the environment variable unset. The symptom is missing
  configuration somewhere downstream, not an error naming the secret.
- **Producers cannot see their readers.** Nothing records who reads a secret, a
  parameter or an output. `fcrepo` and Arch were broken for three months this way.

A Terraform rename is a destroy and a create in one apply, and CloudFormation replaces
a secret whose `Name` changes. Either one removes the old value at the moment the new
one appears, before any consumer has moved.

### The rules

1. **Phase 1 only adds.** New parameters, secrets, outputs, roles, tags and workflows
   are created beside the existing ones. Producers publish both old and new.
2. **A phase 1 plan must destroy nothing.** Check every plan before applying:

   ```bash
   terraform show -json staging.plan | jq '[.resource_changes[] | select(.change.actions | index("delete"))] | length'
   ```

   The result must be `0`. A replacement counts as a delete. For SAM, read the changeset
   and reject any `Remove` or any `Modify` with `Replacement: True`. When a resource has
   to move to a new address without changing, use a Terraform `moved` block so the plan
   shows no destroy.
3. **Never rename; add the new name and keep the old.** This applies to secrets,
   parameters, outputs, IAM roles, security groups, queues and DNS names alike.
4. **Consumers switch one at a time, while both exist.** Each switch is its own
   deploy and can be rolled back on its own, because the old value is still there.
5. **Switching means restarting.** A consumer has not switched until its running
   processes have loaded the new value: force a new ECS deployment, publish a new
   Lambda version, rebuild in Amplify. Applying Terraform is not enough.
6. **Apply everything at the end of phase 1**, including components with no changes.
   Every root should then plan clean. That clean baseline is what makes an unexpected
   diff in phase 2 visible.
7. **Phase 2 starts only when the gate below is met**, per environment.
8. **Phase 2 removes consumers' references first, producers' resources last.** Remove
   fallbacks, old tfvars entries and old data sources from consumers and apply them.
   Then remove the old resources from producers, in reverse dependency order: apps,
   then `fcrepo` and the SAM stacks, then `data_services`, `solrcloud` and
   `configuration`, then `core`.
9. **Delete recoverably.** Leave the Secrets Manager recovery window at its default of
   30 days (no component overrides it today); `aws secretsmanager restore-secret` brings
   a secret back within the window. Note that a name cannot be reused until the window
   ends. SSM parameters and Terraform outputs have no recovery, so record their values
   before deleting them.
10. **Apply everything again at the end of phase 2** and confirm every root plans
    clean and every service has been restarted at least once since the removals.

### The gate between the phases

Do not start phase 2 in an environment until all of these hold there:

- **Code search is clean.** No repository in the `nulib` and `nulib-labs` organisations
  references the old name, path or output. Search the organisations, not only local
  checkouts.
- **Access records are clean.** For each old secret, `LastAccessedDate` from
  `aws secretsmanager describe-secret` is older than the day the last consumer
  switched. It has one-day resolution, so wait at least two days. For SSM parameters
  and for anything `LastAccessedDate` cannot settle, query CloudTrail for
  `GetSecretValue`, `BatchGetSecretValue`, `GetParameter` and `GetParametersByPath`
  on the old names.
- **Every consumer has restarted** since it switched, including scheduled and rarely
  invoked Lambdas. Check the task start times and Lambda version dates.
- **A full cycle has elapsed** that includes whatever runs rarely: the nightly staging
  scale-down and morning scale-up, the Solr backup schedule, the AVR 12-hourly
  redeploy, the preservation check, fixity runs. Two weeks is a reasonable minimum.
- **Every root plans clean** against the phase 1 code.
- **Developers have updated.** The dev tier counts: every active developer environment
  has been re-applied and its tools updated.

### Order across environments

Run each phase through the tiers in order, and finish phase 1 everywhere before
starting phase 2 anywhere above dev:

1. Phase 1 in dev, then staging, then production.
2. Soak; meet the gate in each environment.
3. Phase 2 in dev, then staging. Soak again.
4. Phase 2 in production.

Staging runs the whole of phase 2 before production starts it, so the removal itself
is rehearsed. Because staging scales down nightly, a problem caused by a removal may
only appear at the next morning's start; leave at least one full day between staging
and production.

### Rollback

During phase 1 and up to the gate, rollback is trivial: redeploy the consumer's
previous version, and the old values are still there. Phase 2 is where that stops
being true. Before each removal, write down how to put the thing back (restore the
secret, re-add the output, re-attach the policy) and who can do it.

### What each recommendation adds and removes

| # | Phase 1: add and switch | Phase 2: remove |
| --- | --- | --- |
| 1 | Repairs; no interface changes | None |
| 2 | Contract parameters under neutral scope names; `modules/platform`; secrets also published under `stack/…`; IAM policies widened; consumers read the contract and switch scope | Remote-state reads; hand-copied values in tfvars; `staging/…` and `production/…` secret copies; old IAM prefixes; secrets and outputs nothing reads. No deployed resource is renamed |
| 3 | Secrets created in Secrets Manager; non-secret settings committed in each repo; consumers read both new sources | Secret values and duplicated settings in `tfvars`; symlinks; archive the `tfvars` repo |
| 4 | Plan and apply workflows; state locking | Nothing. Manual apply stays available as a fallback |
| 5 | Reusable workflows; each repo adopts them in its own pull request | Per-repo deploy scripts and duplicate workflows |
| 6 | Commit-tagged images pushed alongside the mutable tag; services move to commit-tagged task definitions | Stop pushing the mutable tag; make ECR repositories immutable |
| 7 | `make plan` and `make deploy`; authorizer ARN published as a parameter and read by Terraform; pinned nested templates | The CloudFormation stack lookups in Meadow's Terraform; sibling-path references |
| 8 | Dev secrets under the deployed names, beside the old ones; dev tools read the new names | `dev-environment/infrastructure/db` and other dev-only names |
| 9 | Replacement credentials and access paths, beside the existing ones | The ones they replace, once shown unused |
| 10 | Pins, generated READMEs, blocking lint | Dead modules, legacy repos, unused variables and parameters |

## 1. Repair what is broken now

These block the next change to the affected component and get harder to fix the longer
they sit. [known-issues.md](known-issues.md) records each with file and line
references.

- **`fcrepo` and `modules/dbschema`**: done on 2026-12-16. `fcrepo` now uses the Aurora
  outputs and the `db-user` Lambda, and the module is deleted. What remains is to plan
  `fcrepo` against staging and production and confirm neither shows an unintended
  replacement of the Fedora services or their databases.
- **Arch**: done on 2026-12-16 (Arch commit `37833ee`). What remains is to plan and
  apply it in both workspaces, and to pin a Terraform version in `arch/.tool-versions`
  with a matching `required_version`.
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
state object, not only the outputs it needs.

### Proposal

Make **SSM Parameter Store the one place non-secret infrastructure facts are
published**, and keep Secrets Manager for actual secrets. Both Terraform and
CloudFormation read SSM natively, it costs nothing, and parameters have history.

```
/nul/<scope>/<component>/<name>        non-secret facts (SSM String)
<scope>/infrastructure/<name>          secrets (Secrets Manager)
<scope>/config/<app>                   app-owned config (Secrets Manager)
```

For example `/nul/stack/core/vpc_id`, `/nul/stack/data_services/aurora_endpoint`,
`/nul/stack/meadow/pyramid_bucket`, `/nul/stack/dcapi/endpoint`. The same paths exist
in the staging account and the production account. `<scope>` is explained next.

### Naming: scope, not environment

Staging and production are separate AWS accounts, so a name that is only ever looked
up inside one account does not need to say which environment it is. What does need
telling apart is the set of deployments that share the staging account: the deployed
staging stack, the shared dev environment, each developer's own resources, and the
named tenants. That is a different axis, and it is the only one that belongs in a
lookup name.

| Scope | Where it exists | What it is | Today's equivalent |
| --- | --- | --- | --- |
| `stack` | both accounts | The deployed stack. One per account | `staging` / `production` secret prefix; `stack-s` / `stack-p` namespace |
| `dev-environment` | staging account | Resources shared by all developers (`aws-developer-environment/common`) | `dev-environment` project name and secret prefix |
| `<owner>-dev`, `<owner>-test` | staging account | One developer's resources (`aws-developer-environment/individual`) | `<owner>-<env>` bucket and queue prefix; `MEADOW_TENANT`; dc-api-v2 `EnvironmentPrefix` |
| `meadow-ai`, `prototype`, `dc-test` | staging account | Named tenants | Meadow `stack_name`; dc-api-v2 stack names and `ApiConfigPrefix` |

`stack` is the word `core` already uses as its default `stack_name`; any fixed word
works as long as it is the same in both accounts and reserved so that no developer id
or tenant can take it. `dev-environment` and the `<owner>-<env>` form are what
`aws-developer-environment` uses now, so the dev tier keeps its names.

**Two inputs per consumer.** Every consumer already distinguishes where it reads shared
infrastructure from and where it keeps its own things, under different names in each
repo. Standardise on those two:

| Input | Meaning | Deployed | A developer's copy | A tenant |
| --- | --- | --- | --- | --- |
| Platform scope | Whose infrastructure facts to read | `stack` | `dev-environment` | `stack` |
| Own scope | Where this deployment publishes and keeps its own resources | `stack` | `mbk-dev` | `meadow-ai` |

These are today's `SECRETS_PATH` and `MEADOW_TENANT` in Meadow, and `SecretsPath` and
`ApiConfigPrefix` in dc-api-v2. Both default to `stack`, so the deployed configuration
is identical in the two accounts and needs no per-environment value. A tenant that
must use another tenant's service (as `meadow-ai` points at its own DC API and IIIF
server through `config_overrides`) overrides the scope for that one component.

**Lookup names are neutral; physical names are values.** The rule covers the names
that consumers look things up by: contract parameters, secret names, and the inputs
above. It does not require renaming any deployed resource. Almost everything with an
environment letter in its name cannot be renamed without replacing it:

- everything named from `stack-s` / `stack-p`: the Aurora cluster, the OpenSearch
  domain, the Redis cluster, security groups, IAM roles and policies, Lambda functions,
  WAF resources, alarms;
- S3 buckets, which must also stay globally unique, so two accounts can never share a
  bucket name;
- CloudFormation stack names (`stack-s-fixity`, `meadow-s-pipeline`);
- DNS zones and hostnames (`rdc-staging.library.northwestern.edu`);
- Terraform workspace names and the state keys derived from them.

**These all keep their names.** Their names, ARNs and endpoints are published as
contract values, and consumers read them. What changes is that consumers stop
constructing such names. The places that do so today, and would read the contract
instead:

- Meadow's Terraform looks up the security group `stack-<env>-db-client` and the
  stacks `stack-<env>-fixity` and `<stack_name>-<env>-pipeline` by name;
- the `stack.namespace` and `stack.environment` outputs from `core` exist so that
  consumers can build names;
- dc-api-v2's `bin/make_deploy_config.sh` hard-codes the staging DNS zone and
  constructs MediaConvert ARNs;
- `app-environment` hard-codes dev bucket, queue and role names.

**New physical resources** should be named `<own scope>-<thing>`, which is already the
pattern in the staging account (`stack-s-…`, `dev-environment-…`, `mbk-dev-…`).
Unprefixed names that exist today (`meadow`, `avr-lb`, `github-actions-role`, the
`fcrepo` and `solrcloud` clusters, `/ecs/<app>` log groups) belong to the deployed
stack and stay; nothing new in the staging account should take an unprefixed name,
because it would collide with them. New buckets keep an account-distinguishing part
in the name, as `stack-s-` and `stack-p-` do now. Record the scope in a `Scope` tag as
well, beside the existing `Project` and `Owner` tags.

Some lookup names are already neutral and need no change: the Rails applications'
SSM settings at `/avr/Settings/…` and `/arch/Settings/…`, the ECR repository names, and
the ECS cluster and service names.

**The existing secrets can move to neutral names without replacing anything.** A
secret is a copy of values, so a second copy under `stack/infrastructure/<name>` can be
published beside `staging/infrastructure/<name>`. Consumers then change one input from
`staging` or `production` to `stack`. This is worth doing because it makes every
consumer's configuration the same in both accounts, but it is optional and separable:
the contract parameters are new, so they can be neutral from the first day whether or
not the secrets follow.

Three cautions for that move:

- **Do not change the value of `core`'s `stack.prefix` output.** Every consumer derives
  its secret names from it, so changing it would switch all of them at their next
  apply and orphan the secrets they wrote. Add a new value (the scope) and leave
  `prefix` as it is until phase 2.
- **Widen IAM first.** Policies match on the name prefix: Meadow's task role allows
  `secret:<prefix>/*`, and dc-api-v2's allows `<SecretsPath>/*`. Add the new prefix to
  each policy and apply before any consumer switches. A consumer that switches first
  is denied, and as noted above it fails quietly.
- **Application-written secrets move with their writer.** `config/meadow` and
  `config/dcapi` are written by Meadow and dc-api-v2, so each must publish under both
  scopes during phase 1.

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
    IndexEndpoint:
      Type: AWS::SSM::Parameter::Value<String>
      Default: /nul/stack/data_services/index_endpoint
  ```

  Because the path is the same in both accounts, the default is correct for staging
  and production alike, and the samconfig needs an entry only for a dev or tenant
  deploy (`/nul/dev-environment/data_services/index_endpoint`). A parameter default
  cannot interpolate another parameter, which is a further reason to keep the
  environment out of the path.
- **Applications publish too.** Meadow publishes its bucket names and load balancer
  ARN; dc-api-v2 publishes its endpoint. This removes the hand-copied values listed in
  architecture.md section 4.6, and it removes the awkward ordering for `firewall` and
  `monitoring`: they read `/nul/stack/*/load_balancer_arn` by path instead of taking
  ARNs in tfvars, so adding an application no longer means editing this repo's tfvars.

### What this keeps

Every project still owns its own resources, state and tool. The contract is additive:
publish first, migrate consumers one at a time, and remove a remote-state read only
when its consumer has moved. `modules/remote_state` can stay for as long as anything
uses it.

### Transition

**Phase 1.** Every producer publishes its contract parameters while keeping every
existing output and secret exactly as it is. Apply producers in dependency order
(`core` first). Then each consumer switches its reads to the contract and is
redeployed. Existing `staging/…` and `production/…` secrets are not touched in this
phase, including the ones that appear to have no reader. If the secrets are moving to
neutral names, phase 1 also publishes each one under `stack/…`, widens the IAM
policies that match on the prefix, and only then switches each consumer's platform
scope to `stack`.

**Phase 2.** Consumers drop their `modules/remote_state` calls and the tfvars entries
the contract replaced. Then producers remove outputs and secrets that the gate shows
nothing reads, including the `staging/…` and `production/…` copies of secrets once
every reader uses `stack/…`, and the old prefix in each IAM policy. The secrets that
applications read at runtime
(`infrastructure/index`, `infrastructure/iiif`, `config/dcapi` and the rest) stay: the
contract supplements Secrets Manager for non-secret facts and does not replace it for
secrets. If a secret is to be reshaped, that is a new secret under a new name and its
own add-then-remove cycle.

### What it costs

SSM reads are eventually visible only after the writer applies, as now. A consumer that
reads a parameter with a Terraform data source gets the value at plan time, so a change
upstream still needs a re-plan downstream. That is the same behaviour as remote state;
the gain is a declared interface, a single channel, and reach into SAM.

A parameter that is renamed or removed breaks consumers exactly as a removed output
does, so contract parameters follow the same add-then-remove rule for their whole
life, not only during this migration. Because the paths are greppable strings, add a
CI check in this repo that searches the organisation's repositories for a path and
fails any pull request that removes one still in use.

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

### Transition

**Phase 1.** Create each secret in Secrets Manager with the value currently in
`tfvars`, and commit the non-secret settings in each repo. Change each consumer to read
from the new sources and apply. For a value that ends up in a running service (an ECS
`secrets` reference in place of a plain environment variable, for example), the plan
should show a new task definition revision and nothing else; the service rolls onto it
with no interruption. Keep `tfvars` complete and current throughout, so that anyone can
still deploy the previous way.

**Phase 2.** Once every root and stack deploys without `tfvars`, remove the values from
it, remove the symlinks and the `tfvars` checkout from the dc-api-v2 workflow, and
archive the repository. Archive it; do not delete it. It is the only history of these
values.

Do not combine moving a secret with rotating it. Move first with the same value;
rotate later as a separate change.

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
credentials from working trees that may hold uncommitted changes (the Arch fix, until it was
committed on 2026-12-16, and the `iiif-server` work are examples). The state of production is whatever was last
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
SSM parameter that CI writes).

Transition: in phase 1 the workflow pushes both the commit tag and the existing mutable
tag, so anything still pointing at `latest` or the environment name keeps working, and
each service moves to commit-tagged task definitions. In phase 2, once no task
definition or script references a mutable tag, stop pushing it and make the ECR
repositories immutable. Setting immutability earlier would make the next push of
`latest` fail.

The awaited migration is a behaviour change, not an addition: from the day it lands, a
failing migration stops the deploy where it used to pass. Introduce it on staging
first and expect it to surface migrations that have been failing unnoticed.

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

For Meadow, the order is: the pipeline stack publishes the authorizer parameter (phase
1, and the stack output stays); Terraform switches to reading the parameter; only in
phase 2 is the stack lookup removed from Terraform. If the authorizer moves into
Terraform instead, create the new function and point CloudFront at it before removing
the old one from the SAM stack, so the distribution never references a deleted Lambda
version.

### dc-api-v2: remove build-time editing

- The `sed -Ei.orig` step in the Makefile no longer changes anything: no file contains
  the `#*` markers it looks for. Delete it and the `make reset` target. What remains is
  a plain `sam build`.
- Remove parameters from samconfigs and `bin/make_deploy_config.sh` that the template
  no longer declares (`DeployAPI`, `DeployAVDownload`, `ElasticsearchEndpoint`,
  `NussoApiKey`, `NussoBaseUrl`, `BuildMode`, `Dependencies`, `AzureOpenai*`). They are
  silently ignored now and mislead readers. This is safe at any time, because nothing
  receives them, but confirm it against the template on every deploy branch first
  (`deploy/staging`, `main`, `deploy/prototype`), since CI always reads `tfvars@main`.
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

- Add `dev-environment/infrastructure/aurora` with the same keys as the deployed
  secret, beside the existing `db` secret. Move `dbconfig` and any other reader to it.
  Remove `db` in phase 2, after every developer's tools are updated. Do not rename in
  place.
- Remove the duplicate `iiif` definition in
  `aws-developer-environment/common/secrets.tf`. Check first which of the two
  definitions is in effect, and keep that one, so the secret's content does not change.
- Keep the dev tier's scope names: `dev-environment` for the shared resources and
  `<owner>-dev` / `<owner>-test` for each developer's. They already distinguish dev
  from the deployed staging stack in the shared account, and nothing there needs
  renaming.
- Publish the dev tier under `/nul/dev-environment/...` and each developer's resources
  under `/nul/<owner>-dev/...` using the same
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

Review how credentials are stored and passed between components, and how broadly CI
and people are granted access. The specific findings and steps are kept privately, in
`docs/infrastructure-security-notes.md` in the private `tfvars` repository.

Every item removes access or a credential that something may be using, so each
follows the two phases strictly: add the replacement, move every user to it, prove the
old one is unused, then remove it. One item changes a live credential and so runs as
its own small cycle after phase 2.

## 10. Housekeeping

- **Align provider versions** across components (three AWS provider majors today), and
  add `required_providers` to Arch's Terraform, which has none.
- **Pin module sources** to a tag (`?ref=v1.2.0`) and tag this repo when modules change.
  Only AVR pins anything, and it pins to `main`.
- **Generate component READMEs** with `terraform-docs` in CI, so inputs and outputs
  cannot go stale.
- **Make tflint blocking**, and include `configuration` and `switchboard`.
- **Delete**, in phase 2 and only after the gate: Elastic Beanstalk, Jenkins and Travis
  files in the Rails apps, unused variables in Meadow's Terraform, the unused SSM
  parameters Meadow writes, and tfvars directories with no repo. Archive the legacy
  `iiif-server-terraform` and `nul-iiif-server` repos; before that, confirm their
  Terraform state and stacks hold no live resources, or the resources become
  unmanaged. "No reader found in the code" is not enough to delete a secret or
  parameter; use the access records described in the gate.
- **Replace** deprecated pieces as they are touched: the `template_file` data source in
  Meadow, `nodejs14.x` Lambdas in AVR and Arch, `nodejs18.x` in `data_services`.
- **Move this documentation** to the team docs site when it has been reviewed. The
  natural homes are `3._Operations_Guides/Build/` (currently a 2023 stub) and
  `2._Developer_Guides/Architecture_Diagrams/architecture_overview.md` (currently
  empty). The existing pages on Meadow's Terraform setup, the IIIF server and git
  branching describe retired mechanisms and should be updated or removed at the same
  time.

## Suggested sequence

Organised by the two phases. Within a phase, the order of the bullets is the order to
do them in.

### Phase 0: repairs and safety nets

Nothing in this phase changes an interface between components.

- Recommendation 1. The `fcrepo`, `dbschema` and Arch items are done; the remaining
  ones are open.
- Awaited migrations (recommendation 6), staging first.
- A scheduled job that plans every root in every workspace (recommendation 4). This is
  the safety net for everything after it: it shows a broken consumer within a day.
- State locking, if it is not already in use.
- A baseline inventory: for every secret, parameter and output, who writes it and who
  reads it, with `LastAccessedDate` recorded. The tables in architecture.md section 4
  are the starting point.
- Delete the vestigial `sed` step in dc-api-v2.

### Phase 1: add and switch

Nothing is removed. Every plan shows zero destroys.

1. **Producers publish.** Build `modules/contract` and `modules/platform`, with neutral
   scope names from the start. Widen IAM policies to the new prefixes. Publish from
   `core`, then `data_services`, `solrcloud` and `configuration`, then `fcrepo`, then
   the SAM stacks, then the applications. Apply dev, then staging, then production.
2. **Prove it on low-risk consumers.** Move `firewall` and `monitoring` to read load
   balancer ARNs and service names from the contract. Their tfvars entries stay.
3. **Shared workflows** (recommendation 5): stand up `ecs-deploy.yml` and move Meadow,
   AVR and Arch to it one at a time. Push commit-tagged images beside the mutable tag.
4. **Plan on every pull request** in this repo, then in the application repos.
5. **Split secrets from settings** (recommendation 3), one repo at a time, with the
   same values.
6. **Switch the remaining consumers** to the contract and the new secrets, one deploy
   each: dc-api-v2, `iiif-server`, Meadow's pipeline, Meadow, AVR, Arch, dc-nextjs,
   aws-scaling, goobi-install, collection-report. Restart each after it switches.
7. **Bring SAM stacks into CI**; add the replacements from recommendation 9.
8. **Dev tier** (recommendation 8): add the deployed names beside the dev-only ones and
   update the dev tools.
9. **Apply everything**, in dependency order, in each environment. Every root plans
   clean.

### Gate

Meet every condition in "The gate between the phases", per environment. Allow at least
two weeks after the last consumer switched.

### Phase 2: remove

Consumers first, producers last. Dev, then staging, then a soak, then production.

1. **Consumers** remove `modules/remote_state` calls, fallbacks to old names, and the
   tfvars entries the contract replaced. Apply.
2. **Applications** stop pushing mutable image tags; ECR repositories become immutable.
   Remove per-repo deploy scripts that the shared workflows replaced.
3. **Credentials:** remove the access and credentials that recommendation 9 replaced.
4. **Producers** remove what nothing reads, including the environment-named copies of
   secrets and the old IAM prefixes, in reverse dependency order: application
   outputs and parameters, then `fcrepo` and SAM stack outputs, then `data_services`,
   `solrcloud` and `configuration`, then `core`. Secrets go with their recovery window
   intact.
5. **Dev tier:** remove the dev-only secret names.
6. **`tfvars`:** remove migrated values, then archive the repository.
7. **Housekeeping deletions** (recommendation 10).
8. **Apply everything again** in each environment, restart every service once, and
   confirm every root plans clean.

One item in recommendation 9 changes a live credential and is its own small cycle
after phase 2.

### Afterwards

The add-then-remove rule stays in force for every later change to a published
parameter, secret or output.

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
   lasting requirement? The scope segment accommodates it either way, but it decides
   whether tenants are worth first-class support in the shared modules.
6. What should the deployed stack's scope be called? This document uses `stack`. The
   word is permanent once consumers depend on it, and it must never be usable as a
   developer id or tenant name.
7. Should `tfvars` remain the reviewable record of secret values, or is Secrets Manager
   version history enough?
8. Is CloudTrail retained long enough, in both accounts, to answer "has anything read
   this in the last two weeks"? The gate between the phases depends on it.
9. Are there consumers outside the `nulib` and `nulib-labs` organisations, or outside
   git altogether (scripts on the bastion, scheduled jobs, people's laptops), that read
   these secrets? A code search will not find them; only access records will.
