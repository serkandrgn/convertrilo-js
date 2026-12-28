# Webhooks

Convertrilo supports managed webhook subscriptions for job lifecycle events.

Create managed webhooks in the dashboard Developer page or with `POST /webhooks`.
Managed webhook deliveries are signed with HMAC-SHA256.

## Events

- `job.created`
- `job.queued`
- `job.running`
- `job.completed`
- `job.failed`
- `job.canceled`
- `webhook.test` for manual test deliveries

## Headers

Managed webhook deliveries include:

```txt
Content-Type: application/json
X-Webhook-Signature: <hex hmac sha256>
X-Webhook-Event: job.completed
X-Webhook-Id: <webhook id>
```

The signature is:

```txt
hex(hmac_sha256(raw_request_body, webhook_secret))
```

Use the raw request body exactly as received. Do not parse and stringify JSON before verifying.

## Payload

```json
{
  "event": "job.completed",
  "timestamp": "2026-06-05T00:00:00.000Z",
  "data": {
    "jobId": "550e8400-e29b-41d4-a716-446655440000",
    "userId": "9c38f5dd-d9d6-4d08-a514-41e166dfbb8b",
    "status": "success",
    "encoder": "h264_nvenc",
    "durationSec": 42,
    "finalNeu": 2.5
  }
}
```

Failure events include `error` and `failureCode` when available.

## Verify With `@convertrilo/sdk` (Recommended)

`@convertrilo/sdk` exports a timing-safe `verifyWebhookSignature(payload, signature, secret)` helper that accepts both `Buffer` and `string` raw bodies:

```ts
import express from "express";
import { verifyWebhookSignature } from "@convertrilo/sdk";

const app = express();
const webhookSecret = process.env.CONVERTRILO_WEBHOOK_SECRET!;

app.post(
  "/webhooks/convertrilo",
  express.raw({ type: "application/json" }),
  (req, res) => {
    const signature = req.header("X-Webhook-Signature") || "";

    if (!verifyWebhookSignature(req.body, signature, webhookSecret)) {
      return res.status(401).send("Invalid signature");
    }

    const payload = JSON.parse(req.body.toString("utf8"));
    console.log(payload.event, payload.data.jobId);

    return res.sendStatus(204);
  },
);
```

## Verify In Next.js Route Handler

```ts
import { NextRequest, NextResponse } from "next/server";
import { verifyWebhookSignature } from "@convertrilo/sdk";

export async function POST(req: NextRequest) {
  const rawBody = await req.text();
  const signature = req.headers.get("x-webhook-signature") || "";
  const secret = process.env.CONVERTRILO_WEBHOOK_SECRET!;

  if (!verifyWebhookSignature(rawBody, signature, secret)) {
    return new NextResponse("Invalid signature", { status: 401 });
  }

  const payload = JSON.parse(rawBody);
  console.log(payload.event, payload.data.jobId);

  return new NextResponse(null, { status: 204 });
}
```

## Delivery & Retry Behavior

- Timeout: 15 seconds per attempt
- Success: any `2xx` response
- Failure: non-`2xx`, network error, or timeout
- Failed deliveries are automatically retried with exponential backoff (about 1 minute, 5 minutes, and 30 minutes after the failed attempt)
- A webhook is automatically disabled after 10 consecutive failures; re-enable it with `PATCH /webhooks/{id}` and `{ "isActive": true }`

## Delivery History

Recent managed and test delivery attempts are available via:

```ts
await client.testWebhook(webhookId);
const history = await client.getWebhookDeliveries(webhookId);
```

Or directly via `GET /webhooks/{id}/deliveries`, which returns the 50 most recent attempts for that webhook:

```json
{
  "deliveries": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "webhookId": "4a5c26a0-7b04-4d37-8bb1-446655440000",
      "event": "job.completed",
      "jobId": "9db109f6-6a88-49d7-89e2-446655440000",
      "status": "success",
      "statusCode": 204,
      "durationMs": 182,
      "responseBody": null,
      "error": null,
      "attempt": 1,
      "nextRetryAt": null,
      "retriedAt": null,
      "createdAt": "2026-06-09T07:30:00.000Z"
    }
  ]
}
```

`responseBody` and `error` are capped at 2048 characters.

## Per-Job Webhook URL

`POST /v1/jobs` accepts an optional `webhookUrl` field for one-off terminal callbacks (`job.completed`, `job.failed`, `job.canceled`). For production workflows requiring HMAC signature verification and automatic retries, prefer managed webhooks.
