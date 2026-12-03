import { type LambdaFunctionURLEvent as LambdaEvent } from "aws-lambda";

export type ProcessorSpec = {
  id: string;
  info: boolean;
  region: string;
  size: string;
  rotation: string;
  quality: string;
  format: string;
};

export type PostProcessorInput = {
  body: Buffer;
  contentType: string;
  canonicalLink?: string;
  profileLink?: string;
  request: {
    uri: string;
    path: string;
    headers: Readonly<Record<string, string | undefined>>;
  };
  iiifParams: ProcessorSpec;
  event: LambdaEvent;
};

export type PostProcessorOutput = {
  body?: Buffer | Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
};

export type PostProcessorConfig = Record<string, unknown>;

// What a post-processor module exports.
export interface PostProcessorModule {
  init?: (config: PostProcessorConfig) => void | Promise<void>;
  // Return undefined to leave the image unchanged.
  postProcess: (
    input: PostProcessorInput
  ) => PostProcessorOutput | void | Promise<PostProcessorOutput | void>;
}

export type OnErrorPolicy = "fail" | "passthrough";

export type PostProcessedImage = {
  body: Buffer;
  contentType: string;
  headers: Record<string, string>;
};