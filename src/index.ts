import { createHmac, timingSafeEqual } from "node:crypto";
import type { components, operations, paths } from "./types.js";
import type {
  CreateS3CredentialRequest,
  CreateS3CredentialResponse,
  DeleteS3CredentialResponse,
  S3CredentialSummary,
  UploadFileInput,
  UploadFileOptions,
  UploadFileResult,
  V1BillingBalanceResponse,
  V1BillingPortalSessionResponse,
  V1CancelJobResponse,
  V1CheckoutSessionRequest,
  V1CheckoutSessionResponse,
  V1CreateJobRequest,
  V1CreateJobResponse,
  V1DeleteJobFilesResponse,
  V1EstimateRequest,
  V1EstimateResponse,
  V1JobDetail,
  V1ListJobsParams,
  V1ListJobsResponse,
  V1PricingResponse,
  V1PurchasesResponse,
  V1UpdateAutoTopupRequest,
  V1UpdateAutoTopupResponse,
  V1UploadCompleteResponse,
  WaitForJobOptions,
  WebhookTestResponse,
} from "./v1-types.js";

export type { components, operations, paths };
export * from "./v1-types.js";

export const DEFAULT_BASE_URL = "https://api.convertrilo.com";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 15_000;
const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);

type ApproveBody =
  paths["/jobs/{id}/approve-unified"]["post"]["requestBody"] extends {
    content: { "application/json": infer B };
  }
    ? B
    : undefined;

type ConfirmBody = paths["/jobs/{id}/confirm"]["post"]["requestBody"] extends {
  content: { "application/json": infer B };
}
  ? B
  : undefined;

export type ClientConfig = {
  baseUrl?: string;
  getToken?: () => Promise<string> | string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
};

export type RequestOptions = {
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRetries?: number;
};

export type ApiErrorIssue = {
  path?: Array<string | number>;
  message?: string;
  code?: string;
  [key: string]: unknown;
};

type ParsedErrorPayload = {
  code?: string;
  message?: string;
  issues?: ApiErrorIssue[];
  details?: Record<string, unknown>;
};

function parseErrorBody(body: string): ParsedErrorPayload {
  if (!body || !body.trim()) return {};
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const obj = parsed as Record<string, unknown>;
    return {
      code: typeof obj.code === "string" ? obj.code : undefined,
      message: typeof obj.message === "string" ? obj.message : undefined,
      issues: Array.isArray(obj.issues) ? (obj.issues as ApiErrorIssue[]) : undefined,
      details: obj,
    };
  } catch {
    return {};
  }
}

function parseRetryAfterSeconds(headerValue: string | null, details?: Record<string, unknown>): number | undefined {
  if (headerValue) {
    const asNumber = Number(headerValue);
    if (Number.isFinite(asNumber) && asNumber >= 0) {
      return asNumber;
    }
    const asDate = Date.parse(headerValue);
    if (!Number.isNaN(asDate)) {
      return Math.max(0, Math.ceil((asDate - Date.now()) / 1000));
    }
  }
  const fromBody = details?.retryAfterSec ?? details?.retryAfter;
  if (typeof fromBody === "number" && Number.isFinite(fromBody) && fromBody >= 0) {
    return fromBody;
  }
  return undefined;
}

export class ConvertriloApiError extends Error {
  status: number;
  statusText: string;
  body: string;
  code?: string;
  apiMessage?: string;
  issues?: ApiErrorIssue[];
  details?: Record<string, unknown>;

  constructor(status: number, statusText: string, body: string) {
    const parsed = parseErrorBody(body);
    const label = parsed.code || statusText || "Error";
    const summary = parsed.message || body || statusText || "Request failed";
    super(`HTTP ${status} ${label}: ${summary}`);
    this.name = "ConvertriloApiError";
    this.status = status;
    this.statusText = statusText;
    this.body = body;
    this.code = parsed.code;
    this.apiMessage = parsed.message;
    this.issues = parsed.issues;
    this.details = parsed.details;
  }
}

export class RateLimitError extends ConvertriloApiError {
  retryAfterSec?: number;

  constructor(
    status: number,
    statusText: string,
    body: string,
    retryAfterSec?: number,
  ) {
    super(status, statusText, body);
    this.name = "RateLimitError";
    this.retryAfterSec = retryAfterSec;
  }
}

export class InsufficientCreditsError extends ConvertriloApiError {
  requiredCredits?: number;
  availableCredits?: number;
  requiredUsd?: number;

  constructor(status: number, statusText: string, body: string) {
    super(status, statusText, body);
    this.name = "InsufficientCreditsError";
    if (this.details) {
      if (typeof this.details.requiredCredits === "number") {
        this.requiredCredits = this.details.requiredCredits;
      }
      if (typeof this.details.availableCredits === "number") {
        this.availableCredits = this.details.availableCredits;
      }
      if (typeof this.details.requiredUsd === "number") {
        this.requiredUsd = this.details.requiredUsd;
      }
    }
  }
}

function buildApiError(res: Response, body: string): ConvertriloApiError {
  const parsed = parseErrorBody(body);
  if (res.status === 429) {
    const retryAfterSec = parseRetryAfterSeconds(
      res.headers.get("retry-after"),
      parsed.details,
    );
    return new RateLimitError(res.status, res.statusText, body, retryAfterSec);
  }
  if (
    res.status === 402 ||
    parsed.code === "insufficient_tokens" ||
    parsed.code === "insufficient_credits"
  ) {
    return new InsufficientCreditsError(res.status, res.statusText, body);
  }
  return new ConvertriloApiError(res.status, res.statusText, body);
}

/**
 * Timing-safe HMAC-SHA256 verification for Convertrilo managed webhooks.
 * Pass the raw request body (Buffer, Uint8Array, or string), the
 * `X-Webhook-Signature` header value, and your webhook signing secret.
 */
export function verifyWebhookSignature(
  payload: string | Buffer | Uint8Array,
  signature: string,
  secret: string,
): boolean {
  if (!secret || !signature || typeof signature !== "string") {
    return false;
  }
  const normalized = signature.startsWith("sha256=")
    ? signature.slice("sha256=".length)
    : signature;
  if (!/^[0-9a-f]{64}$/i.test(normalized)) {
    return false;
  }

  const expected = createHmac("sha256", secret).update(payload).digest();
  const actual = Buffer.from(normalized, "hex");
  if (expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}

function readEnvApiKey(): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  return process.env.CONVERTRILO_API_KEY || undefined;
}

function createAbortError(message = "The operation was aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) {
      out[key] = String(value);
    }
  }
  return out;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function getHeader(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function enc(segment: string | number): string {
  return encodeURIComponent(String(segment));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function normalizeLegacyStatusToV1(
  jobId: string,
  legacy: Record<string, unknown>,
): V1JobDetail {
  const hlsObj = isPlainObject(legacy.hls) ? legacy.hls : undefined;
  const playbackUrl =
    typeof legacy.playbackUrl === "string"
      ? legacy.playbackUrl
      : typeof hlsObj?.masterPlaylistUrl === "string"
        ? hlsObj.masterPlaylistUrl
        : null;
  return {
    id: typeof legacy.jobId === "string" ? legacy.jobId : jobId,
    status: typeof legacy.status === "string" ? legacy.status : "unknown",
    progress: typeof legacy.progress === "number" ? legacy.progress : null,
    codec: typeof legacy.codec === "string" ? legacy.codec : null,
    resolution: typeof legacy.resolution === "string" ? legacy.resolution : null,
    fps: typeof legacy.fps === "number" ? legacy.fps : null,
    externalId: typeof legacy.externalId === "string" ? legacy.externalId : null,
    metadata: isPlainObject(legacy.metadata) ? legacy.metadata : null,
    sourceFilename:
      typeof legacy.sourceFilename === "string" ? legacy.sourceFilename : null,
    outputFilename:
      typeof legacy.outputFilename === "string" ? legacy.outputFilename : null,
    downloadUrl:
      typeof legacy.downloadUrl === "string" ? legacy.downloadUrl : null,
    playbackUrl,
    encoderUsed: typeof legacy.encoder === "string" ? legacy.encoder : null,
    executionReport: isPlainObject(legacy.executionReport)
      ? legacy.executionReport
      : legacy,
    outputs: [],
    failureCode:
      typeof legacy.failureCode === "string" ? legacy.failureCode : null,
    failureMessage:
      typeof legacy.failureMessage === "string" ? legacy.failureMessage : null,
    finishedAt:
      typeof legacy.finishedAt === "string" ? legacy.finishedAt : null,
  };
}

type InternalRequestInit = RequestInit & {
  skipAuth?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  idempotencyKey?: string;
};

export class ConvertriloClient {
  readonly baseUrl: string;
  private getToken?: () => Promise<string> | string;
  private apiKey?: string;
  private fetchImpl: typeof fetch;
  private timeoutMs: number;
  private maxRetries: number;
  private retryDelayMs: number;

  constructor(config: ClientConfig = {}) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.getToken = config.getToken;
    this.apiKey = config.apiKey ?? readEnvApiKey();
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  }

  private async request<T>(
    path: string,
    init: InternalRequestInit = {},
  ): Promise<T> {
    const {
      skipAuth = false,
      timeoutMs = this.timeoutMs,
      maxRetries = this.maxRetries,
      idempotencyKey,
      signal: userSignal,
      headers: initHeaders,
      ...fetchInit
    } = init;

    const method = (fetchInit.method ?? "GET").toUpperCase();
    const headers = normalizeHeaders(initHeaders);

    if (idempotencyKey && !hasHeader(headers, "Idempotency-Key")) {
      headers["Idempotency-Key"] = idempotencyKey;
    }

    if (!skipAuth) {
      if (this.apiKey) {
        headers["X-API-Key"] = this.apiKey;
      } else if (this.getToken) {
        const token = await this.getToken();
        if (token) headers["Authorization"] = `Bearer ${token}`;
      }
    }

    const hasBody = fetchInit.body !== undefined && fetchInit.body !== null;
    if (hasBody && !hasHeader(headers, "Content-Type")) {
      headers["Content-Type"] = "application/json";
    }

    const canRetry =
      IDEMPOTENT_METHODS.has(method) ||
      Boolean(getHeader(headers, "Idempotency-Key"));

    const attemptsAllowed = canRetry ? Math.max(0, maxRetries) : 0;

    for (let attempt = 0; ; attempt++) {
      if (userSignal?.aborted) {
        throw userSignal.reason ?? createAbortError();
      }

      const controller = new AbortController();
      let timedOut = false;
      const onUserAbort = () => controller.abort(userSignal?.reason);
      userSignal?.addEventListener("abort", onUserAbort, { once: true });

      const timer =
        timeoutMs > 0 && Number.isFinite(timeoutMs)
          ? setTimeout(() => {
              timedOut = true;
              controller.abort(
                createAbortError(`Request timed out after ${timeoutMs}ms`),
              );
            }, timeoutMs)
          : undefined;

      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          ...fetchInit,
          method,
          headers,
          signal: controller.signal,
        });
      } catch (err) {
        if (timer) clearTimeout(timer);
        userSignal?.removeEventListener("abort", onUserAbort);
        if (timedOut) {
          throw createAbortError(`Request timed out after ${timeoutMs}ms`);
        }
        throw err;
      }

      if (timer) clearTimeout(timer);
      userSignal?.removeEventListener("abort", onUserAbort);

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const apiError = buildApiError(res, text);

        if (
          canRetry &&
          attempt < attemptsAllowed &&
          RETRYABLE_STATUS_CODES.has(res.status)
        ) {
          const retryAfterMs =
            apiError instanceof RateLimitError &&
            apiError.retryAfterSec !== undefined
              ? apiError.retryAfterSec * 1000
              : undefined;
          const backoffMs = Math.min(
            MAX_RETRY_DELAY_MS,
            retryAfterMs ?? this.retryDelayMs * 2 ** attempt,
          );
          await sleep(backoffMs, userSignal ?? undefined);
          continue;
        }

        throw apiError;
      }

      if (res.status === 204 || res.headers.get("content-length") === "0") {
        return undefined as T;
      }

      const text = await res.text();
      if (!text || !text.trim()) {
        return undefined as T;
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (
        contentType.includes("application/json") ||
        contentType.includes("+json") ||
        text.trimStart().startsWith("{") ||
        text.trimStart().startsWith("[")
      ) {
        try {
          return JSON.parse(text) as T;
        } catch {
          return text as unknown as T;
        }
      }

      return text as unknown as T;
    }
  }

  // ==========================================================================
  // Unified /v1 API (Recommended)
  // ==========================================================================

  async createV1Job(
    body: V1CreateJobRequest,
    options: RequestOptions = {},
  ): Promise<V1CreateJobResponse> {
    return this.request<V1CreateJobResponse>(`/v1/jobs`, {
      method: "POST",
      body: JSON.stringify(body),
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async completeV1Upload(
    jobId: string,
    options: RequestOptions = {},
  ): Promise<V1UploadCompleteResponse> {
    return this.request<V1UploadCompleteResponse>(
      `/v1/jobs/${enc(jobId)}/upload-complete`,
      {
        method: "POST",
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      },
    );
  }

  /**
   * 1-call direct upload helper:
   * 1. Creates a `/v1/jobs` job with `source: { type: "upload" }`.
   * 2. Uploads bytes (`Buffer | Uint8Array | Blob | string` file path in Node) to the presigned URL.
   * 3. Calls `POST /v1/jobs/:id/upload-complete` to probe and start encoding immediately.
   */
  async uploadFile(
    file: UploadFileInput,
    options: UploadFileOptions,
  ): Promise<UploadFileResult> {
    let bodyPayload: Uint8Array | Blob;
    let sizeBytes: number;
    let filename = options.filename;

    if (typeof file === "string") {
      const [{ readFile }, { basename }] = await Promise.all([
        import("node:fs/promises"),
        import("node:path"),
      ]);
      const buf = await readFile(file);
      bodyPayload = buf;
      sizeBytes = buf.byteLength;
      if (!filename) filename = basename(file);
    } else if (typeof Blob !== "undefined" && file instanceof Blob) {
      bodyPayload = file;
      sizeBytes = file.size;
    } else if (file instanceof Uint8Array) {
      bodyPayload = file;
      sizeBytes = file.byteLength;
    } else {
      throw new TypeError(
        "uploadFile expects a Buffer, Uint8Array, Blob, or file path string",
      );
    }

    const contentType = options.contentType ?? "application/octet-stream";
    const created = await this.createV1Job(
      {
        source: {
          type: "upload",
          filename,
          contentType,
          sizeBytes,
        },
        outputs: options.outputs,
        priority: options.priority,
        webhookUrl: options.webhookUrl,
        externalId: options.externalId,
        metadata: options.metadata,
      },
      {
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    );

    if (!created.upload?.url) {
      throw new Error("API did not return a presigned upload URL for upload job");
    }

    const putRes = await this.fetchImpl(created.upload.url, {
      method: created.upload.method || "PUT",
      headers: {
        "Content-Type": contentType,
      },
      body: bodyPayload as BodyInit,
      signal: options.signal,
    });

    if (!putRes.ok) {
      const errText = await putRes.text().catch(() => "");
      throw buildApiError(putRes, errText);
    }

    const completed = await this.completeV1Upload(created.id, {
      signal: options.signal,
    });

    const { upload: _upload, ...rest } = created;
    return {
      ...rest,
      status: completed.status,
      durationSec: completed.durationSec,
      alreadyQueued: completed.alreadyQueued,
      pricing: {
        ...created.pricing,
        estimatedCredits:
          completed.estimatedCredits ?? created.pricing.estimatedCredits,
        estimatedUsd: completed.estimatedUsd ?? created.pricing.estimatedUsd,
        reservedCredits:
          completed.reservedCredits ?? created.pricing.reservedCredits,
      },
    };
  }

  async getV1Job(
    jobId: string,
    options: RequestOptions = {},
  ): Promise<V1JobDetail> {
    return this.request<V1JobDetail>(`/v1/jobs/${enc(jobId)}`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async listV1Jobs(
    params: V1ListJobsParams = {},
    options: RequestOptions = {},
  ): Promise<V1ListJobsResponse> {
    const query = new URLSearchParams();
    if (params.status) query.set("status", params.status);
    if (params.codec) query.set("codec", params.codec);
    if (params.externalId) query.set("externalId", params.externalId);
    if (params.search) query.set("search", params.search);
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.cursor) query.set("cursor", params.cursor);
    const qs = query.toString();
    return this.request<V1ListJobsResponse>(`/v1/jobs${qs ? `?${qs}` : ""}`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async cancelV1Job(
    jobId: string,
    options: RequestOptions = {},
  ): Promise<V1CancelJobResponse> {
    return this.request<V1CancelJobResponse>(`/v1/jobs/${enc(jobId)}/cancel`, {
      method: "POST",
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async deleteV1JobFiles(
    jobId: string,
    options: RequestOptions = {},
  ): Promise<V1DeleteJobFilesResponse> {
    return this.request<V1DeleteJobFilesResponse>(
      `/v1/jobs/${enc(jobId)}/files`,
      {
        method: "DELETE",
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      },
    );
  }

  async estimateV1Job(
    body: V1EstimateRequest,
    options: RequestOptions = {},
  ): Promise<V1EstimateResponse> {
    return this.request<V1EstimateResponse>(`/v1/estimate`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  /**
   * Poll a job until it reaches a terminal state (`success`, `failed`, or `canceled`).
   * Resolves cleanly on `status === "success"` even when `downloadUrl` is null
   * (such as HLS `playbackUrl`, S3 destination, or multi-output jobs).
   */
  async waitForJob(
    jobId: string,
    options: WaitForJobOptions = {},
  ): Promise<V1JobDetail> {
    const pollIntervalMs = options.pollIntervalMs ?? 3_000;
    const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    const throwOnFailure = options.throwOnFailure ?? true;
    const deadline = Date.now() + timeoutMs;
    let useLegacy = Boolean(options.legacy);

    while (true) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? createAbortError();
      }

      let job: V1JobDetail;
      if (useLegacy) {
        const legacy = (await this.onDemandStatus(jobId, {
          signal: options.signal,
        })) as Record<string, unknown>;
        job = normalizeLegacyStatusToV1(jobId, legacy);
      } else {
        try {
          job = await this.getV1Job(jobId, { signal: options.signal });
        } catch (err) {
          if (err instanceof ConvertriloApiError && err.status === 404) {
            try {
              const legacy = (await this.onDemandStatus(jobId, {
                signal: options.signal,
              })) as Record<string, unknown>;
              useLegacy = true;
              job = normalizeLegacyStatusToV1(jobId, legacy);
            } catch {
              throw err;
            }
          } else {
            throw err;
          }
        }
      }

      options.onProgress?.(job);

      if (job.status === "success") {
        return job;
      }

      if (job.status === "failed" || job.status === "canceled") {
        if (!throwOnFailure) return job;
        throw new Error(
          job.failureMessage ||
            (job.status === "canceled"
              ? `Job ${jobId} was canceled`
              : `Job ${jobId} failed`),
        );
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`Timed out waiting for job ${jobId}`);
      }

      await sleep(Math.min(pollIntervalMs, remainingMs), options.signal);
    }
  }

  // ==========================================================================
  // /v1/billing/*
  // ==========================================================================

  async getPricing(options: RequestOptions = {}): Promise<V1PricingResponse> {
    return this.request<V1PricingResponse>(`/v1/billing/pricing`, {
      skipAuth: true,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async getBillingBalance(
    options: RequestOptions = {},
  ): Promise<V1BillingBalanceResponse> {
    return this.request<V1BillingBalanceResponse>(`/v1/billing/balance`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async listPurchases(
    options: RequestOptions = {},
  ): Promise<V1PurchasesResponse> {
    return this.request<V1PurchasesResponse>(`/v1/billing/purchases`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async createCheckoutSession(
    body: V1CheckoutSessionRequest = {},
    options: RequestOptions = {},
  ): Promise<V1CheckoutSessionResponse> {
    return this.request<V1CheckoutSessionResponse>(`/v1/billing/checkout`, {
      method: "POST",
      body: JSON.stringify(body),
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async createBillingPortalSession(
    options: RequestOptions = {},
  ): Promise<V1BillingPortalSessionResponse> {
    return this.request<V1BillingPortalSessionResponse>(`/v1/billing/portal`, {
      method: "POST",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async updateAutoTopup(
    body: V1UpdateAutoTopupRequest,
    options: RequestOptions = {},
  ): Promise<V1UpdateAutoTopupResponse> {
    return this.request<V1UpdateAutoTopupResponse>(`/v1/billing/auto-topup`, {
      method: "PATCH",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  // ==========================================================================
  // Saved S3 Credentials (/ondemand/credentials/s3)
  // ==========================================================================

  async listS3Credentials(
    options: RequestOptions = {},
  ): Promise<S3CredentialSummary[]> {
    return this.request<S3CredentialSummary[]>(`/ondemand/credentials/s3`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async createS3Credential(
    body: CreateS3CredentialRequest,
    options: RequestOptions = {},
  ): Promise<CreateS3CredentialResponse> {
    return this.request<CreateS3CredentialResponse>(`/ondemand/credentials/s3`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async deleteS3Credential(
    id: string,
    options: RequestOptions = {},
  ): Promise<DeleteS3CredentialResponse> {
    return this.request<DeleteS3CredentialResponse>(
      `/ondemand/credentials/s3/${enc(id)}`,
      {
        method: "DELETE",
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      },
    );
  }

  // ==========================================================================
  // Auth
  // ==========================================================================

  async login(
    body: paths["/auth/login"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ): Promise<
    paths["/auth/login"]["post"]["responses"]["200"]["content"]["application/json"]
  > {
    return this.request(`/auth/login`, {
      method: "POST",
      body: JSON.stringify(body),
      skipAuth: true,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  // ==========================================================================
  // Tokens (Legacy)
  // ==========================================================================

  async getBalance(options: RequestOptions = {}) {
    return this.request<
      paths["/tokens/balance"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/tokens/balance`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async reserveTokens(
    body: paths["/tokens/reserve"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request(`/tokens/reserve`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async releaseTokens(
    body: paths["/tokens/release"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request(`/tokens/release`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async deductTokens(
    body: paths["/tokens/deduct"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request(`/tokens/deduct`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  // ==========================================================================
  // Encode Presets
  // ==========================================================================

  async getEncodePresets(options: RequestOptions = {}) {
    return this.request<
      paths["/encode-presets"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/encode-presets`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async createEncodePreset(
    body: paths["/encode-presets"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/encode-presets"]["post"]["responses"]["201"]["content"]["application/json"]
    >(`/encode-presets`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async updateEncodePreset(
    id: string,
    body: paths["/encode-presets/{id}"]["patch"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/encode-presets/{id}"]["patch"]["responses"]["200"]["content"]["application/json"]
    >(`/encode-presets/${enc(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async deleteEncodePreset(id: string, options: RequestOptions = {}) {
    return this.request(`/encode-presets/${enc(id)}`, {
      method: "DELETE",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  // ==========================================================================
  // Output Destinations
  // ==========================================================================

  async getOutputDestinations(options: RequestOptions = {}) {
    return this.request<
      paths["/output-destinations"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/output-destinations`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async createOutputDestination(
    body: paths["/output-destinations"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/output-destinations"]["post"]["responses"]["201"]["content"]["application/json"]
    >(`/output-destinations`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async updateOutputDestination(
    id: string,
    body: paths["/output-destinations/{id}"]["patch"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/output-destinations/{id}"]["patch"]["responses"]["200"]["content"]["application/json"]
    >(`/output-destinations/${enc(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async deleteOutputDestination(id: string, options: RequestOptions = {}) {
    return this.request(`/output-destinations/${enc(id)}`, {
      method: "DELETE",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  // ==========================================================================
  // Legacy Jobs (/jobs)
  // ==========================================================================

  async createJob(
    body: paths["/jobs"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/jobs"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs`, {
      method: "POST",
      body: JSON.stringify(body),
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async probeDuration(id: string, options: RequestOptions = {}) {
    return this.request<
      paths["/jobs/{id}/probe-duration"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs/${enc(id)}/probe-duration`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async approveUnified(
    id: string,
    body?: ApproveBody,
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/jobs/{id}/approve-unified"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs/${enc(id)}/approve-unified`, {
      method: "POST",
      body: body ? JSON.stringify(body) : undefined,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async confirmJob(
    id: string,
    body?: ConfirmBody,
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/jobs/{id}/confirm"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs/${enc(id)}/confirm`, {
      method: "POST",
      body: body ? JSON.stringify(body) : undefined,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async cancelJob(id: string, options: RequestOptions = {}) {
    return this.request<
      paths["/jobs/{id}/cancel"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs/${enc(id)}/cancel`, {
      method: "POST",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async deleteJobFiles(id: string, options: RequestOptions = {}) {
    return this.request<
      paths["/jobs/{id}"]["delete"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs/${enc(id)}`, {
      method: "DELETE",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async jobStatus(id: string, options: RequestOptions = {}) {
    return this.request<
      paths["/jobs/{id}/status"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs/${enc(id)}/status`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  // ==========================================================================
  // Bulk Jobs
  // ==========================================================================

  async createJobsBulk(
    body: paths["/jobs/bulk"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/jobs/bulk"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs/bulk`, {
      method: "POST",
      body: JSON.stringify(body),
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async bulkStatus(ids: string[], options: RequestOptions = {}) {
    const query = new URLSearchParams({ ids: ids.join(",") });
    return this.request<
      paths["/jobs/bulk/status"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs/bulk/status?${query.toString()}`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async bulkConfirm(
    body: paths["/jobs/bulk/confirm"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/jobs/bulk/confirm"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs/bulk/confirm`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  // ==========================================================================
  // API Keys
  // ==========================================================================

  async getApiKeys(options: RequestOptions = {}) {
    return this.request<
      paths["/api-keys"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/api-keys`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async createApiKey(
    body: paths["/api-keys"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/api-keys"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/api-keys`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async revokeApiKey(id: string, options: RequestOptions = {}) {
    return this.request(`/api-keys/${enc(id)}`, {
      method: "DELETE",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  // ==========================================================================
  // Webhooks
  // ==========================================================================

  async getWebhooks(options: RequestOptions = {}) {
    return this.request<
      paths["/webhooks"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/webhooks`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async createWebhook(
    body: paths["/webhooks"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/webhooks"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/webhooks`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async updateWebhook(
    id: string,
    body: paths["/webhooks/{id}"]["patch"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/webhooks/{id}"]["patch"]["responses"]["200"]["content"]["application/json"]
    >(`/webhooks/${enc(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async deleteWebhook(id: string, options: RequestOptions = {}) {
    return this.request(`/webhooks/${enc(id)}`, {
      method: "DELETE",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async testWebhook(
    id: string,
    options: RequestOptions = {},
  ): Promise<WebhookTestResponse> {
    return this.request<WebhookTestResponse>(
      `/webhooks/${enc(id)}/test`,
      {
        method: "POST",
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      },
    );
  }

  async getWebhookDeliveries(id: string, options: RequestOptions = {}) {
    return this.request<
      paths["/webhooks/{id}/deliveries"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/webhooks/${enc(id)}/deliveries`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  // ==========================================================================
  // Streaming Upload
  // ==========================================================================

  async initStream(id: string, options: RequestOptions = {}) {
    return this.request<
      paths["/jobs/{id}/stream/init"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/jobs/${enc(id)}/stream/init`, {
      method: "POST",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async uploadChunk(
    id: string,
    index: number,
    data: Buffer | Blob | ArrayBuffer,
    options: RequestOptions = {},
  ) {
    return this.request(`/jobs/${enc(id)}/stream/chunk/${enc(index)}`, {
      method: "PUT",
      body: data as BodyInit,
      headers: { "Content-Type": "application/octet-stream" },
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async finalizeStream(
    id: string,
    body?: paths["/jobs/{id}/stream/finalize"]["post"]["requestBody"] extends {
      content: { "application/json": infer B };
    }
      ? B
      : Record<string, unknown>,
    options: RequestOptions = {},
  ) {
    return this.request(`/jobs/${enc(id)}/stream/finalize`, {
      method: "POST",
      body: body ? JSON.stringify(body) : undefined,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async abortStream(id: string, options: RequestOptions = {}) {
    return this.request(`/jobs/${enc(id)}/stream/abort`, {
      method: "POST",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  // ==========================================================================
  // On-Demand Encoding & Credentials (Legacy + Saved Credentials)
  // ==========================================================================

  async getGoogleDriveCredentials(options: RequestOptions = {}) {
    return this.request<
      paths["/ondemand/credentials/google-drive"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/ondemand/credentials/google-drive`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async createGoogleDriveCredential(
    body: paths["/ondemand/credentials/google-drive"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/ondemand/credentials/google-drive"]["post"]["responses"]["201"]["content"]["application/json"]
    >(`/ondemand/credentials/google-drive`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async deleteGoogleDriveCredential(id: string, options: RequestOptions = {}) {
    return this.request(`/ondemand/credentials/google-drive/${enc(id)}`, {
      method: "DELETE",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async onDemandEncode(
    body: paths["/ondemand/encode"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/ondemand/encode"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/ondemand/encode`, {
      method: "POST",
      body: JSON.stringify(body),
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async onDemandIngestFolder(
    body: paths["/ondemand/ingest/folder"]["post"]["requestBody"]["content"]["application/json"],
    options: RequestOptions = {},
  ) {
    return this.request<
      paths["/ondemand/ingest/folder"]["post"]["responses"]["200"]["content"]["application/json"]
    >(`/ondemand/ingest/folder`, {
      method: "POST",
      body: JSON.stringify(body),
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async onDemandStatus(jobId: string, options: RequestOptions = {}) {
    return this.request<
      paths["/ondemand/status/{jobId}"]["get"]["responses"]["200"]["content"]["application/json"]
    >(`/ondemand/status/${enc(jobId)}`, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  async onDemandCancel(jobId: string, options: RequestOptions = {}) {
    return this.request<
      paths["/ondemand/{jobId}"]["delete"]["responses"]["200"]["content"]["application/json"]
    >(`/ondemand/${enc(jobId)}`, {
      method: "DELETE",
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  /**
   * Legacy helper: submit an on-demand encode job and wait for completion.
   * Returns `downloadUrl` (or HLS `playbackUrl` / `masterPlaylistUrl`, or empty string for S3 outputs)
   * without hanging when `downloadUrl` is null.
   */
  async onDemandEncodeAndWait(
    sourceUrl: string,
    options: {
      codec?: "h264" | "h265" | "av1";
      resolution?: "480p" | "720p" | "1080p" | "1440p" | "2160p";
      fps?: number;
      quality?: "good" | "better" | "best";
      audioPolicy?: "auto" | "copy" | "transcode-aac" | "strip";
      frameRatePolicy?: "preserve" | "cap" | "force";
      scalePolicy?: "no-upscale" | "allow-upscale" | "downscale-only";
      priority?: "normal" | "high";
      outputExpiry?: number;
    } = {},
    pollInterval: number = 5000,
    maxAttempts: number = 120,
  ): Promise<string> {
    const job = await this.onDemandEncode({
      sourceUrl,
      ...options,
    });

    let attempts = 0;
    while (attempts < maxAttempts) {
      const status = (await this.onDemandStatus(job.jobId)) as Record<
        string,
        unknown
      >;

      if (status.status === "success") {
        const hlsObj = isPlainObject(status.hls) ? status.hls : undefined;
        return (
          (typeof status.downloadUrl === "string" && status.downloadUrl) ||
          (typeof status.playbackUrl === "string" && status.playbackUrl) ||
          (typeof hlsObj?.masterPlaylistUrl === "string" &&
            hlsObj.masterPlaylistUrl) ||
          ""
        );
      }

      if (status.status === "failed") {
        throw new Error(
          typeof status.failureMessage === "string"
            ? status.failureMessage
            : "Encoding failed",
        );
      }

      if (status.status === "canceled") {
        throw new Error("Job was canceled");
      }

      await sleep(pollInterval);
      attempts++;
    }

    throw new Error("Polling timeout: job did not complete in time");
  }
}

export { ConvertriloClient as Convertrilo };
