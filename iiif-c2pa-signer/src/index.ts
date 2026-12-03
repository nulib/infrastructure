import type { PostProcessorInput, PostProcessorOutput } from "./post-processor";
import type { ReadableStream } from "stream";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { C2PASigner } from "./c2pa";
import { c2paActions } from "./c2pa_actions";

const AGENT = "Northwestern University Libraries IIIF Service";

type InitConfig = {
  c2paNodePath?: string;
  secret: string;
}

type C2PAConfig = {
  certificate: string;
  key: string;
  tsa_url: string;
}

let processorConfig: C2PAConfig;

export async function init(config: InitConfig) {
  const client = new SecretsManagerClient({});
  const command = new GetSecretValueCommand({ SecretId: config.secret });
  const response = await client.send(command);
  processorConfig = JSON.parse(response.SecretString || "{}");
  if (config.c2paNodePath) {
    process.env.C2PA_LIBRARY_PATH = config.c2paNodePath;
  }
}

export async function postProcess(input: PostProcessorInput): Promise<PostProcessorOutput> {
  if (input.event.queryStringParameters?.c2pa !== "true") return {};

  const s3Uri = input.event.headers["x-preflight-location"];
  if (!s3Uri) throw new Error("Missing x-preflight-location header");

  const s3Url = new URL(s3Uri);
  const stream = await new S3Client({}).send(
    new GetObjectCommand({
      Bucket: s3Url.hostname,
      Key: s3Url.pathname.slice(1)
    })
  );
  const signer = new C2PASigner(
    stream.Body as ReadableStream,
    {
      softwareAgent: AGENT,
      mimeType: "image/tiff",
      certificate: processorConfig?.certificate,
      key: processorConfig?.key,
      tsaUrl: processorConfig?.tsa_url,
    }
  );
  const actions = c2paActions(AGENT, { ...input.iiifParams, debugBorder: false });
  const signed = await signer.addContentCredentials({ data: input.body, type: input.contentType }, "edit", actions) as Buffer;
  return {
    body: signed,
    headers: {
      "Cache-Control": "no-store",
      "X-IIIF-C2PA-Signed-Manifest": "true",
    }
  };
}