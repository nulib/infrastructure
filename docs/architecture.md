# NUL RDC infrastructure: components and architecture

This document describes what exists today: the components in this repository, the
applications that deploy on top of them, and the wiring between them. It was written
from the code as of 2026-12-16. Nothing here was checked against live AWS state, so
where the code and the deployed stacks may differ, the text says so.

Companion documents:

- [deployment.md](deployment.md): how and in what order to deploy things
- [recommendations.md](recommendations.md): proposed changes
- [known-issues.md](known-issues.md): defects found, with file references; none fixed

## 1. The model in one page

- **Two deployed environments**, `staging` and `production`, each in its own AWS
  account. A third tier, the per-developer **dev environment**, lives in the staging
  account and is managed by the `aws-developer-environment` repo.
- **This repo (`infrastructure`)** holds the shared substrate: network, DNS, data
  stores, Fedora, Solr, IIIF, firewall, monitoring. Each top-level folder is one
  independently deployed component with its own state.
- **Application repos** (`meadow`, `avr`, `arch`, `dc-api-v2`, `dc-nextjs` and a few
  smaller ones) own their app-specific resources and deploy on top of the substrate.
- **Two IaC tools are in use.** Terraform for most things; AWS SAM / CloudFormation for
  Lambda-centric pieces (`iiif-server`, `fixity`, Meadow's ingest pipeline, all of
  `dc-api-v2`).
- **Deployment inputs** (`.tfvars` files and SAM config files, many containing secrets)
  live in the private `nulib/tfvars` repo and are symlinked into checkouts.
- **Components find each other through five channels**, described in section 4:
  Terraform remote state, Secrets Manager, SSM Parameter Store, CloudFormation stack
  outputs, and name-based lookups. Values copied by hand between tfvars files are a
  sixth, informal channel.

```mermaid
flowchart TB
  subgraph infra["infrastructure repo"]
    core["core<br/>VPC, DNS, ECR, OIDC role"]
    ds["data_services<br/>Aurora, OpenSearch, Redis"]
    fcrepo["fcrepo<br/>Fedora 4 + 6"]
    solr["solrcloud<br/>Solr + ZooKeeper"]
    cfg["configuration<br/>third-party credentials"]
    iiif["iiif-server (SAM)"]
    fixity["fixity (SAM)"]
    fw["firewall (WAF)"]
    mon["monitoring"]
  end

  subgraph apps["application repos"]
    dcapi["dc-api-v2 (SAM)"]
    mpipe["meadow pipeline (SAM)"]
    meadow["meadow (Terraform + ECS)"]
    avr["avr (Terraform + ECS)"]
    arch["arch (Terraform + ECS)"]
    dcnext["dc-nextjs (Terraform + Amplify)"]
  end

  core --> ds --> fcrepo
  core --> solr
  core --> cfg
  core --> fw
  core --> mon

  ds --> meadow
  ds --> avr
  ds --> arch
  fcrepo --> avr
  fcrepo --> arch
  solr --> avr
  solr --> arch

  ds -. "infrastructure/index secret" .-> dcapi
  cfg -. "infrastructure/nusso secret" .-> dcapi
  iiif -. "infrastructure/iiif secret" .-> meadow
  dcapi -. "config/dcapi secret" .-> mpipe
  mpipe -- "stack output" --> meadow
  fixity -- "stack output" --> meadow
  dcapi -- "API endpoint" --> dcnext

  meadow -. "load balancer ARN, service names" .-> fw
  avr -.-> fw
  arch -.-> fw
  meadow -.-> mon
  avr -.-> mon
  arch -.-> mon
```

Solid arrows are Terraform remote state or stack-output reads. Dotted arrows are
Secrets Manager reads or values copied into tfvars.

## 2. Environments

| Tier | AWS account | How it is selected |
| --- | --- | --- |
| staging | staging account | Terraform workspace `staging`; SAM `--config-env staging` or `samconfig.staging.yaml`; GitHub environment `staging` |
| production | production account | Terraform workspace `production`; SAM `production`; GitHub environment `production` |
| dev (per developer) | staging account | `SECRETS_PATH=dev-environment`, `DEV_PREFIX=<id>`; its own Terraform in `aws-developer-environment` |
| extra tenants in the staging account | staging account | `meadow-ai` (Meadow tfvars, IIIF and DC API samconfigs), `prototype` and `dc-test` (DC API samconfigs) |

Naming conventions that follow from `core`:

| Name | Value | Used for |
| --- | --- | --- |
| `stack.prefix` | the Terraform workspace name: `staging` or `production` | Secrets Manager path prefix, `SECRETS_PATH` |
| `stack.environment` | first letter of the workspace: `s` or `p` | resource names |
| `stack.namespace` | `stack-s` or `stack-p` | resource names, e.g. `stack-p-db-client` |
| `stack.tags` | `Department`, `Environment`, `Terraform` plus any from tfvars | default tags |

Many application resources use fixed names with no environment segment (`avr-lb`,
`arch-task-role`, ECS cluster `meadow`). They are unique only because staging and
production are separate accounts.

### Terraform state

Every Terraform root declares only a state key:

```hcl
terraform {
  backend "s3" {
    key = "core.tfstate"
  }
}
```

The bucket and region are supplied at `terraform init`. Every local checkout examined
was initialised against the bucket `nulterra-state-sandbox`, which is also the default
in `modules/remote_state`. With workspaces, the object key becomes
`env:/<workspace>/<key>`, for example `env:/staging/core.tfstate`.

The dev environment uses a different bucket, `nul-dev-environment-tfstate`.

**Open question:** S3 bucket names are global, so `nulterra-state-sandbox` exists in
exactly one account. Whether both workspaces' state lives in that one bucket and how
the other account's credentials reach it could not be determined from the code.

## 3. Components in this repository

| Component | Tool | State key or stack name | Reads state from | Last substantive change |
| --- | --- | --- | --- | --- |
| `core` | Terraform | `core.tfstate` | none | 2026-10 |
| `data_services` | Terraform | `data_services.tfstate` | core | 2026-09 |
| `fcrepo` | Terraform | `fcrepo.tfstate` | core, data_services | 2026-07 |
| `solrcloud` | Terraform | `solrcloud.tfstate` | core | 2026-10 |
| `configuration` | Terraform | `infrastructure_configuration.tfstate` | core | 2024-09 |
| `firewall` | Terraform | `firewall.tfstate` | core | 2026-09 |
| `monitoring` | Terraform | `monitoring.tfstate` | core | 2025-10 |
| `switchboard` | Terraform | `switchboard.tfstate` (production only) | none | 2023-02 |
| `iiif-server` | SAM | stack `nul-iiif-server` | none | 2026-12 |
| `fixity` | SAM | stack `stack-s-fixity` / `stack-p-fixity` | none | 2026-08 |
| `iiif-c2pa-signer` | library | none (npm package built into the IIIF layer) | n/a | 2026-12 |
| `modules/remote_state` | module | n/a | n/a | |
| `modules/replication` | module | n/a | n/a | |
| `modules/dbschema` | module | n/a (stale, see below) | core, data_services | 2021 |

Provider versions are not uniform: `core` and `switchboard` pin AWS provider `~> 4.0`,
`fcrepo`, `configuration` and `firewall` pin `~> 5.x`, and `data_services`, `solrcloud`
and `monitoring` pin `~> 6.0`. `.tool-versions` pins Terraform 1.16.0 and tflint
0.48.0.

### 3.1 core

The base of everything. No dependencies.

- **Network** (`vpc.tf`): VPC `10.1.0.0/16` by default, three public and three private
  subnets, VPC endpoints, a shared internal-HTTP security group.
- **DNS** (`dns.tf`): the environment's hosted zone, a public zone
  `<stack_name>.<hosted_zone>`, a private zone `<stack_name>.vpc.<hosted_zone>`, a Cloud
  Map private namespace `internal.<hosted_zone>` for service discovery, an optional
  Digital Collections zone, and any additional zones (each with its own certificate via
  `extra_cert/`).
- **Certificates** (`cert.tf`): the wildcard ACM certificate.
- **Containers** (`containers.tf`): ECR repositories `arch`, `avr`, `fcrepo4`, `meadow`
  with lifecycle policies. Tags are mutable. Looks up the pre-existing
  `ecsTaskExecutionRole` role and `allow-ecs-exec` policy.
- **CI access** (`github_actions.tf`): the GitHub OIDC provider and the IAM role
  `github-actions-role`, trusted for the repositories listed in
  `oidc_github_repositories`. The role has `AdministratorAccess`.
- **Bastion** (`bastion.tf`), **email** (`email.tf`).
- **Secret written:** `<prefix>/infrastructure/wildcard_cert` (`domain`,
  `certificate_arn`).

Outputs: `acm`, `bastion`, `ecs`, `stack`, `vpc`. `core/README.md` lists them, though it
is missing the newer `acm`, `stack.prefix`, `vpc.dc_dns_zone` and
`vpc.additional_zones` outputs and still describes Redis and Elasticsearch as part of
`core` (they moved to `data_services`).

### 3.2 data_services

Depends on `core`.

- **Aurora PostgreSQL Serverless v2** (`aurora.tf`): one cluster shared by all apps,
  master user `postgres`, reachable from the VPC CIDR and `10.0.0.0/16` (the dev VPC).
- **`<namespace>-db-user` Lambda**: creates a database and login role for an
  application. Meadow, AVR, Arch and goobi-install invoke it from their own Terraform.
  This replaced `modules/dbschema`.
- **`<namespace>-db-maintenance` Lambda**: cleans and vacuums tables on a schedule.
- **OpenSearch** (`opensearch.tf`): the domain, a snapshot bucket and role, read-only
  and full-access IAM policies.
- **Embedding model** (`opensearch_connector.tf`): a Bedrock connector role and a
  utility Lambda that Terraform invokes during apply to register and deploy the model
  inside OpenSearch. The resulting model ID is an output.
- **Redis** (`redis.tf`): a single-node ElastiCache cluster with a private DNS name.
- **Secrets written:** `<prefix>/infrastructure/aurora`, `.../cache`, `.../index`,
  `.../inference`, `.../ldap`.

Outputs: `aurora` (sensitive; includes the admin password and `user_lambda`),
`elasticsearch`, `inference`, `postgres` (now only `maintenance_lambda`), `redis`,
`search_snapshot_configuration`.

`data_services/README.md` documents `postgres.address`, `postgres.port`,
`postgres.client_security_group` and other outputs that were removed on 2026-09-08 when
the legacy RDS instance was retired.

### 3.3 fcrepo

Depends on `core` and `data_services`. Runs two Fedora repositories on ECS Fargate:

- **Fedora 4.7.5** (`fedora4.tf`): image `fcrepo4:4.7.5-s3multipart` from the `fcrepo4`
  ECR repo, binaries in S3. Used by Arch.
- **Fedora 6** (`fedora6.tf`): the public `fcrepo/fcrepo:6-tomcat9` image, OCFL storage
  in S3. Used by AVR.

Both buckets replicate to `us-west-2` in production (`modules/replication`).

- **Secret written:** `<prefix>/infrastructure/fcrepo` (`endpoint`, Fedora 4 only).
- **Outputs:** `fedora4_endpoint`, `fedora6_endpoint` (the Fedora 6 URL embeds the admin
  username and password), `fedora6_ocfl_bucket`.

**This component does not currently plan.** It still reads
`data_services.outputs.postgres.address`, `.port` and `.client_security_group` (six
references across `fedora4.tf` and `fedora6.tf`) and calls `modules/dbschema`, which
reads `postgres.admin_user` and `postgres.admin_password`. None of those outputs exist
since the Aurora migration. The running Fedora services are unaffected until someone
needs to change them.

### 3.4 solrcloud

Depends on `core`. A SolrCloud cluster on Fargate: three ZooKeeper members (the
`zookeeper-node/` module, each with a backup sidecar) and a Solr service whose tasks
carry a `join-cluster` sidecar. Two collections, `arch` and `avr`.

- **Utility Lambda `<namespace>-solr-utils`** (`backup-lambda/`): backup, restore,
  rebalance, prune and metrics operations.
- **Scheduled backups** to S3 (`backup.tf`) and **CloudWatch alarms** on live replica
  count (`monitoring.tf`).
- **Secret written:** `<prefix>/infrastructure/solrcloud` (`solr_url`,
  `zookeeper_servers`).
- **Outputs:** `solr`, `zookeeper` (includes the ZooKeeper password), `utils`.

`solrcloud/README.md` and `solrcloud/DEPLOYMENT_UPDATE.md` are current and detailed;
read them before changing anything here.

### 3.5 configuration

Depends on `core`. Contains no infrastructure. It takes a `secrets` map from tfvars and
writes one Secrets Manager secret per key at `<prefix>/infrastructure/<key>`. Current
keys: `ezid`, `nusso`, `azure_openai`. This is how third-party credentials get into the
same namespace as the infrastructure-generated secrets.

### 3.6 firewall

Depends on `core`. A WAFv2 web ACL attached to application load balancers.

- `firewall_type = "IP"` (staging): allow only NUL address ranges.
- `firewall_type = "SECURITY"` (production): managed rule groups, bot control, rate
  limits, country rate limiting.
- `resources` (tfvars) maps `arch`, `avr` and `meadow` to their load balancer ARNs.
- **Secret written:** `<prefix>/infrastructure/firewall`, holding a header name and
  random value that lets trusted callers bypass the firewall. Meadow reads it.

Because it needs the applications' load balancer ARNs, `firewall` is applied **after**
the applications, even though it lives in the base repo.

### 3.7 monitoring

Depends on `core`. CloudWatch alarms for load balancer 5xx counts and for ECS service
CPU and memory, an optional Slack notifier, and the Honeybadger status-page DNS record.
`load_balancers` and `services` in tfvars name the applications' load balancers and ECS
services, so this is also applied after the applications.

### 3.8 switchboard

No dependencies. Production only. A CloudFront distribution with a CloudFront Function
that redirects legacy hostnames to their current targets, driven by the `mappings`
variable. Unchanged since 2023.

### 3.9 iiif-server (SAM)

The IIIF image server.

- Nests the `serverless-iiif` application. The template currently points at a local
  path, `../../serverless-iiif/package.yml`, so a sibling checkout of
  `samvera/serverless-iiif` that has been packaged is required to deploy. The Serverless
  Application Repository reference is commented out.
- **Viewer-request function** (`viewer-request/`): Lambda@Edge authorisation, including
  HMAC-signed URLs. It finds its configuration in a secret named after the function,
  because Lambda@Edge cannot have environment variables.
- **C2PA signing layer** (`c2pa-layer/`, using `iiif-c2pa-signer/`): attaches content
  credentials to delivered images. Committed on 2026-12-03 and still being changed in
  the working tree. The template requires a `C2PASecret` parameter that only the
  `staging` samconfig section supplies.
- CloudFront distribution, cache and header policies, access logging, Route 53 record.
- **Secret written:** `<Namespace>/infrastructure/iiif` (`base`, `v2`, `v3`,
  `distribution_id`).

Its inputs are all samconfig parameters: the certificate ARN, the DC API endpoint, the
source (pyramid TIFF) bucket, and `ApiTokenKey`, which must equal `dc-api-v2`'s
`ApiTokenSecret`. Nothing enforces that equality; both values are typed into separate
files in `tfvars`.

`samconfig.yaml` is a symlink to `tfvars/iiif-server/samconfig.yaml` (note: not under
`tfvars/infrastructure/`). It has config-envs `staging`, `production` and `meadow-ai`.

### 3.10 fixity (SAM)

A small stack that nests the `serverless-fixity` state machine (from a sibling checkout,
`../../serverless-fixity/template.yaml`) and adds an `executeFixity` function that S3
notifications can invoke. Its output `executeFixityFunctionArn` is read by Meadow's
Terraform.

### 3.11 Shared modules

| Module | Purpose | Used by |
| --- | --- | --- |
| `modules/remote_state` | Reads `env:/<workspace>/<component>.tfstate` from the state bucket and returns its outputs | every component here except `core`, and meadow, avr, arch, aws-scaling, goobi-install, iiif-server-terraform |
| `modules/replication` | Cross-region S3 replication | fcrepo, avr |
| `modules/dbschema` | Creates a Postgres role and database over SSH through the bastion | fcrepo only. **Stale**: reads outputs that no longer exist. Superseded by the `db-user` Lambda |

External consumers reference modules as
`git::https://github.com/nulib/infrastructure.git//modules/remote_state`. Only AVR pins
a ref (`?ref=main`); the rest follow the default branch at `terraform init` time.

### 3.12 Other files at the repo root

- `.github/workflows/tflint.yml`: lints six of the Terraform components on push and pull
  request. It is advisory (`continue-on-error`) and does not cover `configuration` or
  `switchboard`. This is the only CI in the repo; nothing is planned or applied
  automatically.
- `*.plan` files in component directories, `terraform.tfstate.d/`, `solr_backups/`,
  `db_dumps/`, `db_copy`: local working files, gitignored or untracked.
- `utils/unused-lambda-layers.py`: a housekeeping script.

## 4. How components find each other

### 4.1 Terraform remote state

Only Terraform roots can use this, and only six outside this repo do.

| Consumer | State key | core | data_services | fcrepo | solrcloud |
| --- | --- | :-: | :-: | :-: | :-: |
| `data_services`, `solrcloud`, `configuration`, `firewall`, `monitoring` | | yes | | | |
| `fcrepo` | `fcrepo.tfstate` | yes | yes (broken) | | |
| `meadow/infrastructure/deploy` | `meadow.tfstate` | yes | yes | | |
| `avr/terraform` | `avr.tfstate` | yes | yes | yes | yes |
| `arch/terraform` | `arch.tfstate` | yes | yes | yes | yes |
| `aws-scaling` | `aws-scaling.tfstate` | yes | yes | | yes |
| `goobi-install` | `goobi.tfstate` | yes | yes | | |
| `iiif-server-terraform` (legacy) | `iiif.tfstate` | yes | | | |

Nothing outside this repo reads `firewall`, `monitoring`, `configuration` or
`switchboard` state. `dc-nextjs`, `work-archiver`, `dc-test-environment`, `clover` and
the docs site keep state in the same bucket but read no shared state.

What consumers take from each component:

- **core:** `stack.*`, `vpc.id`, subnets, DNS zones, `ecs.registry_url`,
  `ecs.task_execution_role_arn`, `bastion.security_group`.
- **data_services:** `aurora.endpoint`, `aurora.port`, `aurora.user_lambda`, `redis.*`,
  `postgres.maintenance_lambda`.
- **fcrepo:** `fedora4_endpoint` (Arch), `fedora6_endpoint` (AVR).
- **solrcloud:** `solr.*`, `zookeeper.*`, `utils.function_arn`.

### 4.2 Secrets Manager

This is the channel that SAM stacks and running applications use. Two namespaces:

- `<prefix>/infrastructure/<name>`: written by this repo.
- `<prefix>/config/<app>`: written by an application for itself and its consumers.

`<prefix>` is `staging`, `production`, or `dev-environment`. Applications receive it as
the `SECRETS_PATH` environment variable (or a `SecretsPath`, `ConfigPrefix`,
`SecretsPrefix` or `Namespace` SAM parameter, depending on the stack).

| Secret | Written by | Keys | Read by |
| --- | --- | --- | --- |
| `infrastructure/wildcard_cert` | core | `domain`, `certificate_arn` | none found |
| `infrastructure/aurora` | data_services | `host`, `port`, `username`, `password` | `dbconfig` dev tool |
| `infrastructure/cache` | data_services | `address`, `port` | none found |
| `infrastructure/index` | data_services | `endpoint`, `embedding_model`, `embedding_dimensions` | meadow, dc-api-v2 (API, chat), collection-report, `es-proxy` |
| `infrastructure/inference` | data_services | `name`, `endpoint`, `dimensions` | mapped in Meadow, not read |
| `infrastructure/ldap` | data_services | LDAP connection settings | none found |
| `infrastructure/fcrepo` | fcrepo | `endpoint` | none found |
| `infrastructure/solrcloud` | solrcloud | `solr_url`, `zookeeper_servers` | collection-report |
| `infrastructure/firewall` | firewall | `security_header` | meadow |
| `infrastructure/iiif` | iiif-server (SAM) | `base`, `v2`, `v3`, `distribution_id` | meadow, dc-api-v2 MCP |
| `infrastructure/ezid` | configuration | `shoulder`, `user`, `password`, `url` | meadow |
| `infrastructure/nusso` | configuration | `api_key`, `base_url` | meadow, dc-api-v2 |
| `infrastructure/azure_openai` | configuration | API key and deployment ids | dc-api-v2 chat fetches it but uses no key |
| `config/meadow` | meadow (Terraform) | `buckets`, `db`, `dc`, `streaming`, `mediaconvert`, ... | meadow, dc-api-v2 MCP (`streaming.base_url`) |
| `config/meadow-pipeline` | meadow pipeline (SAM) | seven Lambda ARNs | meadow |
| `config/dcapi` | dc-api-v2 (SAM) | `api_token_secret`, `base_url` | dc-api-v2, meadow, meadow pipeline (at deploy time) |
| `config/av-download` | dc-api-v2 (SAM) | state machine and MediaConvert settings | dc-api-v2 |
| `config/c2pa_cert` | no writer found in any repo | `certificate`, `key`, `tsa_url` | dc-api-v2, Meadow `pyramid-tiff` Lambda |

Two secrets are named after a Lambda function instead of following the scheme: the IIIF
viewer-request configuration and Meadow's stream-authorizer configuration. Both are
Lambda@Edge functions.

Several secrets have no reader. AVR and Arch do not use Secrets Manager at all: they
take Solr, Fedora, Redis and database settings from remote state and receive them as
ECS environment variables.

### 4.3 SSM Parameter Store

Used only by the two Rails applications. Each app's Terraform writes its settings under
`/avr/Settings/...` or `/arch/Settings/...`, and an initializer
(`config/initializers/_aws_config.rb`) loads everything under `$SSM_PARAM_PATH/Settings`
into the `config` gem at boot. There is no environment segment in the path.

`/avr/Settings/streaming/signing_key` (the CloudFront private key) is read by AVR but
not created by Terraform; it is put there by hand.

The docs site's Terraform writes `/docs/s3_bucket` for its own CI. Meadow writes two
parameters that nothing reads.

The `tfvars` README describes exporting tfvars to SSM under `/tfvars/...` with
`bin/import` and `bin/export`. No JSON exports remain in that repo and no Terraform
reads those parameters; the mechanism is retired.

### 4.4 CloudFormation stack outputs

Meadow's Terraform reads two stacks by name:

- `<stack_name>-<env>-pipeline` output `StreamAuthorizerArn` (its own SAM stack)
- `stack-<env>-fixity` output `executeFixityFunctionArn` (this repo's `fixity`)

There are no CloudFormation exports or `Fn::ImportValue` anywhere.

### 4.5 Lookups by name

Terraform `data` sources that find a resource by a conventional name: ECR repositories
`meadow`, `avr`, `arch`; roles `ecsTaskExecutionRole` and `github-actions-role`; policy
`allow-ecs-exec`; security group `stack-<env>-db-client`; the `internal.<zone>` Cloud
Map namespace; Route 53 zones; ACM certificates by domain; subnets by `SubnetType` tag;
Lambda layer `ffmpegLayer` (AVR; no definition was found in this repo).

These are real dependencies that neither Terraform nor any document records.

### 4.6 Values copied between tfvars files

The least visible channel. The same value is typed into more than one file in `tfvars`:

| Value | Appears in |
| --- | --- |
| DC API token signing secret | `dc-api/samconfig.*.yaml` (`ApiTokenSecret`), `iiif-server/samconfig.yaml` (`ApiTokenKey`), `aws-developer-environment/common` (`dc_api_secret`) |
| DC API endpoint URL | `iiif-server` samconfig, `dc-next` tfvars, `dc-api` samconfig, Meadow tfvars (`digital_collections_url`) |
| Pyramid and streaming bucket names | Meadow tfvars, `dc-api` samconfig, `iiif-server` samconfig |
| VPC id | Meadow tfvars (`vpc_id`), although Meadow already reads `core` state |
| Load balancer ARNs, ECS service names | `infrastructure/firewall`, `infrastructure/monitoring` |
| NUSSO, Honeybadger and EZID credentials | several apps' tfvars and `infrastructure/configuration` |
| MediaConvert ARNs, certificate ARNs | `dc-api` samconfig, others |

## 5. Applications

### 5.1 Meadow

Ingest and management application; the writer of the OpenSearch index.

| Piece | Location | Tool | Deployed by |
| --- | --- | --- | --- |
| Ingest pipeline Lambdas, stream authorizer | `infrastructure/pipeline/` | SAM, stack `meadow-<s\|p>-pipeline` | hand: `make pipeline-deploy ENV=<env>` |
| App infrastructure | `infrastructure/deploy/` | Terraform, `meadow.tfstate` | hand |
| Application image | `app/Dockerfile` | Docker to ECR `meadow:latest` | GitHub Actions |
| Test substrate | `infrastructure/localstack/` | Terraform against LocalStack | CI and local tests |

Terraform creates the S3 buckets, 15 SQS queues, the ECS cluster and services (`meadow`
and `livebook`), the load balancer, the streaming CloudFront distribution, the database
user (by invoking the `db-user` Lambda) and the `config/meadow` secret.

At boot the application reads its configuration from Secrets Manager, using
`SECRETS_PATH` and `MEADOW_CONFIG`. The same code path serves all three tiers; only the
prefix changes. `MEADOW_TENANT` prefixes queue, database and index names, which is how
several developers and the `meadow-ai` tenant share one account.

### 5.2 dc-api-v2

Public read API, chat, MCP server and A/V download. One SAM root stack (`dc-api-v2`)
with nested stacks for `api`, `chat`, `av-download` and `docs`. The MCP server is a
function inside the `api` stack, not its own stack.

- No Terraform. All inputs are SAM parameters from `tfvars/dc-api/samconfig.<env>.yaml`.
- Deployed by GitHub Actions, which checks out `nulib/tfvars` to get the samconfig.
- Reads `infrastructure/index`, `infrastructure/nusso`, `infrastructure/iiif`,
  `config/meadow` and `config/c2pa_cert` at runtime.
- Writes `config/dcapi` and `config/av-download`.
- `EnvironmentPrefix` prefixes index names (`<prefix>-dc-v2-work`). It is unset in
  staging and production, which are separated by account.
- `ApiConfigPrefix` lets a per-developer stack write its own `config/dcapi` without
  overwriting the shared one.

### 5.3 dc-nextjs

Public UI. A Terraform root (`terraform/`, `dc-nextjs.tfstate`) creates an AWS Amplify
app connected to the GitHub repository, a domain association and a sitemap bucket.
Amplify builds and deploys on push; the build spec is inline in the Terraform. All
configuration is Amplify environment variables set from `tfvars/dc-next/*.tfvars`. It
reads no remote state and no secrets.

### 5.4 AVR and Arch

Rails applications (Avalon and Hyrax) with the same deployment shape:

- `terraform/` creates the ECS cluster, `webapp` and `worker` services, load balancer,
  buckets, SQS queues, SSM settings, and the database user via the `db-user` Lambda.
- GitHub Actions builds an image, pushes it to ECR tagged with the environment name,
  runs a one-off migration task, and forces a redeploy.
- Configuration is ECS task environment variables plus SSM settings.

Differences: AVR authenticates CI with the OIDC role and Arch still uses static IAM
keys. AVR reads Fedora 6 and Arch reads Fedora 4. AVR's default branch is
`nu/deploy/staging`.

### 5.5 Smaller consumers

| Repo | Tool | Coupling |
| --- | --- | --- |
| `aws-scaling` | Terraform | Reads core, data_services, solrcloud. Step Functions that scale staging down at night and up in the morning |
| `goobi-install` | Terraform | Reads core, data_services |
| `work-archiver` | Terraform | tfvars only |
| `collection-report` | SAM | Reads `infrastructure/index` and `infrastructure/solrcloud` secrets |
| `dc-test-environment` | Terraform | Standalone; cross-account |
| `repodev_planning_and_docs/terraform` | Terraform | Name lookups only |
| `iiif-server-terraform`, `nul-iiif-server` | Terraform, SAM | Legacy predecessors of `iiif-server` here |

## 6. The dev environment

`aws-developer-environment` builds a scaled-down copy of the substrate in the staging
account, with its own state bucket and no remote state reads.

- **`common/`** (state `shared.tfstate`): a VPC `10.0.0.0/16` peered with the staging
  VPC, one Aurora cluster, one OpenSearch domain, one ECS task running Fedora, Solr and
  Redis together, an IIIF server, a fixity function, DNS for
  `dev.rdc.library.northwestern.edu`, and a wildcard certificate.
- **`individual/`** (state `ide.tfstate`, one workspace per developer): the developer's
  EC2 instance, plus per-developer S3 buckets and SQS queues named
  `<owner>-<dev|test>-...`.

It publishes the same secret layout under the `dev-environment` prefix, which is what
lets application code run unchanged:

| Deployed | Dev equivalent | Note |
| --- | --- | --- |
| `staging/infrastructure/index` | `dev-environment/infrastructure/index` | same keys plus `dashboard` |
| `staging/infrastructure/aurora` | `dev-environment/infrastructure/db` | **different name** |
| `staging/infrastructure/iiif` | `dev-environment/infrastructure/iiif` | defined twice in `common/secrets.tf` |
| `staging/config/meadow` | `dev-environment/config/meadow` | shared by all developers; uses `db.user` where the infrastructure secret uses `username` |
| `staging/config/dcapi` | `dev-environment/config/dcapi` | created by Terraform, not by a DC API deploy |
| `staging/config/meadow-pipeline` | `dev-environment/config/meadow-pipeline` | from the shared `meadow-dev-pipeline` SAM stack |

How each application runs in dev:

| App | Dev mechanism |
| --- | --- |
| Meadow | `mix phx.server` on the dev box with `SECRETS_PATH=dev-environment`; per-developer resources created by `mix meadow.setup`; LocalStack for tests |
| dc-api-v2 | `make serve` runs a Bun server locally from a generated `env.json`; optionally `make deploy` creates a personal stack `dc-api-<prefix>` |
| dc-nextjs | `npm run dev` with environment variables |
| AVR, Arch | `nul-rdc-devtools/bin/app-environment <app>` writes an `.envrc` |

`app-environment` supports only `arch` and `avr`, and for both it reads the database
settings from `dev-environment/config/meadow`. Everything else it writes is hard-coded.

`nul-rdc-devtools/scripts/terraform-helpers.sh` provides the shell helpers used for
deploys: `tfselect <env>` (sets `AWS_PROFILE=<env>-admin` and selects the workspace),
`tfplan` and `tfapply`.

## 7. The tfvars repository

Private repo `nulib/tfvars`. Files reach a checkout by manual symlink, except in the
`dc-api-v2` deploy workflow, which checks the repo out.

| tfvars directory | Used by | Form |
| --- | --- | --- |
| `infrastructure/<component>/` | this repo's Terraform components and `fixity` | `<workspace>.tfvars`; `samconfig.yaml` for fixity |
| `iiif-server/` | this repo's `iiif-server` | `samconfig.yaml` with one section per environment |
| `meadow/` | `meadow/infrastructure/deploy` | `staging`, `production`, `meadow-ai` tfvars |
| `meadow/lambdas/` | `meadow/infrastructure/pipeline` | `samconfig.yaml` with one section per environment |
| `dc-api/` | `dc-api-v2` | one `samconfig.<env>.yaml` per environment |
| `dc-next/` | `dc-nextjs/terraform` | `<workspace>.tfvars` |
| `avr/`, `arch/`, `work-archiver/` | the matching repo | `<workspace>.tfvars` |
| `aws-developer-environment/{common,individual}/` | the matching repo | `terraform.tfvars` |
| `collection-report/` (untracked), `understory/` | SAM apps | `samconfig.<env>.yaml` |

Things to know:

- Directory names do not always match repo names (`dc-api` for `dc-api-v2`, `dc-next`
  for `dc-nextjs`, `meadow/lambdas` for `infrastructure/pipeline`), and `iiif-server`
  sits at the top level while `fixity` sits under `infrastructure/`.
- SAM configs come in two shapes: one file per environment selected with
  `--config-file`, or one file with a section per environment selected with
  `--config-env`.
- The files mix secrets (API keys, passwords, tokens) with plain settings (sizes,
  hostnames, bucket names).
- Directories with no corresponding repo on the dev box or only empty files:
  `elastic-proxy`, `fen`, `modelofmodels`, `nul-finding-aids-pdf`, `treetop`, `docs`.
- The README describes the retired SSM export mechanism and does not mention SAM.

## 8. Known inconsistencies

Collected here so they are not mistaken for intended design. File and line references
for each are in [known-issues.md](known-issues.md); proposed remedies are in
[recommendations.md](recommendations.md).

1. `fcrepo` and `modules/dbschema` reference `data_services` outputs that were removed.
   `arch/terraform` at `HEAD` has the same problem; the fix is uncommitted in the Arch
   working tree.
2. Component READMEs for `core` and `data_services` list outputs that no longer match.
3. `iiif-server` and `fixity` depend on sibling checkouts of other repositories at fixed
   relative paths.
4. Three AWS provider major versions are in use across eight Terraform components.
5. Secret names differ between dev and deployed tiers (`db` and `aurora`).
6. `config/c2pa_cert` is read by two applications and written by nothing.
7. Secrets and outputs that carry credentials: `aurora` output (admin password),
   `zookeeper` output (password), `fedora6_endpoint` (embedded credentials).
8. `github-actions-role` has `AdministratorAccess` and is shared by every repository in
   the trust list.
9. Stale artefacts: `*.plan` files, legacy IIIF repos, unused tfvars directories, the
   retired SSM export scripts, Elastic Beanstalk and Jenkins files in the Rails apps.
