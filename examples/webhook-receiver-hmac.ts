import http from "node:http";
import { verifyWebhookSignature } from "@convertrilo/sdk";

const secret = process.env.CONVERTRILO_WEBHOOK_SECRET;
if (!secret) throw new Error("Set CONVERTRILO_WEBHOOK_SECRET");

const server = http.createServer((request, response) => {
  if (request.method !== "POST" || request.url !== "/webhooks/convertrilo") {
    response.writeHead(404);
    response.end("Not found");
    return;
  }

  const chunks: Buffer[] = [];

  request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  request.on("end", () => {
    const rawBody = Buffer.concat(chunks);
    const signature = String(request.headers["x-webhook-signature"] || "");

    if (!verifyWebhookSignature(rawBody, signature, secret)) {
      response.writeHead(401);
      response.end("Invalid signature");
      return;
    }

    const payload = JSON.parse(rawBody.toString("utf8"));
    console.log("Verified Convertrilo webhook", {
      event: payload.event,
      jobId: payload.data?.jobId,
      status: payload.data?.status,
      externalId: payload.data?.externalId,
    });

    response.writeHead(204);
    response.end();
  });
});

const port = Number(process.env.PORT || 3000);
server.listen(port, () => {
  console.log(
    `Webhook receiver listening on http://localhost:${port}/webhooks/convertrilo`,
  );
});
