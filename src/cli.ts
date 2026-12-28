#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, realpathSync, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  ConvertriloApiError,
  ConvertriloClient,
  DEFAULT_BASE_URL,
  type V1AudioPolicy,
  type V1Codec,
  type V1Container,
  type V1Destination,
  type V1FrameRatePolicy,
  type V1HdrPolicy,
  type V1HlsCodec,
  type V1HlsRendition,
  type V1JobDetail,
  type V1Output,
  type V1Priority,
  type V1Quality,
  type V1Resolution,
  type V1ScalePolicy,
} from "./index.js";
import {
  createAutomationClientFromResolvedConfig,
  parseJsonRecord,
  waitForJob,
} from "./automation.js";
import {
  clearCliConfig,
  configPath,
  readCliConfig,
  updateCliConfig,
} from "./config.js";

const CLI_VERSION = "1.0.0";
const APP_URL = "https://convertrilo.com";
const DEVELOPER_SETTINGS_URL = `${APP_URL}/dashboard/user/developer`;

const COMPLETIONS = {
  bash: `# Add this to ~/.bashrc:
_convertrilo_completion() {
  local cur commands
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  commands="encode hls estimate status wait list cancel balance login init logout config doctor download dashboard keys completion help"
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "\${commands}" -- "\${cur}") )
  fi
}
complete -F _convertrilo_completion convertrilo`,
  zsh: `# Add this to ~/.zshrc:
_convertrilo() {
  local -a commands
  commands=(
    'encode:create a /v1/jobs video encode job from URL or local file'
    'hls:create an adaptive HLS/CMAF streaming ladder job'
    'estimate:estimate USD and credit cost for an encoding job'
    'status:get job details and playback/download URLs'
    'wait:wait for a job to finish'
    'list:list recent jobs'
    'cancel:cancel a queued or running job'
    'balance:show credit and USD balance'
    'login:save your Convertrilo API key locally'
    'logout:clear saved credentials'
    'config:manage saved CLI config'
    'doctor:verify CLI configuration and API connectivity'
    'download:download a completed job output'
    'completion:print shell completion snippet'
  )
  _describe 'command' commands
}
compdef _convertrilo convertrilo`,
  fish: `complete -c convertrilo -f -n "__fish_use_subcommand" -a "encode hls estimate status wait list cancel balance login init logout config doctor download dashboard keys completion help"`,
} as const;

type OutputOptions = {
  json?: boolean;
  field?: string;
  jobIdOnly?: boolean;
  downloadUrlOnly?: boolean;
  playbackUrlOnly?: boolean;
};

/**
 * Formats job progress (0–100 percentage) cleanly.
 * Note: backend reports progress on a 0–100 scale, so `1` formats as `"1%"`, NOT `"100%"`.
 */
export function formatProgressValue(progress: unknown, status?: unknown): string {
  if (status === "success") return "100%";
  if (status === "failed" || status === "canceled") return "terminal";
  if (typeof progress !== "number" || Number.isNaN(progress)) return "";
  const clamped = Math.max(0, Math.min(100, Math.round(progress)));
  return `${clamped}%`;
}

function wantsMachineOutput(options: OutputOptions = {}): boolean {
  return Boolean(
    options.json ||
      options.field ||
      options.jobIdOnly ||
      options.downloadUrlOnly ||
      options.playbackUrlOnly,
  );
}

function formatJobLine(job: V1JobDetail): string {
  const parts = [
    `status=${String(job.status ?? "unknown")}`,
    `progress=${formatProgressValue(job.progress, job.status) || "pending"}`,
  ];
  if (job.encoderUsed) parts.push(`encoder=${job.encoderUsed}`);
  if (job.failureMessage) parts.push(`error=${job.failureMessage}`);
  return parts.join(" ");
}

function createProgressReporter(options: OutputOptions = {}) {
  if (wantsMachineOutput(options) || !process.stderr.isTTY) return undefined;

  let lastLength = 0;
  return (job: V1JobDetail) => {
    const line = `Waiting: ${formatJobLine(job)}`;
    const padding = lastLength > line.length ? " ".repeat(lastLength - line.length) : "";
    process.stderr.write(`\r${line}${padding}`);
    lastLength = line.length;
  };
}

function finishProgress(reporter: ((job: V1JobDetail) => void) | undefined) {
  if (reporter) process.stderr.write("\n");
}

function extractPlaybackUrl(value: Record<string, unknown>): string | null {
  if (typeof value.playbackUrl === "string" && value.playbackUrl) {
    return value.playbackUrl;
  }
  if (Array.isArray(value.outputs)) {
    for (const out of value.outputs) {
      if (
        out &&
        typeof out === "object" &&
        typeof (out as Record<string, unknown>).playbackUrl === "string"
      ) {
        return (out as Record<string, unknown>).playbackUrl as string;
      }
    }
  }
  return null;
}

function extractDownloadUrl(value: Record<string, unknown>): string | null {
  if (typeof value.downloadUrl === "string" && value.downloadUrl) {
    return value.downloadUrl;
  }
  if (Array.isArray(value.outputs)) {
    for (const out of value.outputs) {
      if (
        out &&
        typeof out === "object" &&
        typeof (out as Record<string, unknown>).downloadUrl === "string"
      ) {
        return (out as Record<string, unknown>).downloadUrl as string;
      }
    }
  }
  return null;
}

function printOutput(value: unknown, options: OutputOptions = {}) {
  if (options.jobIdOnly) {
    const rec = (value ?? {}) as Record<string, unknown>;
    process.stdout.write(`${String(rec.id ?? rec.jobId ?? "")}\n`);
    return;
  }
  if (options.downloadUrlOnly) {
    const rec = (value ?? {}) as Record<string, unknown>;
    process.stdout.write(`${extractDownloadUrl(rec) ?? ""}\n`);
    return;
  }
  if (options.playbackUrlOnly) {
    const rec = (value ?? {}) as Record<string, unknown>;
    process.stdout.write(`${extractPlaybackUrl(rec) ?? ""}\n`);
    return;
  }
  if (options.field) {
    const rec = (value ?? {}) as Record<string, unknown>;
    const fieldVal = rec[options.field];
    process.stdout.write(
      `${fieldVal === undefined || fieldVal === null ? "" : typeof fieldVal === "object" ? JSON.stringify(fieldVal) : String(fieldVal)}\n`,
    );
    return;
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }

  if (!value || typeof value !== "object") {
    process.stdout.write(`${String(value)}\n`);
    return;
  }

  const record = value as Record<string, unknown>;

  if (Array.isArray(record.jobs)) {
    const items = record.jobs as Array<Record<string, unknown>>;
    if (items.length === 0) {
      process.stdout.write("No jobs found.\n");
      return;
    }
    for (const item of items) {
      const cost =
        item.finalUsd != null
          ? `$${Number(item.finalUsd).toFixed(4)}`
          : item.estimatedCredits != null
            ? `~${item.estimatedCredits} cr`
            : "";
      process.stdout.write(
        `${String(item.id)}  ${String(item.status).padEnd(9)} ${String(item.codec ?? "-").padEnd(5)} ${String(item.resolution ?? "-").padEnd(6)} ${cost}  ${String(item.sourceFilename ?? "")}\n`,
      );
    }
    if (record.nextCursor) {
      process.stdout.write(`nextCursor: ${String(record.nextCursor)}\n`);
    }
    return;
  }

  if ("id" in record || "jobId" in record || "playbackUrl" in record || "downloadUrl" in record) {
    const playbackUrl = extractPlaybackUrl(record);
    const downloadUrl = extractDownloadUrl(record);
    const pricing = record.pricing as Record<string, unknown> | undefined;
    const rows: Array<[string, unknown]> = [
      ["id", record.id ?? record.jobId],
      ["status", record.status],
      ["progress", formatProgressValue(record.progress, record.status) || undefined],
      ["encoder", record.encoderUsed ?? record.encoder],
      ["playbackUrl", playbackUrl],
      ["downloadUrl", downloadUrl],
      [
        "cost",
        pricing?.finalUsd != null
          ? `$${Number(pricing.finalUsd).toFixed(4)} (${pricing.finalCredits} credits)`
          : pricing?.estimatedUsd != null
            ? `~$${Number(pricing.estimatedUsd).toFixed(4)} (${pricing.estimatedCredits} credits)`
            : undefined,
      ],
      ["finishedAt", record.finishedAt],
      ["failureMessage", record.failureMessage],
    ];
    for (const [key, item] of rows) {
      if (item === null || item === undefined || item === "") continue;
      process.stdout.write(
        `${key}: ${typeof item === "object" ? JSON.stringify(item) : String(item)}\n`,
      );
    }
    if (Array.isArray(record.outputs) && record.outputs.length > 0) {
      process.stdout.write("outputs:\n");
      for (const out of record.outputs as Array<Record<string, unknown>>) {
        const url = out.playbackUrl ?? out.downloadUrl ?? "";
        process.stdout.write(
          `  [${String(out.index ?? 0)}] ${String(out.type)} (${String(out.status)})${url ? ` -> ${String(url)}` : ""}\n`,
        );
      }
    }
    return;
  }

  for (const [key, item] of Object.entries(record)) {
    if (item === null || item === undefined) continue;
    process.stdout.write(
      `${key}: ${typeof item === "object" ? JSON.stringify(item) : String(item)}\n`,
    );
  }
}

async function resolvedConfig() {
  const saved = await readCliConfig();
  return {
    apiKey: process.env.CONVERTRILO_API_KEY ?? saved.apiKey,
    baseUrl:
      process.env.CONVERTRILO_BASE_URL ??
      saved.baseUrl ??
      DEFAULT_BASE_URL,
  };
}

async function getClient(requireAuth = true): Promise<ConvertriloClient> {
  const cfg = await resolvedConfig();
  if (!requireAuth && !cfg.apiKey) {
    return new ConvertriloClient({ baseUrl: cfg.baseUrl });
  }
  return createAutomationClientFromResolvedConfig(cfg);
}

function openUrl(url: string) {
  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

async function promptLine(question: string, defaultValue?: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      "Interactive prompt requires a TTY. Pass flags (e.g. --api-key) or set CONVERTRILO_API_KEY.",
    );
  }
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const suffix = defaultValue ? ` [${defaultValue}]` : "";
    const answer = (await rl.question(`${question}${suffix}: `)).trim();
    return answer || defaultValue || "";
  } finally {
    rl.close();
  }
}

function parseQuality(raw?: string): V1Quality | undefined {
  if (!raw) return undefined;
  if (raw === "standard" || raw === "good") return "standard";
  if (raw === "optimal" || raw === "better") return "optimal";
  if (raw === "premium" || raw === "best") return "premium";
  throw new Error(`Invalid --quality "${raw}". Use standard, optimal, or premium.`);
}

function parseNumberOpt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${name} must be a valid number`);
  }
  return n;
}

function parseHlsRenditions(raw: string): V1HlsRendition[] {
  const heights = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 240 && n <= 2160);
  if (heights.length === 0) {
    throw new Error(
      "--renditions must be comma-separated heights between 240 and 2160 (e.g. 1080,720,480)",
    );
  }
  return heights.map((height) => ({ height }));
}

function isLocalFile(source: string): boolean {
  if (/^https?:\/\//i.test(source)) return false;
  try {
    return existsSync(source) && statSync(source).isFile();
  } catch {
    return false;
  }
}

function buildDestination(values: Record<string, string | boolean | undefined>): V1Destination | undefined {
  const destinationId = values["destination-id"] as string | undefined;
  const credentialId = values["s3-credential-id"] as string | undefined;
  const bucket = values["s3-bucket"] as string | undefined;
  const key = values["s3-key"] as string | undefined;
  const keyPrefix = values["s3-key-prefix"] as string | undefined;
  const retentionDays = parseNumberOpt(values["retention-days"] as string | undefined, "--retention-days");

  if (destinationId) {
    return {
      type: "s3",
      destinationId,
      key,
      keyPrefix,
    };
  }
  if (credentialId || bucket) {
    return {
      type: "s3",
      credentialId,
      bucket,
      key,
      keyPrefix,
    };
  }
  if (retentionDays !== undefined) {
    return { type: "cdn", retentionDays };
  }
  return undefined;
}

function printMainHelp() {
  process.stdout.write(`convertrilo v${CLI_VERSION} — Convertrilo video encoding CLI

Usage:
  convertrilo <command> [arguments] [options]

Commands:
  encode <url|file>   Encode a video URL or local file via /v1/jobs
  hls <url|file>      Create an adaptive HLS/CMAF streaming ladder via /v1/jobs
  estimate            Estimate USD and credit cost via /v1/estimate
  status <job-id>     Show job status, playbackUrl, downloadUrl, and cost
  wait <job-id>       Wait for a job to finish
  list                List recent jobs (--status, --codec, --limit, --search)
  cancel <job-id>     Cancel a queued or running job
  balance             Show credit and USD balance
  login               Save your Convertrilo API key locally (alias: init)
  logout              Clear saved CLI credentials
  config [get|set]    Inspect or update saved CLI config
  doctor              Verify CLI configuration and API connectivity
  download <job-id>   Download a completed job output file
  completion [shell]  Print shell completion script (bash, zsh, fish)

Global output flags:
  --json              Print raw JSON output
  --field <name>      Print a single top-level field
  --job-id-only       Print only the job ID
  --download-url-only Print only the download URL
  --playback-url-only Print only the HLS playback URL
  -v, --version       Print CLI version
  -h, --help          Show help

Environment variables:
  CONVERTRILO_API_KEY   API key (overrides ~/.convertrilo/config.json)
  CONVERTRILO_BASE_URL  API base URL (default: ${DEFAULT_BASE_URL})
`);
}

async function submitV1SourceAndMaybeWait(
  source: string,
  outputs: V1Output[],
  opts: {
    priority?: V1Priority;
    webhookUrl?: string;
    externalId?: string;
    metadata?: Record<string, unknown>;
    idempotencyKey?: string;
    wait?: boolean;
    pollIntervalMs?: number;
    timeoutMs?: number;
    outputOpts: OutputOptions;
  },
) {
  const client = await getClient();
  const created = isLocalFile(source)
    ? await client.uploadFile(source, {
        outputs,
        priority: opts.priority,
        webhookUrl: opts.webhookUrl,
        externalId: opts.externalId,
        metadata: opts.metadata,
        idempotencyKey: opts.idempotencyKey,
      })
    : await client.createV1Job(
        {
          source: { type: "url", url: source },
          outputs,
          priority: opts.priority,
          webhookUrl: opts.webhookUrl,
          externalId: opts.externalId,
          metadata: opts.metadata,
        },
        { idempotencyKey: opts.idempotencyKey },
      );

  if (!opts.wait) {
    printOutput(created, opts.outputOpts);
    return;
  }

  if (!wantsMachineOutput(opts.outputOpts)) {
    process.stderr.write(`Created job ${created.id}\n`);
  }

  const reporter = createProgressReporter(opts.outputOpts);
  try {
    const finalJob = await waitForJob(client, created.id, {
      pollIntervalMs: opts.pollIntervalMs,
      timeoutMs: opts.timeoutMs,
      throwOnFailure: false,
      onProgress: reporter,
    });
    finishProgress(reporter);
    printOutput(finalJob, opts.outputOpts);
    if (finalJob.status === "failed") {
      process.exitCode = 1;
    }
  } catch (err) {
    finishProgress(reporter);
    throw err;
  }
}

async function handleEncode(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      codec: { type: "string" },
      resolution: { type: "string" },
      container: { type: "string" },
      quality: { type: "string" },
      fps: { type: "string" },
      "audio-policy": { type: "string" },
      "frame-rate-policy": { type: "string" },
      "scale-policy": { type: "string" },
      hdr: { type: "string" },
      priority: { type: "string" },
      "preset-id": { type: "string" },
      "destination-id": { type: "string" },
      "s3-credential-id": { type: "string" },
      "s3-bucket": { type: "string" },
      "s3-key": { type: "string" },
      "s3-key-prefix": { type: "string" },
      "retention-days": { type: "string" },
      webhook: { type: "string" },
      "external-id": { type: "string" },
      metadata: { type: "string" },
      "idempotency-key": { type: "string" },
      wait: { type: "boolean", default: false },
      "poll-interval-ms": { type: "string" },
      "timeout-ms": { type: "string" },
      json: { type: "boolean", default: false },
      field: { type: "string" },
      "job-id-only": { type: "boolean", default: false },
      "download-url-only": { type: "boolean", default: false },
      "playback-url-only": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || positionals.length === 0) {
    process.stdout.write(`Usage: convertrilo encode <url|file> [options]

Options:
  --codec <h264|h265|av1>
  --resolution <360p|480p|540p|720p|1080p|1440p|2160p|4320p>
  --container <mp4|mkv|webm|mov>
  --quality <standard|optimal|premium>
  --fps <number>
  --audio-policy <auto|copy|transcode-aac|strip>
  --frame-rate-policy <preserve|cap|force>
  --scale-policy <no-upscale|allow-upscale|downscale-only>
  --hdr <sdr|preserve>
  --priority <normal|high>
  --preset-id <uuid>
  --destination-id <uuid>
  --s3-credential-id <uuid>
  --s3-bucket <bucket> --s3-key <key> --s3-key-prefix <prefix>
  --retention-days <1-30>
  --webhook <url>
  --external-id <id>
  --metadata <json>
  --idempotency-key <key>
  --wait [--poll-interval-ms <ms>] [--timeout-ms <ms>]
  --json | --field <name> | --job-id-only | --download-url-only
`);
    if (positionals.length === 0 && !values.help) process.exitCode = 1;
    return;
  }

  const outputSpec: V1Output = {
    type: "encode",
    presetId: values["preset-id"],
    codec: values.codec as V1Codec | undefined,
    resolution: values.resolution as V1Resolution | undefined,
    container: values.container as V1Container | undefined,
    quality: parseQuality(values.quality),
    fps: parseNumberOpt(values.fps, "--fps"),
    audioPolicy: values["audio-policy"] as V1AudioPolicy | undefined,
    frameRatePolicy: values["frame-rate-policy"] as V1FrameRatePolicy | undefined,
    scalePolicy: values["scale-policy"] as V1ScalePolicy | undefined,
    hdr: values.hdr as V1HdrPolicy | undefined,
    destination: buildDestination(values),
  };

  await submitV1SourceAndMaybeWait(positionals[0], [outputSpec], {
    priority: values.priority as V1Priority | undefined,
    webhookUrl: values.webhook,
    externalId: values["external-id"],
    metadata: values.metadata
      ? parseJsonRecord(values.metadata, "--metadata")
      : undefined,
    idempotencyKey: values["idempotency-key"],
    wait: values.wait,
    pollIntervalMs: parseNumberOpt(values["poll-interval-ms"], "--poll-interval-ms"),
    timeoutMs: parseNumberOpt(values["timeout-ms"], "--timeout-ms"),
    outputOpts: {
      json: values.json,
      field: values.field,
      jobIdOnly: values["job-id-only"],
      downloadUrlOnly: values["download-url-only"],
      playbackUrlOnly: values["playback-url-only"],
    },
  });
}

async function handleHls(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      codec: { type: "string" },
      packaging: { type: "string" },
      quality: { type: "string" },
      fps: { type: "string" },
      hdr: { type: "string" },
      renditions: { type: "string" },
      "segment-duration": { type: "string" },
      "gop-seconds": { type: "string" },
      "private-playback": { type: "boolean", default: false },
      "subtitle-url": { type: "string" },
      "subtitle-language": { type: "string" },
      "subtitle-name": { type: "string" },
      priority: { type: "string" },
      "destination-id": { type: "string" },
      "s3-credential-id": { type: "string" },
      "s3-bucket": { type: "string" },
      "s3-key-prefix": { type: "string" },
      "retention-days": { type: "string" },
      webhook: { type: "string" },
      "external-id": { type: "string" },
      metadata: { type: "string" },
      "idempotency-key": { type: "string" },
      wait: { type: "boolean", default: false },
      "poll-interval-ms": { type: "string" },
      "timeout-ms": { type: "string" },
      json: { type: "boolean", default: false },
      field: { type: "string" },
      "job-id-only": { type: "boolean", default: false },
      "playback-url-only": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || positionals.length === 0) {
    process.stdout.write(`Usage: convertrilo hls <url|file> [options]

Options:
  --renditions <heights>        Comma-separated heights (default: 1080,720,480)
  --codec <h264|h265>           Video codec (default: h264)
  --packaging <cmaf|ts>         HLS segment packaging (default: cmaf)
  --quality <standard|optimal|premium>
  --fps <number>
  --segment-duration <2-10>
  --gop-seconds <1-6>
  --private-playback            Generate signed private playback URL
  --subtitle-url <url>          Sidecar WebVTT subtitle URL
  --subtitle-language <code>    Subtitle language (e.g. en)
  --subtitle-name <name>        Subtitle display label (e.g. English)
  --priority <normal|high>
  --destination-id <uuid>
  --s3-credential-id <uuid>
  --wait [--poll-interval-ms <ms>] [--timeout-ms <ms>]
  --json | --field <name> | --job-id-only | --playback-url-only
`);
    if (positionals.length === 0 && !values.help) process.exitCode = 1;
    return;
  }

  const hlsOutput: V1Output = {
    type: "hls",
    codec: values.codec as V1HlsCodec | undefined,
    packaging: values.packaging as "cmaf" | "ts" | undefined,
    quality: parseQuality(values.quality),
    fps: parseNumberOpt(values.fps, "--fps"),
    hdr: values.hdr as V1HdrPolicy | undefined,
    renditions: values.renditions
      ? parseHlsRenditions(values.renditions)
      : undefined,
    segmentDuration: parseNumberOpt(values["segment-duration"], "--segment-duration"),
    gopSeconds: parseNumberOpt(values["gop-seconds"], "--gop-seconds"),
    privatePlayback: values["private-playback"] || undefined,
    subtitleWebvttUrl: values["subtitle-url"],
    subtitleLanguage: values["subtitle-language"],
    subtitleName: values["subtitle-name"],
    destination: buildDestination(values),
  };

  await submitV1SourceAndMaybeWait(positionals[0], [hlsOutput], {
    priority: values.priority as V1Priority | undefined,
    webhookUrl: values.webhook,
    externalId: values["external-id"],
    metadata: values.metadata
      ? parseJsonRecord(values.metadata, "--metadata")
      : undefined,
    idempotencyKey: values["idempotency-key"],
    wait: values.wait,
    pollIntervalMs: parseNumberOpt(values["poll-interval-ms"], "--poll-interval-ms"),
    timeoutMs: parseNumberOpt(values["timeout-ms"], "--timeout-ms"),
    outputOpts: {
      json: values.json,
      field: values.field,
      jobIdOnly: values["job-id-only"],
      playbackUrlOnly: values["playback-url-only"],
    },
  });
}

async function handleEstimate(args: string[]) {
  const { values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      duration: { type: "string" },
      type: { type: "string", default: "encode" },
      codec: { type: "string" },
      resolution: { type: "string" },
      quality: { type: "string" },
      fps: { type: "string" },
      renditions: { type: "string" },
      priority: { type: "string" },
      json: { type: "boolean", default: false },
      field: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || !values.duration) {
    process.stdout.write(`Usage: convertrilo estimate --duration <seconds> [options]

Options:
  --duration <seconds>          Video duration in seconds (required)
  --type <encode|hls|screenshots|storyboard|preview_clip>
  --codec <h264|h265|av1>
  --resolution <360p..4320p>
  --quality <standard|optimal|premium>
  --fps <number>
  --renditions <1080,720,480>   For --type hls
  --priority <normal|high>
  --json | --field <name>
`);
    if (!values.duration && !values.help) process.exitCode = 1;
    return;
  }

  const durationSec = parseNumberOpt(values.duration, "--duration")!;
  const kind = values.type as V1Output["type"];
  let outputSpec: V1Output;
  if (kind === "hls") {
    outputSpec = {
      type: "hls",
      codec: values.codec as V1HlsCodec | undefined,
      quality: parseQuality(values.quality),
      fps: parseNumberOpt(values.fps, "--fps"),
      renditions: values.renditions
        ? parseHlsRenditions(values.renditions)
        : undefined,
    };
  } else if (kind === "screenshots") {
    outputSpec = { type: "screenshots" };
  } else if (kind === "storyboard") {
    outputSpec = { type: "storyboard" };
  } else if (kind === "preview_clip") {
    outputSpec = {
      type: "preview_clip",
      codec: values.codec as V1Codec | undefined,
    };
  } else {
    outputSpec = {
      type: "encode",
      codec: values.codec as V1Codec | undefined,
      resolution: values.resolution as V1Resolution | undefined,
      quality: parseQuality(values.quality),
      fps: parseNumberOpt(values.fps, "--fps"),
    };
  }

  const client = await getClient(false);
  const estimate = await client.estimateV1Job({
    durationSec,
    priority: values.priority as V1Priority | undefined,
    outputs: [outputSpec],
  });
  printOutput(estimate, { json: values.json, field: values.field });
}

async function handleStatus(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      field: { type: "string" },
      "job-id-only": { type: "boolean", default: false },
      "download-url-only": { type: "boolean", default: false },
      "playback-url-only": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || positionals.length === 0) {
    process.stdout.write("Usage: convertrilo status <job-id> [--json] [--field <name>] [--download-url-only] [--playback-url-only]\n");
    if (positionals.length === 0 && !values.help) process.exitCode = 1;
    return;
  }

  const client = await getClient();
  const job = await client.getV1Job(positionals[0]);
  printOutput(job, {
    json: values.json,
    field: values.field,
    jobIdOnly: values["job-id-only"],
    downloadUrlOnly: values["download-url-only"],
    playbackUrlOnly: values["playback-url-only"],
  });
}

async function handleWait(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "poll-interval-ms": { type: "string" },
      "timeout-ms": { type: "string" },
      json: { type: "boolean", default: false },
      field: { type: "string" },
      "job-id-only": { type: "boolean", default: false },
      "download-url-only": { type: "boolean", default: false },
      "playback-url-only": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || positionals.length === 0) {
    process.stdout.write("Usage: convertrilo wait <job-id> [--poll-interval-ms <ms>] [--timeout-ms <ms>] [--json]\n");
    if (positionals.length === 0 && !values.help) process.exitCode = 1;
    return;
  }

  const outputOpts: OutputOptions = {
    json: values.json,
    field: values.field,
    jobIdOnly: values["job-id-only"],
    downloadUrlOnly: values["download-url-only"],
    playbackUrlOnly: values["playback-url-only"],
  };
  const client = await getClient();
  const reporter = createProgressReporter(outputOpts);
  try {
    const finalJob = await waitForJob(client, positionals[0], {
      pollIntervalMs: parseNumberOpt(values["poll-interval-ms"], "--poll-interval-ms"),
      timeoutMs: parseNumberOpt(values["timeout-ms"], "--timeout-ms"),
      throwOnFailure: false,
      onProgress: reporter,
    });
    finishProgress(reporter);
    printOutput(finalJob, outputOpts);
    if (finalJob.status === "failed") {
      process.exitCode = 1;
    }
  } catch (err) {
    finishProgress(reporter);
    throw err;
  }
}

async function handleList(args: string[]) {
  const { values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      status: { type: "string" },
      codec: { type: "string" },
      "external-id": { type: "string" },
      search: { type: "string" },
      limit: { type: "string" },
      cursor: { type: "string" },
      json: { type: "boolean", default: false },
      field: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write("Usage: convertrilo list [--status <s>] [--codec <c>] [--external-id <id>] [--search <q>] [--limit <n>] [--cursor <c>] [--json]\n");
    return;
  }

  const client = await getClient();
  const list = await client.listV1Jobs({
    status: values.status,
    codec: values.codec,
    externalId: values["external-id"],
    search: values.search,
    limit: parseNumberOpt(values.limit, "--limit"),
    cursor: values.cursor,
  });
  printOutput(list, { json: values.json, field: values.field });
}

async function handleCancel(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      field: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || positionals.length === 0) {
    process.stdout.write("Usage: convertrilo cancel <job-id> [--json]\n");
    if (positionals.length === 0 && !values.help) process.exitCode = 1;
    return;
  }

  const client = await getClient();
  const res = await client.cancelV1Job(positionals[0]);
  printOutput(res, { json: values.json, field: values.field });
}

async function handleBalance(args: string[]) {
  const { values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      field: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write("Usage: convertrilo balance [--json] [--field <name>]\n");
    return;
  }

  const client = await getClient();
  const balance = await client.getBillingBalance();
  printOutput(balance, { json: values.json, field: values.field });
}

async function handleLogin(args: string[]) {
  const { values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "api-key": { type: "string" },
      "base-url": { type: "string" },
      open: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write(
      "Usage: convertrilo login [--api-key <key>] [--base-url <url>] [--open]\n",
    );
    return;
  }

  if (values.open) {
    openUrl(DEVELOPER_SETTINGS_URL);
    process.stdout.write(`Opened ${DEVELOPER_SETTINGS_URL}\n`);
  }

  let apiKey = values["api-key"];
  let baseUrl = values["base-url"];

  if (!apiKey) {
    if (!process.stdin.isTTY) {
      throw new Error(
        `Non-interactive terminal detected. Pass --api-key <key> or set CONVERTRILO_API_KEY.\nCreate an API key at: ${DEVELOPER_SETTINGS_URL}`,
      );
    }
    process.stdout.write(
      `Create or copy your API key from Developer Settings:\n${DEVELOPER_SETTINGS_URL}\n\n`,
    );
    apiKey = await promptLine("Convertrilo API key");
    if (!apiKey) {
      throw new Error("API key cannot be empty.");
    }
  }

  if (!baseUrl) {
    baseUrl = process.stdin.isTTY && !values["api-key"]
      ? await promptLine("API base URL", DEFAULT_BASE_URL)
      : DEFAULT_BASE_URL;
  }

  await updateCliConfig({ apiKey, baseUrl });
  process.stdout.write(`Saved config to ${configPath}\n`);
}

async function handleConfig(args: string[]) {
  const sub = args[0];
  if (!sub || sub === "get") {
    const key = sub === "get" ? args[1] : undefined;
    const config = await readCliConfig();
    if (!key) {
      printOutput({
        path: configPath,
        baseUrl: config.baseUrl ?? DEFAULT_BASE_URL,
        hasApiKey: Boolean(config.apiKey),
        envApiKey: Boolean(process.env.CONVERTRILO_API_KEY),
      });
      return;
    }
    if (key === "apiKey") {
      process.stdout.write(`${config.apiKey ? "[saved]" : ""}\n`);
      return;
    }
    process.stdout.write(`${String((config as Record<string, unknown>)[key] ?? "")}\n`);
    return;
  }

  if (sub === "set") {
    const key = args[1];
    const value = args[2];
    if (!key || !value || !["apiKey", "baseUrl"].includes(key)) {
      throw new Error("Usage: convertrilo config set <apiKey|baseUrl> <value>");
    }
    await updateCliConfig({ [key]: value });
    process.stdout.write(`Updated ${key} in ${configPath}\n`);
    return;
  }

  throw new Error("Usage: convertrilo config [get [key] | set <apiKey|baseUrl> <value>]");
}

async function handleDoctor(args: string[]) {
  const { values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      field: { type: "string" },
    },
  });

  const config = await resolvedConfig();
  const checks: Record<string, unknown> = {
    node: process.version,
    cliVersion: CLI_VERSION,
    configPath,
    baseUrl: config.baseUrl,
    hasApiKey: Boolean(config.apiKey),
    envApiKey: Boolean(process.env.CONVERTRILO_API_KEY),
  };

  if (!config.apiKey) {
    printOutput({ ...checks, status: "missing_api_key" }, { json: values.json, field: values.field });
    return;
  }

  const client = createAutomationClientFromResolvedConfig(config);
  const balance = await client.getBillingBalance();
  printOutput(
    {
      ...checks,
      status: "ok",
      availableCredits: balance.availableCredits,
      availableUsd: balance.availableUsd,
      reservedCredits: balance.reservedCredits,
    },
    { json: values.json, field: values.field },
  );
}

async function handleDownload(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      output: { type: "string", short: "o" },
      wait: { type: "boolean", default: false },
      "poll-interval-ms": { type: "string" },
      "timeout-ms": { type: "string" },
      json: { type: "boolean", default: false },
      field: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || positionals.length === 0) {
    process.stdout.write("Usage: convertrilo download <job-id> [-o <path>] [--wait] [--json]\n");
    if (positionals.length === 0 && !values.help) process.exitCode = 1;
    return;
  }

  const client = await getClient();
  const jobId = positionals[0];
  const outputOpts: OutputOptions = { json: values.json, field: values.field };
  let job: V1JobDetail;

  if (values.wait) {
    const reporter = createProgressReporter(outputOpts);
    try {
      job = await waitForJob(client, jobId, {
        pollIntervalMs: parseNumberOpt(values["poll-interval-ms"], "--poll-interval-ms"),
        timeoutMs: parseNumberOpt(values["timeout-ms"], "--timeout-ms"),
        throwOnFailure: false,
        onProgress: reporter,
      });
    } finally {
      finishProgress(reporter);
    }
  } else {
    job = await client.getV1Job(jobId);
  }

  const url = extractDownloadUrl(job as unknown as Record<string, unknown>);
  if (!url) {
    const playback = extractPlaybackUrl(job as unknown as Record<string, unknown>);
    if (playback) {
      throw new Error(
        `Job ${jobId} is an HLS streaming job (playbackUrl: ${playback}) and has no single MP4 downloadUrl.`,
      );
    }
    throw new Error(`Job ${jobId} has no downloadUrl yet (status: ${job.status}).`);
  }

  const outPath = values.output ?? job.outputFilename ?? `${jobId}.mp4`;
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Download failed: HTTP ${response.status}`);
  }
  await pipeline(response.body as unknown as NodeJS.ReadableStream, createWriteStream(outPath));
  printOutput({ path: outPath, status: "downloaded" }, outputOpts);
}

async function handleCompletion(args: string[]) {
  const shell = args[0] ?? "zsh";
  if (shell !== "bash" && shell !== "zsh" && shell !== "fish") {
    throw new Error("Shell must be bash, zsh, or fish");
  }
  process.stdout.write(`${COMPLETIONS[shell]}\n`);
}

export async function runCli(argv: string[] = process.argv.slice(2)) {
  const command = argv[0];
  const rest = argv.slice(1);

  if (!command || command === "help" || command === "--help" || command === "-h") {
    printMainHelp();
    return;
  }

  if (command === "--version" || command === "-v" || command === "version") {
    process.stdout.write(`${CLI_VERSION}\n`);
    return;
  }

  switch (command) {
    case "encode":
      await handleEncode(rest);
      return;
    case "hls":
      await handleHls(rest);
      return;
    case "estimate":
      await handleEstimate(rest);
      return;
    case "status":
      await handleStatus(rest);
      return;
    case "wait":
      await handleWait(rest);
      return;
    case "list":
      await handleList(rest);
      return;
    case "cancel":
      await handleCancel(rest);
      return;
    case "balance":
      await handleBalance(rest);
      return;
    case "login":
    case "init":
      await handleLogin(rest);
      return;
    case "logout":
      await clearCliConfig();
      process.stdout.write(`Cleared config at ${configPath}\n`);
      return;
    case "config":
      await handleConfig(rest);
      return;
    case "config:get":
      await handleConfig(["get", ...rest]);
      return;
    case "config:set":
      await handleConfig(["set", ...rest]);
      return;
    case "doctor":
      await handleDoctor(rest);
      return;
    case "download":
      await handleDownload(rest);
      return;
    case "dashboard":
    case "keys":
      openUrl(DEVELOPER_SETTINGS_URL);
      process.stdout.write(`Opened ${DEVELOPER_SETTINGS_URL}\n`);
      return;
    case "completion":
      await handleCompletion(rest);
      return;
    default:
      throw new Error(`Unknown command "${command}". Run "convertrilo --help" for usage.`);
  }
}

const isMain =
  process.argv[1] && existsSync(process.argv[1]) &&
  fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);

if (isMain) {
  runCli().catch((err) => {
    if (err instanceof ConvertriloApiError) {
      process.stderr.write(`API error (${err.status}): ${err.apiMessage || err.body || err.message}\n`);
    } else {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    }
    process.exit(1);
  });
}
