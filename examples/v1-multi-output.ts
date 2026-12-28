import { Convertrilo } from "@convertrilo/sdk";

const client = new Convertrilo({
  baseUrl: process.env.CONVERTRILO_BASE_URL,
  apiKey: process.env.CONVERTRILO_API_KEY,
});

async function main() {
  const sourceUrl =
    process.env.CONVERTRILO_SOURCE_URL || "https://example.com/input.mp4";

  const created = await client.createV1Job({
    source: { type: "url", url: sourceUrl },
    outputs: [
      {
        type: "encode",
        codec: "h264",
        container: "mp4",
        resolution: "1080p",
        quality: "optimal",
        transformations: [
          {
            type: "watermark",
            text: "convertrilo.com",
            gravity: "southeast",
            opacity: 0.75,
          },
        ],
      },
      {
        type: "hls",
        codec: "h264",
        packaging: "cmaf",
        renditions: [{ height: 1080 }, { height: 720 }, { height: 480 }],
      },
      {
        type: "storyboard",
        intervalSec: 10,
        width: 160,
        columns: 10,
        formats: ["jpg"],
      },
      {
        type: "screenshots",
        quantity: 5,
        width: 640,
        formats: ["webp"],
      },
    ],
    metadata: { workflow: "multi-output-demo" },
  });

  console.log(
    `Queued multi-output job ${created.id} (${created.outputs.length} outputs, est. $${created.pricing.estimatedUsd})`,
  );

  const finished = await client.waitForJob(created.id, {
    onProgress: (j) => {
      console.log(`status=${j.status} progress=${j.progress ?? 0}%`);
    },
  });

  for (const out of finished.outputs) {
    console.log(
      `[${out.index}] ${out.type} (${out.status}): ${out.playbackUrl ?? out.downloadUrl ?? out.outputKey ?? "done"}`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
