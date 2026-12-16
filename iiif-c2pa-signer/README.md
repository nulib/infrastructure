# @nulib/iiif-c2pa-signer

A post-processing hook for [serverless-iiif](https://github.com/samvera/serverless-iiif) that embeds signed [C2PA](https://c2pa.org/) content credentials in the images it generates. The credentials record how the image was derived (crop, resize, rotation, and so on) and link it to its source TIFF.

It was written for Northwestern University Libraries' IIIF service, and the signing agent name recorded in each manifest ("Northwestern University Libraries IIIF Service") is hard-coded. The signing itself is done by [@nulib/c2pa-signing](https://github.com/nulib/c2pa-signing).

## Requirements

- Node.js 22 or later
- serverless-iiif 8.1.0 or later, which introduced post-processing hooks
- `@contentauth/c2pa-node` `~0.9.8`
- `sharp` 0.35, which serverless-iiif 8.1.0 already uses
- An EC P-256 signing certificate and private key, stored in AWS Secrets Manager

## Installation

```sh
npm install --legacy-peer-deps @nulib/iiif-c2pa-signer @contentauth/c2pa-node@~0.9.8 sharp@~0.35.6
```

`--legacy-peer-deps` is needed because the package declares a `sharp` peer range of `~0.32.0`, but its bundled code needs the native binaries from 0.35. With 0.32 installed, images come back unsigned.

For Lambda, put the packages in a layer under `nodejs/node_modules`. [`iiif-server/c2pa-layer`](../iiif-server/c2pa-layer) is the layer NUL uses.

## Configuration

### Hook file

serverless-iiif finds hooks by looking for JSON files in `/opt/serverless-iiif/hooks`. Add one to the layer, for example `serverless-iiif/hooks/01-c2pa.json`:

```json
{
  "module": "@nulib/iiif-c2pa-signer",
  "config": {
    "secret": "${env:C2PA_SECRET}",
    "c2paNodePath": "/opt/index.node"
  },
  "onError": "passthrough"
}
```

| Setting | Required | Description |
| --- | --- | --- |
| `config.secret` | yes | Name or ARN of the Secrets Manager secret described below |
| `config.c2paNodePath` | no | Path to the `@contentauth/c2pa-node` native library, if it has been moved out of the package |
| `onError` | no | `fail` (the default) returns a 500 if the hook throws; `passthrough` returns the unsigned image |

### Secret

The secret is a JSON object:

| Key | Required | Description |
| --- | --- | --- |
| `certificate` | yes | PEM certificate chain, end-entity certificate first |
| `key` | yes | PEM private key |
| `tsa_url` | no | URL of an RFC 3161 time-stamp authority |

It is read once per Lambda execution environment, so a changed secret takes effect only in new ones.

### AWS setup

- **Permissions:** the IIIF function needs `secretsmanager:GetSecretValue` on the secret and `s3:GetObject` on the source images.
- **Source location:** each request to be signed must carry an `x-preflight-location` header with the source TIFF's S3 URI, such as `s3://bucket/path/to/image.tif`. NUL sets it in a CloudFront viewer-request function.
- **CloudFront:** forward `x-preflight-location` to the origin, and include the `c2pa` query parameter in the cache key.

## Usage

Signing is opt-in per request. Add `c2pa=true` to an image URL:

```
https://iiif.example.edu/iiif/3/abc123/full/max/0/default.jpg?c2pa=true
```

Without `c2pa=true`, the image is returned unchanged. With it, the hook fetches the source TIFF from S3, signs the generated image, and adds these response headers:

```
Cache-Control: no-store
X-IIIF-C2PA-Signed-Manifest: true
```

## When signing fails

| Problem | Result |
| --- | --- |
| The secret can't be read, `x-preflight-location` is missing, or the S3 request is refused | The hook throws, and `onError` decides what happens |
| `certificate` or `key` is missing from the secret | Unsigned image, nothing logged |
| `c2pa-node` or `sharp` can't be loaded, or signing fails (including an unreachable time-stamp authority) | Unsigned image, with a warning in the function's log |

**`X-IIIF-C2PA-Signed-Manifest: true` is sent even when the image comes back unsigned.** To confirm that an image was signed, inspect the file itself, for example with [Content Credentials Verify](https://contentcredentials.org/verify).

## Development

Building requires [Bun](https://bun.sh/).

```sh
bun install
bun run build
```

The build writes a single file, `dist/index.js`, with everything bundled except `@contentauth/c2pa-node` and sharp's native binaries. `npm publish` runs the build first. There are no automated tests.

## License

MIT
