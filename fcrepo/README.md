## Description

This terraform project includes the resources required to run two Fedora repositories on ECS Fargate:

* Fedora 4.7.5 with S3 binary persistence (used by Arch)
* Fedora 6 with OCFL storage in S3 (used by AVR)

Both keep their databases on the shared Aurora cluster from `data_services`. Each database user is created by invoking the `data_services` `db-user` Lambda during apply.

## Prerequisites

* [core](../core/README.md)
* [data_services](../data_services/README.md)

## Secrets

* `cpu` - The amount of CPU to reserve for each Fedora task (default: `1024`)
* `memory` - The amount of RAM to reserve for each Fedora task (default: `3072`)

## Outputs

* `fedora4_endpoint` - The service discovery URL of the Fedora 4 repository
* `fedora6_endpoint` - The service discovery URL of the Fedora 6 repository, including the admin credentials
* `fedora6_ocfl_bucket` - The name of the S3 bucket holding Fedora 6 OCFL storage

The Fedora 4 endpoint is also written to the `<environment>/infrastructure/fcrepo` secret.

## Remote State

### Direct Access

```
data "terraform_remote_state" "fcrepo" {
  backend = "s3"

  config {
    bucket = var.state_bucket
    key    = "env:/${terraform.workspace}/fcrepo.tfstate"
  }
}
```

Outputs are available on `data.remote_state.fcrepo.outputs.*`

### Module Access

```
module "fcrepo" {
  source = "git::https://github.com/nulib/infrastructure.git//modules/remote_state"
  component = "fcrepo"
}
```

Outputs are available on `module.fcrepo.outputs.*`
