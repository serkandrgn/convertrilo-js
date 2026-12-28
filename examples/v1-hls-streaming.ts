import { Convertrilo } from "@convertrilo/sdk";

const client = new Convertrilo({
  baseUrl: process.env.CONVERTRILO_BASE_URL,
  apiKey: process.env.CONVERTRILO_API_KEY,
});

async function main() {
  const sourceUrl =
    process.env.CONVERTRILO_SOURCE_URL || "https://example.com/input.mp4";

  const created = await client.createV1Job(
    {
      source: { type: "url", url: sourceUrl },
      outputs: [
        {
          type: "hls",
          codec: "h264",
          packaging: "cmaf",
          quality: "optimal",
          renditions: [{ height: 1080 }, { height: 720 }, { height: 480 }],
          segmentDuration: 6,
          gopSeconds: 2,
        },
      ],
      externalId: `hls-${Date.now()}`,
    },
    { idempotencyKey: `hls-demo-${Date.now()}` },
  );

  console.log(
    `Queued HLS job ${created.id} (est. $${created.pricing.estimatedUsd})`,
  );

  const job = await client.waitForJob(created.id, {
    pollIntervalMs: 3000,
    onProgress: (j) => {
      console.log(`status=${j.status} progress=${j.progress ?? 0}%`);
    },
  });

  console.log(`playbackUrl=${job.playbackUrl}`);
  for (const out of job.outputs) {
    console.log(
      `output[${out.index}] type=${out.type} playbackUrl=${out.playbackUrl} vmaf=${out.vmafScore ?? "n/a"}`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
