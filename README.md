# @convertrilo/sdk

Zero-dependency TypeScript SDK, CLI, and MCP server for the Convertrilo video encoding API.
Works on Node.js 18+, Bun, Deno, and Edge runtimes.

## 5-Line Quickstart (`/v1/jobs`)

```ts
import { Convertrilo } from "@convertrilo/sdk";

const client = new Convertrilo(); // reads CONVERTRILO_API_KEY, defaults to https://api.convertrilo.com
const created = await client.createV1Job({
  source: { type: "url", url: "https://example.com/input.mp4" },
  outputs: [{ type: "encode", codec: "h264", resolution: "1080p", quality: "optimal" }],
});
const job = await client.waitForJob(created.id);
console.log(job.downloadUrl);
```

## Install

```bash
pnpm add @convertrilo/sdk
# or
npm install @convertrilo/sdk
```

Zero runtime dependencies. Supports `Node >= 18.0.0`, ESM with `moduleResolution: "NodeNext"`, Bun, Deno, and Edge runtimes.

## Adaptive HLS / CMAF Streaming Ladder

```ts
const created = await client.createV1Job({
  source: { type: "url", url: "https://example.com/master.mov" },
  outputs: [
    {
      type: "hls",
      codec: "h264",
      packaging: "cmaf",
      quality: "optimal",
      renditions: [{ height: 1080 }, { height: 720 }, { height: 480 }],
      segmentDuration: 6,
    },
  ],
});

const job = await client.waitForJob(created.id, {
  onProgress: (j) => console.log(`${j.status} ${j.progress ?? 0}%`),
});
console.log(job.playbackUrl); // https://cdn.../master.m3u8
```

## Multi-Output + Storyboard + Watermark

Produce an MP4, HLS ladder, scrubbing storyboard, and screenshots in a single API call:

```ts
const created = await client.createV1Job({
  source: { type: "url", url: "https://example.com/input.mp4" },
  outputs: [
    {
      type: "encode",
      codec: "h264",
      resolution: "1080p",
      quality: "optimal",
      transformations: [
        { type: "watermark", text: "convertrilo.com", gravity: "southeast", opacity: 0.75 },
      ],
    },
    {
      type: "hls",
      codec: "h264",
      packaging: "cmaf",
      renditions: [{ height: 1080 }, { height: 720 }, { height: 480 }],
    },
    { type: "storyboard", intervalSec: 10, width: 160, columns: 10, formats: ["jpg"] },
    { type: "screenshots", quantity: 5, width: 640, formats: ["webp"] },
  ],
});

const done = await client.waitForJob(created.id);
for (const out of done.outputs) {
  console.log(out.type, out.playbackUrl ?? out.downloadUrl);
}
```

## Direct File Upload (`uploadFile()`)

Upload a local file path (Node.js), `Buffer`, `Uint8Array`, or `Blob` in one call — the SDK creates the `/v1/jobs` upload slot, PUTs the bytes directly to storage, and triggers encoding immediately:

```ts
const uploaded = await client.uploadFile("./clip.mp4", {
  outputs: [{ type: "encode", codec: "h265", resolution: "1080p", quality: "optimal" }],
});

const finished = await client.waitForJob(uploaded.id);
console.log(finished.downloadUrl);
```

## Transparent Cost Estimation & Billing

Per-second billing (`$0.00015/sec` / `$0.009/min` base at 1080p 30fps H.264/H.265) with 4 simple multipliers (resolution, codec, FPS, priority) and zero surcharge for `standard`/`optimal`/`premium` quality tiers:

```ts
const pricing = await client.getPricing();
console.log(`Base rate: $${pricing.baseRatePerSecondUsd}/sec ($${pricing.baseRatePerMinuteUsd}/min)`);

const estimate = await client.estimateV1Job({
  durationSec: 120,
  outputs: [{ type: "encode", codec: "h264", resolution: "1080p", quality: "optimal" }],
});
console.log(
  `Billed ${estimate.billedSeconds}s -> $${estimate.totalEstimatedUsd} (${estimate.totalEstimatedCredits} credits)`,
);

const balance = await client.getBillingBalance();
console.log(`Available: $${balance.availableUsd} (${balance.availableCredits} credits)`);
```

## Webhook Signature Verification

Verify managed webhook HMAC-SHA256 signatures with timing-safe comparison (accepts `Buffer`, `Uint8Array`, or `string`):

```ts
import { verifyWebhookSignature } from "@convertrilo/sdk";

const isValid = verifyWebhookSignature(
  rawBody,
  request.headers["x-webhook-signature"] as string,
  process.env.CONVERTRILO_WEBHOOK_SECRET!,
);
```

## Typed Errors, Retries & Timeouts

```ts
import {
  ConvertriloClient,
  ConvertriloApiError,
  RateLimitError,
  InsufficientCreditsError,
} from "@convertrilo/sdk";

const client = new ConvertriloClient({
  apiKey: process.env.CONVERTRILO_API_KEY,
  timeoutMs: 30_000, // default 30s
  maxRetries: 3,     // automatic exponential backoff on 429/502/503/504 for GET & idempotent requests
});

try {
  await client.createV1Job(payload, { idempotencyKey: "video-123" });
} catch (err) {
  if (err instanceof InsufficientCreditsError) {
    console.error("Top up credits:", err.requiredCredits, err.availableCredits);
  } else if (err instanceof RateLimitError) {
    console.error("Retry after seconds:", err.retryAfterSec);
  } else if (err instanceof ConvertriloApiError) {
    console.error(err.status, err.code, err.apiMessage, err.issues);
  }
}
```

## Zero-Dependency CLI & MCP Server

```bash
export CONVERTRILO_API_KEY="cvr_..."

# Encode an MP4 from a URL or local file
convertrilo encode https://example.com/input.mp4 --codec h264 --resolution 1080p --wait

# Create an adaptive HLS CMAF streaming ladder
convertrilo hls https://example.com/input.mp4 --renditions 1080,720,480 --wait --playback-url-only

# Preview cost before encoding
convertrilo estimate --duration 120 --codec av1 --resolution 1080p

# Manage jobs & balance
convertrilo list --limit 10
convertrilo status <job-id>
convertrilo cancel <job-id>
convertrilo balance

# Start the stdio MCP server for AI agents
convertrilo-mcp
```

See [`docs/CLI-QUICKSTART.md`](docs/CLI-QUICKSTART.md), [`docs/MCP-QUICKSTART.md`](docs/MCP-QUICKSTART.md), [`docs/WEBHOOKS.md`](docs/WEBHOOKS.md), and [`examples/`](examples/) for full walkthroughs.

## Examples

- [`examples/v1-hls-streaming.ts`](examples/v1-hls-streaming.ts) — Adaptive HLS CMAF ladder via `/v1/jobs` + `waitForJob()`
- [`examples/v1-multi-output.ts`](examples/v1-multi-output.ts) — Multi-output MP4 + watermark + storyboard + screenshots
- [`examples/webhook-receiver-hmac.ts`](examples/webhook-receiver-hmac.ts) — HMAC webhook verification with `verifyWebhookSignature()`
- [`examples/node-url-to-cdn.ts`](examples/node-url-to-cdn.ts) — URL ingest to CDN output
- [`examples/node-url-to-s3.ts`](examples/node-url-to-s3.ts) — URL ingest to S3 / S3-compatible output
- [`examples/google-drive-byo-token.ts`](examples/google-drive-byo-token.ts) — Google Drive output using a customer service account
- [`examples/folder-ingest-s3.ts`](examples/folder-ingest-s3.ts) — Batch folder ingest from an S3 prefix
- [`examples/idempotency.ts`](examples/idempotency.ts) — Safely retrying job creation with `Idempotency-Key`

## Development

```bash
pnpm run generate
pnpm run build
pnpm test
```
