#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  ConvertriloApiError,
  ConvertriloClient,
  DEFAULT_BASE_URL,
  type V1CreateJobRequest,
  type V1Destination,
  type V1EstimateRequest,
  type V1Output,
  type V1Priority,
  type V1Quality,
} from "./index.js";
import {
  createAutomationClientFromResolvedConfig,
  waitForJob,
} from "./automation.js";
import { readCliConfig } from "./config.js";

const MCP_SERVER_VERSION = "1.0.0";

export type JsonRpcRequest = {
  jsonrpc?: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
};

type ToolCallParams = {
  name?: string;
  arguments?: Record<string, unknown>;
};

const safeDestinationSchema = {
  type: "object",
  description:
    "Delivery target. Use saved destinationId or credentialId for S3/Google Drive — never pass raw secret keys.",
  properties: {
    type: { type: "string", enum: ["cdn", "s3", "gdrive"] },
    destinationId: {
      type: "string",
      description: "Saved output destination UUID from the Convertrilo dashboard.",
    },
    credentialId: {
      type: "string",
      description: "Saved S3 or Google Drive credential UUID.",
    },
    bucket: { type: "string" },
    key: { type: "string" },
    keyPrefix: { type: "string" },
    folderId: { type: "string" },
    fileName: { type: "string" },
    retentionDays: { type: "number", minimum: 1, maximum: 30 },
  },
  additionalProperties: false,
};

const safeOutputSchema = {
  type: "object",
  required: ["type"],
  properties: {
    type: {
      type: "string",
      enum: ["encode", "hls", "screenshots", "storyboard", "preview_clip"],
    },
    presetId: { type: "string" },
    codec: { type: "string", enum: ["h264", "h265", "av1"] },
    container: { type: "string", enum: ["mp4", "mkv", "webm", "mov"] },
    packaging: { type: "string", enum: ["cmaf", "ts"] },
    quality: { type: "string", enum: ["standard", "optimal", "premium"] },
    resolution: {
      type: "string",
      enum: ["360p", "480p", "540p", "720p", "1080p", "1440p", "2160p", "4320p"],
    },
    fps: { type: "number", minimum: 1, maximum: 120 },
    audioPolicy: {
      type: "string",
      enum: ["auto", "copy", "transcode-aac", "strip"],
    },
    frameRatePolicy: { type: "string", enum: ["preserve", "cap", "force"] },
    scalePolicy: {
      type: "string",
      enum: ["no-upscale", "allow-upscale", "downscale-only"],
    },
    hdr: { type: "string", enum: ["sdr", "preserve"] },
    renditions: {
      type: "array",
      minItems: 1,
      maxItems: 6,
      items: {
        type: "object",
        required: ["height"],
        properties: {
          height: { type: "number", minimum: 240, maximum: 2160 },
          videoBitrate: { type: "string" },
          audioBitrate: { type: "string" },
        },
        additionalProperties: false,
      },
    },
    segmentDuration: { type: "number", minimum: 2, maximum: 10 },
    gopSeconds: { type: "number", minimum: 1, maximum: 6 },
    privatePlayback: { type: "boolean" },
    subtitleWebvttUrl: { type: "string" },
    subtitleLanguage: { type: "string" },
    subtitleName: { type: "string" },
    quantity: { type: "number", minimum: 1, maximum: 20 },
    intervalSec: { type: "number", minimum: 1, maximum: 120 },
    width: { type: "number", minimum: 80, maximum: 1920 },
    columns: { type: "number", minimum: 1, maximum: 20 },
    formats: {
      type: "array",
      items: { type: "string", enum: ["jpg", "webp", "avif"] },
    },
    snippets: { type: "number", minimum: 2, maximum: 15 },
    snippetDurationSec: { type: "number", minimum: 0.5, maximum: 5 },
    transformations: {
      type: "array",
      items: { type: "object", additionalProperties: true },
    },
    destination: safeDestinationSchema,
  },
  additionalProperties: false,
};

export const tools = [
  {
    name: "create_job",
    description:
      "Create a unified /v1/jobs video encoding, adaptive HLS/CMAF streaming, storyboard, screenshot, or preview clip job. Uses saved credentialId / destinationId for S3 and Google Drive (never raw secret keys).",
    inputSchema: {
      type: "object",
      required: ["source", "outputs"],
      properties: {
        source: {
          type: "object",
          required: ["type"],
          properties: {
            type: { type: "string", enum: ["url", "s3", "gdrive"] },
            url: { type: "string", description: "Public video URL (for type: url)." },
            credentialId: {
              type: "string",
              description: "Saved S3 or Google Drive credential UUID.",
            },
            bucket: { type: "string" },
            key: { type: "string" },
            fileId: { type: "string" },
            filename: { type: "string" },
          },
          additionalProperties: false,
        },
        outputs: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: safeOutputSchema,
        },
        priority: { type: "string", enum: ["normal", "high"] },
        webhookUrl: { type: "string" },
        externalId: { type: "string" },
        metadata: { type: "object", additionalProperties: true },
        idempotencyKey: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_encode_job",
    description:
      "Shorthand to create a single-output /v1/jobs MP4 or HLS encode job from a source URL. Use destinationId or credentialId for S3/Drive outputs instead of raw secrets.",
    inputSchema: {
      type: "object",
      required: ["sourceUrl"],
      properties: {
        sourceUrl: { type: "string", description: "Readable source video URL." },
        outputType: {
          type: "string",
          enum: ["encode", "hls"],
          default: "encode",
        },
        codec: { type: "string", enum: ["h264", "h265", "av1"] },
        resolution: {
          type: "string",
          enum: ["360p", "480p", "540p", "720p", "1080p", "1440p", "2160p", "4320p"],
        },
        container: { type: "string", enum: ["mp4", "mkv", "webm", "mov"] },
        packaging: { type: "string", enum: ["cmaf", "ts"] },
        quality: { type: "string", enum: ["standard", "optimal", "premium"] },
        fps: { type: "number" },
        renditions: {
          type: "array",
          items: {
            type: "object",
            required: ["height"],
            properties: {
              height: { type: "number", minimum: 240, maximum: 2160 },
              videoBitrate: { type: "string" },
              audioBitrate: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        audioPolicy: {
          type: "string",
          enum: ["auto", "copy", "transcode-aac", "strip"],
        },
        frameRatePolicy: { type: "string", enum: ["preserve", "cap", "force"] },
        scalePolicy: {
          type: "string",
          enum: ["no-upscale", "allow-upscale", "downscale-only"],
        },
        priority: { type: "string", enum: ["normal", "high"] },
        destinationId: {
          type: "string",
          description: "Saved output destination UUID.",
        },
        credentialId: {
          type: "string",
          description: "Saved S3 credential UUID for S3 output.",
        },
        keyPrefix: { type: "string" },
        webhookUrl: { type: "string" },
        externalId: { type: "string" },
        metadata: { type: "object", additionalProperties: true },
        idempotencyKey: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "estimate_job",
    description:
      "Estimate transparent USD and credit cost for a /v1/jobs configuration before submitting it.",
    inputSchema: {
      type: "object",
      required: ["durationSec", "outputs"],
      properties: {
        durationSec: { type: "number", minimum: 1, maximum: 86400 },
        priority: { type: "string", enum: ["normal", "high"] },
        outputs: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: safeOutputSchema,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_job_status",
    description:
      "Read full details for a Convertrilo job, including status, progress, playbackUrl (HLS), downloadUrl, per-output VMAF scores, and credit cost.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_jobs",
    description:
      "List recent Convertrilo jobs with optional filtering by status, codec, externalId, or search query.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string" },
        codec: { type: "string" },
        externalId: { type: "string" },
        search: { type: "string" },
        limit: { type: "number", minimum: 1, maximum: 100 },
        cursor: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wait_for_job",
    description:
      "Poll a Convertrilo job until success, failed, or canceled. Works cleanly for MP4, HLS (playbackUrl), S3, and multi-output jobs.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: { type: "string" },
        pollIntervalMs: { type: "number", default: 3000 },
        timeoutMs: { type: "number", default: 1800000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cancel_job",
    description:
      "Cancel a queued or running Convertrilo job and atomically release held credits.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_token_balance",
    description:
      "Read the authenticated Convertrilo credit & USD balance and estimated remaining encoding minutes.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

function paramsObject(params: unknown): Record<string, unknown> {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return {};
  }
  return params as Record<string, unknown>;
}

function stringArg(
  args: Record<string, unknown>,
  name: string,
  required = false,
): string | undefined {
  const value = args[name];
  if (typeof value === "string" && value.length > 0) return value;
  if (required) throw new Error(`${name} is required`);
  return undefined;
}

function numberArg(args: Record<string, unknown>, name: string): number | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new Error(`${name} must be a number`);
}

function objectArg(
  args: Record<string, unknown>,
  name: string,
): Record<string, unknown> | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function stripRawSecrets(obj: unknown): void {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj) stripRawSecrets(item);
    return;
  }
  const rec = obj as Record<string, unknown>;
  if ("secretAccessKey" in rec || "accessKeyId" in rec) {
    throw new Error(
      "Raw S3 accessKeyId/secretAccessKey are not accepted via MCP. Save credentials in Convertrilo and pass destinationId or credentialId instead.",
    );
  }
  for (const val of Object.values(rec)) {
    stripRawSecrets(val);
  }
}

async function resolveClient(requireAuth = true): Promise<ConvertriloClient> {
  const saved = await readCliConfig();
  const baseUrl =
    process.env.CONVERTRILO_BASE_URL ?? saved.baseUrl ?? DEFAULT_BASE_URL;
  const apiKey = process.env.CONVERTRILO_API_KEY ?? saved.apiKey;
  if (!requireAuth && !apiKey) {
    return new ConvertriloClient({ baseUrl });
  }
  return createAutomationClientFromResolvedConfig({ apiKey, baseUrl });
}

async function callTool(params: unknown): Promise<unknown> {
  const toolCall = paramsObject(params) as ToolCallParams;
  const args = paramsObject(toolCall.arguments);

  if (toolCall.name === "estimate_job") {
    const durationSec = numberArg(args, "durationSec");
    if (durationSec === undefined) throw new Error("durationSec is required");
    if (!Array.isArray(args.outputs) || args.outputs.length === 0) {
      throw new Error("outputs must be a non-empty array");
    }
    const client = await resolveClient(false);
    return client.estimateV1Job({
      durationSec,
      priority: stringArg(args, "priority") as V1Priority | undefined,
      outputs: args.outputs as V1Output[],
    } satisfies V1EstimateRequest);
  }

  const client = await resolveClient(true);

  if (toolCall.name === "create_job") {
    stripRawSecrets(args);
    const source = objectArg(args, "source");
    if (!source) throw new Error("source is required");
    if (!Array.isArray(args.outputs) || args.outputs.length === 0) {
      throw new Error("outputs must be a non-empty array");
    }
    const payload: V1CreateJobRequest = {
      source: source as V1CreateJobRequest["source"],
      outputs: args.outputs as V1Output[],
      priority: stringArg(args, "priority") as V1Priority | undefined,
      webhookUrl: stringArg(args, "webhookUrl"),
      externalId: stringArg(args, "externalId"),
      metadata: objectArg(args, "metadata"),
    };
    return client.createV1Job(payload, {
      idempotencyKey: stringArg(args, "idempotencyKey"),
    });
  }

  if (toolCall.name === "create_encode_job") {
    stripRawSecrets(args);
    const sourceUrl = stringArg(args, "sourceUrl", true)!;
    const outputType = stringArg(args, "outputType") ?? "encode";
    const destinationId = stringArg(args, "destinationId");
    const credentialId = stringArg(args, "credentialId");
    const keyPrefix = stringArg(args, "keyPrefix");
    const destination: V1Destination | undefined =
      destinationId || credentialId
        ? { type: "s3", destinationId, credentialId, keyPrefix }
        : undefined;

    const quality = stringArg(args, "quality") as V1Quality | undefined;
    let outputSpec: V1Output;
    if (outputType === "hls") {
      outputSpec = {
        type: "hls",
        codec: stringArg(args, "codec") as "h264" | "h265" | undefined,
        packaging: stringArg(args, "packaging") as "cmaf" | "ts" | undefined,
        quality,
        fps: numberArg(args, "fps"),
        renditions: Array.isArray(args.renditions)
          ? (args.renditions as Array<{ height: number; videoBitrate?: string; audioBitrate?: string }>)
          : undefined,
        destination,
      };
    } else {
      outputSpec = {
        type: "encode",
        codec: stringArg(args, "codec") as "h264" | "h265" | "av1" | undefined,
        resolution: stringArg(args, "resolution") as any,
        container: stringArg(args, "container") as any,
        quality,
        fps: numberArg(args, "fps"),
        audioPolicy: stringArg(args, "audioPolicy") as any,
        frameRatePolicy: stringArg(args, "frameRatePolicy") as any,
        scalePolicy: stringArg(args, "scalePolicy") as any,
        destination,
      };
    }

    return client.createV1Job(
      {
        source: { type: "url", url: sourceUrl },
        outputs: [outputSpec],
        priority: stringArg(args, "priority") as V1Priority | undefined,
        webhookUrl: stringArg(args, "webhookUrl"),
        externalId: stringArg(args, "externalId"),
        metadata: objectArg(args, "metadata"),
      },
      { idempotencyKey: stringArg(args, "idempotencyKey") },
    );
  }

  if (toolCall.name === "get_job_status") {
    const jobId = stringArg(args, "jobId", true)!;
    try {
      return await client.getV1Job(jobId);
    } catch (err) {
      if (err instanceof ConvertriloApiError && err.status === 404) {
        return client.onDemandStatus(jobId);
      }
      throw err;
    }
  }

  if (toolCall.name === "list_jobs") {
    return client.listV1Jobs({
      status: stringArg(args, "status"),
      codec: stringArg(args, "codec"),
      externalId: stringArg(args, "externalId"),
      search: stringArg(args, "search"),
      limit: numberArg(args, "limit"),
      cursor: stringArg(args, "cursor"),
    });
  }

  if (toolCall.name === "wait_for_job") {
    return waitForJob(client, stringArg(args, "jobId", true)!, {
      pollIntervalMs: numberArg(args, "pollIntervalMs"),
      timeoutMs: numberArg(args, "timeoutMs"),
      throwOnFailure: false,
    });
  }

  if (toolCall.name === "cancel_job") {
    return client.cancelV1Job(stringArg(args, "jobId", true)!);
  }

  if (toolCall.name === "get_token_balance") {
    return client.getBillingBalance();
  }

  throw new Error(`Unknown tool: ${toolCall.name ?? "missing"}`);
}

/**
 * Handles a single parsed JSON-RPC 2.0 request or notification.
 * Returns the JSON-RPC response object, or `null` for notifications (which must receive no response).
 */
export async function handleJsonRpcRequest(
  request: JsonRpcRequest,
): Promise<Record<string, unknown> | null> {
  const isNotification = request.id === undefined;

  if (request.method === "notifications/initialized" || request.method.startsWith("notifications/")) {
    return null;
  }

  if (request.method === "ping") {
    return isNotification ? null : { jsonrpc: "2.0", id: request.id, result: {} };
  }

  if (request.method === "initialize") {
    return isNotification
      ? null
      : {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: {
              name: "convertrilo-mcp",
              version: MCP_SERVER_VERSION,
            },
          },
        };
  }

  if (request.method === "tools/list") {
    return isNotification
      ? null
      : { jsonrpc: "2.0", id: request.id, result: { tools } };
  }

  if (request.method === "tools/call") {
    if (isNotification) return null;
    try {
      const response = await callTool(request.params);
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(response, null, 2),
            },
          ],
        },
      };
    } catch (err) {
      const message =
        err instanceof ConvertriloApiError
          ? `${err.name} (${err.status}${err.code ? ` ${err.code}` : ""}): ${err.apiMessage || err.body || err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          content: [
            {
              type: "text",
              text: message,
            },
          ],
          isError: true,
        },
      };
    }
  }

  // Per JSON-RPC 2.0 spec, never send error responses for unknown notifications.
  if (isNotification) {
    return null;
  }

  return {
    jsonrpc: "2.0",
    id: request.id,
    error: {
      code: -32601,
      message: `Method not found: ${request.method}`,
    },
  };
}

function send(message: unknown) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const isMain =
  process.argv[1] && existsSync(process.argv[1]) &&
  fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);

if (isMain) {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    if (!line.trim()) return;
    void (async () => {
      let request: JsonRpcRequest;
      try {
        request = JSON.parse(line) as JsonRpcRequest;
      } catch {
        send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }

      const response = await handleJsonRpcRequest(request);
      if (response !== null) {
        send(response);
      }
    })();
  });
}
