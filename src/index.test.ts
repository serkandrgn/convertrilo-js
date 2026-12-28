import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  Convertrilo,
  ConvertriloApiError,
  ConvertriloClient,
  DEFAULT_BASE_URL,
  InsufficientCreditsError,
  RateLimitError,
  verifyWebhookSignature,
} from "./index.js";
import { formatProgressValue } from "./cli.js";
import { handleJsonRpcRequest, tools as mcpTools } from "./mcp.js";

it("starts both npm binaries through symlinks", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "convertrilo-bin-"));
  try {
    const cli = join(dir, "convertrilo");
    const mcp = join(dir, "convertrilo-mcp");
    await symlink(new URL("./cli.js", import.meta.url), cli);
    await symlink(new URL("./mcp.js", import.meta.url), mcp);
    const version = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" }).trim();
    assert.match(version, /^\d+\.\d+\.\d+/);
    const reply = execFileSync(process.execPath, [mcp], {
      encoding: "utf8",
      input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n",
    });
    assert.equal(JSON.parse(reply).result.serverInfo.version, version);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("ConvertriloClient defaults & auth", () => {
  it("defaults baseUrl to https://api.convertrilo.com and reads CONVERTRILO_API_KEY from env", async () => {
    const prev = process.env.CONVERTRILO_API_KEY;
    process.env.CONVERTRILO_API_KEY = "cvr_env_test_key";
    try {
      const calls: Array<{ url: string; headers: Headers }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        calls.push({
          url: String(input),
          headers: new Headers(init?.headers),
        });
        return jsonResponse({
          currency: "USD",
          availableCredits: 500,
          reservedCredits: 0,
          availableUsd: 5,
          reservedUsd: 0,
          estimatedMinutes1080pH264: 625,
          estimatedMinutes1080pAv1: 208,
          trialGrantRemaining: 0,
          trialExpiresAt: null,
          hasStripeCustomer: false,
          autoTopup: {
            enabled: false,
            thresholdCents: 500,
            amountCents: 2500,
            monthlySpendCapCents: null,
          },
        });
      };

      const client = new Convertrilo({ fetchImpl: mockFetch });
      assert.equal(client.baseUrl, DEFAULT_BASE_URL);
      assert.equal(client instanceof ConvertriloClient, true);

      const bal = await client.getBillingBalance();
      assert.equal(bal.availableCredits, 500);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://api.convertrilo.com/v1/billing/balance");
      assert.equal(calls[0].headers.get("X-API-Key"), "cvr_env_test_key");
    } finally {
      if (prev === undefined) delete process.env.CONVERTRILO_API_KEY;
      else process.env.CONVERTRILO_API_KEY = prev;
    }
  });

  it("sends login() without Authorization or X-API-Key headers", async () => {
    let capturedHeaders: Headers | null = null;
    const client = new ConvertriloClient({
      apiKey: "cvr_should_not_be_sent",
      fetchImpl: async (_input, init) => {
        capturedHeaders = new Headers(init?.headers);
        return jsonResponse({ accessToken: "jwt_1", refreshToken: "ref_1" });
      },
    });

    const res = await client.login({
      email: "dev@example.com",
      password: "password123",
    });
    assert.equal(res.accessToken, "jwt_1");
    assert.equal(capturedHeaders!.has("Authorization"), false);
    assert.equal(capturedHeaders!.has("X-API-Key"), false);
  });

  it("encodes path parameters with encodeURIComponent and handles testWebhook()", async () => {
    const urls: string[] = [];
    const client = new ConvertriloClient({
      baseUrl: "https://api.example.test",
      apiKey: "cvr_test",
      fetchImpl: async (input) => {
        urls.push(String(input));
        return jsonResponse({ ok: true, status: 204, message: "Test webhook delivered" });
      },
    });

    const result = await client.testWebhook("wh/123?bad=1");
    assert.equal(result.ok, true);
    assert.equal(result.status, 204);
    assert.equal(
      urls[0],
      "https://api.example.test/webhooks/wh%2F123%3Fbad%3D1/test",
    );
  });

  it("supports per-second pricing & estimate fields (baseRatePerSecondUsd, billedSeconds, perSecondCredits)", async () => {
    const client = new ConvertriloClient({
      baseUrl: "https://api.example.test",
      apiKey: "cvr_test",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/v1/billing/pricing")) {
          return jsonResponse({
            currency: "USD",
            usdPerCredit: 0.01,
            baseRatePerSecondUsd: 0.00015,
            baseRatePerMinuteUsd: 0.009,
            baseRatePerMinuteCredits: 0.9,
            trialStarterCredits: 100,
            trialStarterUsd: 1,
            trialDays: 14,
            multipliers: {
              resolution: {
                "480p": 0.5,
                "720p": 0.75,
                "1080p": 1,
                "1440p": 1.5,
                "2160p": 2,
                "4320p": 8,
              },
              codec: { h264: 1, h265: 1, av1: 5 },
              quality: { standard: 1, optimal: 1, premium: 1 },
              priority: { normal: 1, high: 2 },
              fps: { "30": 1, "60": 2 },
              hlsBundleDiscount: 0.85,
            },
            utilityPerMinCredits: {
              screenshots: 0.15,
              storyboard: 0.2,
              preview_clip: 0.3,
            },
            packs: [],
          });
        }
        if (url.endsWith("/v1/estimate")) {
          return jsonResponse({
            currency: "USD",
            usdPerCredit: 0.01,
            baseUsdPerSecond: 0.00015,
            durationSec: 45,
            billedSeconds: 45,
            priority: "normal",
            totalPerMinuteCredits: 0.9,
            totalEstimatedCredits: 0.675,
            totalEstimatedUsd: 0.0068,
            outputs: [
              {
                index: 0,
                type: "encode",
                perSecondCredits: 0.015,
                perMinuteCredits: 0.9,
                estimatedCredits: 0.675,
                estimatedUsd: 0.0068,
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const pricing = await client.getPricing();
    assert.equal(pricing.baseRatePerSecondUsd, 0.00015);
    assert.equal(pricing.multipliers.codec.av1, 5);
    assert.equal(pricing.multipliers.quality.premium, 1);

    const est = await client.estimateV1Job({
      durationSec: 45,
      outputs: [{ type: "encode", codec: "h264", resolution: "1080p", quality: "premium" }],
    });
    assert.equal(est.billedSeconds, 45);
    assert.equal(est.baseUsdPerSecond, 0.00015);
    assert.equal(est.outputs[0].perSecondCredits, 0.015);
  });
});

describe("Unified /v1/jobs, waitForJob (HLS fix) & uploadFile", () => {
  it("createV1Job + waitForJob resolves cleanly for HLS even when downloadUrl is null", async () => {
    let pollCount = 0;
    const progressEvents: Array<{ status: string; progress: number | null }> = [];

    const client = new ConvertriloClient({
      baseUrl: "https://api.example.test",
      apiKey: "cvr_test",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";

        if (method === "POST" && url.endsWith("/v1/jobs")) {
          const body = JSON.parse(String(init?.body));
          assert.equal(body.source.type, "url");
          assert.equal(body.outputs[0].type, "hls");
          return jsonResponse(
            {
              id: "job_hls_1",
              status: "queued",
              priority: "normal",
              externalId: null,
              metadata: null,
              sourceFilename: "master.mp4",
              upload: null,
              outputs: [
                {
                  id: "out_1",
                  index: 0,
                  type: "hls",
                  status: "queued",
                  perMinuteCredits: 1.5,
                },
              ],
              pricing: {
                currency: "USD",
                usdPerCredit: 0.01,
                perMinuteCredits: 1.5,
                estimatedCredits: 1.5,
                estimatedUsd: 0.015,
                reservedCredits: 2,
              },
              expiresAt: "2026-12-31T00:00:00.000Z",
              statusUrl: "https://api.example.test/v1/jobs/job_hls_1",
            },
            201,
          );
        }

        if (method === "GET" && url.endsWith("/v1/jobs/job_hls_1")) {
          pollCount++;
          if (pollCount === 1) {
            return jsonResponse({
              id: "job_hls_1",
              status: "running",
              progress: 35,
              downloadUrl: null,
              playbackUrl: null,
              outputs: [],
            });
          }
          return jsonResponse({
            id: "job_hls_1",
            status: "success",
            progress: 100,
            downloadUrl: null,
            playbackUrl: "https://cdn.convertrilo.com/users/u1/v1/job_hls_1/outputs/0-hls/master.m3u8",
            outputs: [
              {
                id: "out_1",
                index: 0,
                type: "hls",
                status: "success",
                playbackUrl:
                  "https://cdn.convertrilo.com/users/u1/v1/job_hls_1/outputs/0-hls/master.m3u8",
                downloadUrl: null,
                vmafScore: 94.2,
                bytesOut: 1024000,
                billedCredits: 1.5,
                errorMessage: null,
              },
            ],
          });
        }

        throw new Error(`Unexpected request: ${method} ${url}`);
      },
    });

    const created = await client.createV1Job({
      source: { type: "url", url: "https://example.com/master.mp4" },
      outputs: [
        {
          type: "hls",
          codec: "h264",
          packaging: "cmaf",
          renditions: [{ height: 1080 }, { height: 720 }, { height: 480 }],
        },
      ],
    });
    assert.equal(created.id, "job_hls_1");

    const completed = await client.waitForJob(created.id, {
      pollIntervalMs: 5,
      timeoutMs: 2000,
      onProgress: (j) => {
        progressEvents.push({ status: j.status, progress: j.progress });
      },
    });

    assert.equal(completed.status, "success");
    assert.equal(completed.downloadUrl, null);
    assert.equal(
      completed.playbackUrl,
      "https://cdn.convertrilo.com/users/u1/v1/job_hls_1/outputs/0-hls/master.m3u8",
    );
    assert.deepEqual(progressEvents, [
      { status: "running", progress: 35 },
      { status: "success", progress: 100 },
    ]);
  });

  it("legacy onDemandEncodeAndWait resolves HLS playbackUrl without hanging when downloadUrl is null", async () => {
    const client = new ConvertriloClient({
      baseUrl: "https://api.example.test",
      apiKey: "cvr_test",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/ondemand/encode")) {
          return jsonResponse({ jobId: "legacy_hls_1" });
        }
        if (url.endsWith("/ondemand/status/legacy_hls_1")) {
          return jsonResponse({
            jobId: "legacy_hls_1",
            status: "success",
            downloadUrl: null,
            playbackUrl: "https://cdn.convertrilo.com/legacy_hls_1/master.m3u8",
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const url = await client.onDemandEncodeAndWait(
      "https://example.com/video.mp4",
      { codec: "h264", resolution: "1080p" },
      5,
      5,
    );
    assert.equal(url, "https://cdn.convertrilo.com/legacy_hls_1/master.m3u8");
  });

  it("uploadFile() runs POST /v1/jobs -> PUT presigned URL -> POST /v1/jobs/:id/upload-complete for Buffer and file path", async () => {
    const steps: string[] = [];
    let uploadedBytes: Uint8Array | null = null;

    const client = new ConvertriloClient({
      baseUrl: "https://api.example.test",
      apiKey: "cvr_test",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        steps.push(`${method} ${url}`);

        if (method === "POST" && url === "https://api.example.test/v1/jobs") {
          const body = JSON.parse(String(init?.body));
          assert.equal(body.source.type, "upload");
          assert.ok(body.source.sizeBytes > 0);
          return jsonResponse(
            {
              id: "job_up_1",
              status: "created",
              priority: "normal",
              externalId: null,
              metadata: null,
              sourceFilename: body.source.filename ?? "upload.mp4",
              upload: {
                method: "PUT",
                url: "https://r2.storage.test/presigned/job_up_1",
                key: "users/u1/v1/job_up_1/input",
                expiresIn: 3600,
                completeUrl: "https://api.example.test/v1/jobs/job_up_1/upload-complete",
              },
              outputs: [
                {
                  id: "out_1",
                  index: 0,
                  type: "encode",
                  status: "created",
                  perMinuteCredits: 0.8,
                },
              ],
              pricing: {
                currency: "USD",
                usdPerCredit: 0.01,
                perMinuteCredits: 0.8,
                estimatedCredits: 0.8,
                estimatedUsd: 0.008,
                reservedCredits: 0,
              },
              expiresAt: "2026-12-31T00:00:00.000Z",
              statusUrl: "https://api.example.test/v1/jobs/job_up_1",
            },
            201,
          );
        }

        if (method === "PUT" && url === "https://r2.storage.test/presigned/job_up_1") {
          uploadedBytes = new Uint8Array(init?.body as Uint8Array);
          return new Response(null, { status: 200 });
        }

        if (
          method === "POST" &&
          url === "https://api.example.test/v1/jobs/job_up_1/upload-complete"
        ) {
          return jsonResponse({
            id: "job_up_1",
            status: "queued",
            durationSec: 45,
            reservedCredits: 1,
            estimatedCredits: 0.6,
            estimatedUsd: 0.006,
          });
        }

        throw new Error(`Unexpected request: ${method} ${url}`);
      },
    });

    // Test with Buffer
    const payload = Buffer.from("fake-mp4-video-bytes");
    const result = await client.uploadFile(payload, {
      filename: "clip.mp4",
      contentType: "video/mp4",
      outputs: [{ type: "encode", codec: "h264", resolution: "1080p" }],
    });

    assert.equal(result.id, "job_up_1");
    assert.equal(result.status, "queued");
    assert.equal(result.durationSec, 45);
    assert.equal(result.pricing.reservedCredits, 1);
    assert.deepEqual(Buffer.from(uploadedBytes!), payload);
    assert.deepEqual(steps, [
      "POST https://api.example.test/v1/jobs",
      "PUT https://r2.storage.test/presigned/job_up_1",
      "POST https://api.example.test/v1/jobs/job_up_1/upload-complete",
    ]);

    // Test with a real file path on disk
    const tempDir = await mkdtemp(join(tmpdir(), "convertrilo-sdk-test-"));
    try {
      const filePath = join(tempDir, "sample.mp4");
      await writeFile(filePath, "disk-video-bytes");
      steps.length = 0;

      const diskResult = await client.uploadFile(filePath, {
        outputs: [{ type: "encode", codec: "h265", resolution: "720p" }],
      });
      assert.equal(diskResult.sourceFilename, "sample.mp4");
      assert.equal(Buffer.from(uploadedBytes!).toString("utf8"), "disk-video-bytes");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("verifyWebhookSignature", () => {
  const secret = "whsec_super_secret_123";
  const bodyStr = JSON.stringify({ event: "job.completed", data: { jobId: "j1" } });
  const bodyBuf = Buffer.from(bodyStr, "utf8");
  const validHex = createHmac("sha256", secret).update(bodyBuf).digest("hex");

  it("returns true for valid string and Buffer payloads", () => {
    assert.equal(verifyWebhookSignature(bodyStr, validHex, secret), true);
    assert.equal(verifyWebhookSignature(bodyBuf, validHex, secret), true);
    assert.equal(verifyWebhookSignature(bodyBuf, validHex.toUpperCase(), secret), true);
    assert.equal(verifyWebhookSignature(bodyStr, `sha256=${validHex}`, secret), true);
  });

  it("returns false for invalid, tampered, wrong-secret, or non-hex signatures", () => {
    assert.equal(verifyWebhookSignature(`${bodyStr} `, validHex, secret), false);
    assert.equal(verifyWebhookSignature(bodyStr, validHex, "wrong_secret"), false);
    assert.equal(verifyWebhookSignature(bodyStr, "not-valid-hex-at-all", secret), false);
    assert.equal(verifyWebhookSignature(bodyStr, "zzzz".repeat(16), secret), false);
    assert.equal(verifyWebhookSignature(bodyStr, validHex.slice(0, 62), secret), false);
    assert.equal(verifyWebhookSignature(bodyStr, "", secret), false);
    assert.equal(verifyWebhookSignature(bodyStr, validHex, ""), false);
  });
});

describe("Typed error hierarchy & automatic retries", () => {
  it("parses ConvertriloApiError { code, message, issues }", async () => {
    const client = new ConvertriloClient({
      baseUrl: "https://api.example.test",
      apiKey: "cvr_test",
      maxRetries: 0,
      fetchImpl: async () =>
        jsonResponse(
          {
            code: "invalid_body",
            message: "Invalid job payload",
            issues: [{ path: ["outputs"], message: "Required" }],
          },
          400,
        ),
    });

    await assert.rejects(
      () => client.createV1Job({ source: { type: "url", url: "https://a.test/v.mp4" }, outputs: [] }),
      (err: unknown) => {
        assert.ok(err instanceof ConvertriloApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "invalid_body");
        assert.equal(err.apiMessage, "Invalid job payload");
        assert.equal(err.issues?.length, 1);
        return true;
      },
    );
  });

  it("throws RateLimitError with retryAfterSec parsed from Retry-After header", async () => {
    const client = new ConvertriloClient({
      baseUrl: "https://api.example.test",
      apiKey: "cvr_test",
      maxRetries: 0,
      fetchImpl: async () =>
        jsonResponse(
          { code: "rate_limited", message: "Too many requests" },
          429,
          { "Retry-After": "12" },
        ),
    });

    await assert.rejects(
      () => client.listV1Jobs(),
      (err: unknown) => {
        assert.ok(err instanceof RateLimitError);
        assert.ok(err instanceof ConvertriloApiError);
        assert.equal(err.status, 429);
        assert.equal(err.retryAfterSec, 12);
        return true;
      },
    );
  });

  it("throws InsufficientCreditsError on HTTP 402 with credit details", async () => {
    const client = new ConvertriloClient({
      baseUrl: "https://api.example.test",
      apiKey: "cvr_test",
      maxRetries: 0,
      fetchImpl: async () =>
        jsonResponse(
          {
            code: "insufficient_tokens",
            message: "Insufficient credits to start this job",
            requiredCredits: 50,
            availableCredits: 12,
            requiredUsd: 0.5,
          },
          402,
        ),
    });

    await assert.rejects(
      () =>
        client.createV1Job({
          source: { type: "url", url: "https://a.test/v.mp4" },
          outputs: [{ type: "encode" }],
        }),
      (err: unknown) => {
        assert.ok(err instanceof InsufficientCreditsError);
        assert.ok(err instanceof ConvertriloApiError);
        assert.equal(err.status, 402);
        assert.equal(err.requiredCredits, 50);
        assert.equal(err.availableCredits, 12);
        assert.equal(err.requiredUsd, 0.5);
        return true;
      },
    );
  });

  it("automatically retries on 503 for GET and idempotent POST, but not non-idempotent POST", async () => {
    let getAttempts = 0;
    const client = new ConvertriloClient({
      baseUrl: "https://api.example.test",
      apiKey: "cvr_test",
      maxRetries: 3,
      retryDelayMs: 5,
      fetchImpl: async (input, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET") {
          getAttempts++;
          if (getAttempts < 3) {
            return jsonResponse({ message: "Service unavailable" }, 503);
          }
          return jsonResponse({ jobs: [], nextCursor: null });
        }

        const headers = new Headers(init?.headers);
        if (headers.get("Idempotency-Key") === "idem-1") {
          getAttempts++;
          if (getAttempts === 1) {
            return jsonResponse({ message: "Temporary 503" }, 503);
          }
          return jsonResponse({ id: "job_retried", status: "queued" }, 201);
        }

        // Non-idempotent POST
        getAttempts++;
        return jsonResponse({ message: "Temporary 503" }, 503);
      },
    });

    const list = await client.listV1Jobs();
    assert.deepEqual(list.jobs, []);
    assert.equal(getAttempts, 3);

    // Idempotent POST retries once and succeeds
    getAttempts = 0;
    const created = await client.createV1Job(
      { source: { type: "url", url: "https://a.test/v.mp4" }, outputs: [{ type: "encode" }] },
      { idempotencyKey: "idem-1" },
    );
    assert.equal(created.id, "job_retried");
    assert.equal(getAttempts, 2);

    // Non-idempotent POST does NOT retry
    getAttempts = 0;
    await assert.rejects(() =>
      client.createV1Job({
        source: { type: "url", url: "https://a.test/v.mp4" },
        outputs: [{ type: "encode" }],
      }),
    );
    assert.equal(getAttempts, 1);
  });
});

describe("CLI formatProgressValue", () => {
  it("formats 1 as '1%', NOT '100%'", () => {
    assert.equal(formatProgressValue(1), "1%");
    assert.equal(formatProgressValue(0), "0%");
    assert.equal(formatProgressValue(0.6), "1%");
    assert.equal(formatProgressValue(50), "50%");
    assert.equal(formatProgressValue(99.4), "99%");
    assert.equal(formatProgressValue(100), "100%");
    assert.equal(formatProgressValue(null, "success"), "100%");
    assert.equal(formatProgressValue(40, "failed"), "terminal");
    assert.equal(formatProgressValue(undefined, "queued"), "");
  });
});

describe("MCP server JSON-RPC protocol & safety", () => {
  it("handles ping, ignores unknown notifications, and returns isError on tool errors", async () => {
    const pingRes = await handleJsonRpcRequest({
      jsonrpc: "2.0",
      id: 42,
      method: "ping",
    });
    assert.deepEqual(pingRes, { jsonrpc: "2.0", id: 42, result: {} });

    // Unknown notification (no id) must return null (no response)
    const notifRes = await handleJsonRpcRequest({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 99 },
    });
    assert.equal(notifRes, null);

    // Tool call error returns result.isError = true instead of JSON-RPC -32000
    const prevKey = process.env.CONVERTRILO_API_KEY;
    process.env.CONVERTRILO_API_KEY = "cvr_test";
    try {
      const errRes = (await handleJsonRpcRequest({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "create_job",
          arguments: {
            source: {
              type: "s3",
              bucket: "b",
              key: "k.mp4",
              secretAccessKey: "NEVER_ALLOW_RAW_SECRETS",
            },
            outputs: [{ type: "encode" }],
          },
        },
      })) as any;

      assert.equal(errRes.error, undefined);
      assert.equal(errRes.result.isError, true);
      assert.match(errRes.result.content[0].text, /credentialId|destinationId/i);
    } finally {
      if (prevKey === undefined) delete process.env.CONVERTRILO_API_KEY;
      else process.env.CONVERTRILO_API_KEY = prevKey;
    }

    // Verify tool list exposes v1 tools and no secretAccessKey property
    const names = mcpTools.map((t) => t.name);
    assert.ok(names.includes("create_job"));
    assert.ok(names.includes("estimate_job"));
    assert.ok(names.includes("list_jobs"));
    assert.equal(JSON.stringify(mcpTools).includes("secretAccessKey"), false);
  });
});

describe("openapi.yaml sanity", () => {
  it("exists and contains v1 endpoints", async () => {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    // Works whether executed from src/ or .test-dist/src/
    const repoRoot = currentDir.includes(".test-dist")
      ? resolve(currentDir, "../..")
      : resolve(currentDir, "..");
    const spec = await readFile(join(repoRoot, "openapi.yaml"), "utf8");

    assert.match(spec, /openapi:\s*3\./);
    assert.match(spec, /^\s+\/v1\/jobs:/m);
    assert.match(spec, /^\s+\/v1\/jobs\/\{id\}\/upload-complete:/m);
    assert.match(spec, /^\s+\/v1\/estimate:/m);
    assert.match(spec, /^\s+\/v1\/billing\/pricing:/m);
    assert.match(spec, /^\s+\/v1\/billing\/balance:/m);
  });
});
