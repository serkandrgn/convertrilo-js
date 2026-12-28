import {
  ConvertriloClient,
  DEFAULT_BASE_URL,
  type V1CreateJobRequest,
  type V1JobDetail,
  type WaitForJobOptions,
} from "./index.js";

export type JsonRecord = Record<string, unknown>;

export type AutomationConfig = {
  baseUrl?: string;
  apiKey?: string;
};

export type WaitOptions = WaitForJobOptions & {
  onPoll?: (status: V1JobDetail) => void;
};

const terminalStatuses = new Set(["success", "failed", "canceled"]);

export function createAutomationClient(config: AutomationConfig = {}) {
  const baseUrl =
    config.baseUrl ??
    process.env.CONVERTRILO_BASE_URL ??
    DEFAULT_BASE_URL;
  const apiKey = config.apiKey ?? process.env.CONVERTRILO_API_KEY;

  if (!apiKey) {
    throw new Error(
      "Missing CONVERTRILO_API_KEY. Set the environment variable or pass apiKey.",
    );
  }

  return new ConvertriloClient({ baseUrl, apiKey });
}

export function createAutomationClientFromResolvedConfig(
  config: AutomationConfig,
) {
  const baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
  const apiKey = config.apiKey;

  if (!apiKey) {
    throw new Error(
      "Missing API key. Run `convertrilo login` or set CONVERTRILO_API_KEY.",
    );
  }

  return new ConvertriloClient({ baseUrl, apiKey });
}

export function parseJsonRecord(value: string, label: string): JsonRecord {
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as JsonRecord;
}

export async function createV1EncodeJob(
  client: ConvertriloClient,
  request: V1CreateJobRequest,
  idempotencyKey?: string,
) {
  return client.createV1Job(request, { idempotencyKey });
}

export async function waitForJob(
  client: ConvertriloClient,
  jobId: string,
  options: WaitOptions = {},
): Promise<V1JobDetail> {
  return client.waitForJob(jobId, {
    pollIntervalMs: options.pollIntervalMs,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    throwOnFailure: options.throwOnFailure ?? false,
    legacy: options.legacy,
    onProgress: (job) => {
      options.onProgress?.(job);
      options.onPoll?.(job);
    },
  });
}

export function isTerminalStatus(status: unknown): boolean {
  return typeof status === "string" && terminalStatuses.has(status);
}
