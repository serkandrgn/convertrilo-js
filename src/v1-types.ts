export type V1Dimension = number | string;

export type V1Gravity =
  | "center"
  | "north"
  | "northeast"
  | "east"
  | "southeast"
  | "south"
  | "southwest"
  | "west"
  | "northwest";

export type V1ResizeTransformation = {
  type: "resize";
  width?: V1Dimension;
  height?: V1Dimension;
  upscale?: boolean;
};

export type V1CropTransformation = {
  type: "crop";
  width: V1Dimension;
  height: V1Dimension;
  x?: V1Dimension;
  y?: V1Dimension;
  gravity?: V1Gravity;
};

export type V1TrimTransformation = {
  type: "trim";
  startSec?: number;
  durationSec?: number;
  endSec?: number;
};

export type V1WatermarkTransformation = {
  type: "watermark";
  sourceUrl?: string;
  text?: string;
  width?: V1Dimension;
  height?: V1Dimension;
  gravity?: V1Gravity;
  xOffset?: number | string;
  yOffset?: number | string;
  opacity?: number;
};

export type V1Transformation =
  | V1ResizeTransformation
  | V1CropTransformation
  | V1TrimTransformation
  | V1WatermarkTransformation;

export type V1DestinationType = "cdn" | "s3" | "gdrive";

export type V1Destination = {
  type?: V1DestinationType;
  destinationId?: string;
  retentionDays?: number;
  credentialId?: string;
  bucket?: string;
  key?: string;
  keyPrefix?: string;
  region?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle?: boolean;
  folderId?: string;
  fileName?: string;
  dashboardOAuth?: boolean;
};

export type V1SourceUrl = {
  type: "url";
  url: string;
  filename?: string;
};

export type V1SourceS3 = {
  type: "s3";
  credentialId?: string;
  bucket?: string;
  key: string;
  region?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle?: boolean;
};

export type V1SourceUpload = {
  type: "upload";
  filename?: string;
  contentType?: string;
  sizeBytes?: number;
};

export type V1SourceGdrive = {
  type: "gdrive";
  fileId: string;
  credentialId?: string;
  dashboardOAuth?: boolean;
  filename?: string;
};

export type V1Source =
  | V1SourceUrl
  | V1SourceS3
  | V1SourceUpload
  | V1SourceGdrive;

export type V1Codec = "h264" | "h265" | "av1";
export type V1HlsCodec = "h264" | "h265";
export type V1Container = "mp4" | "mkv" | "webm" | "mov";
export type V1Quality = "standard" | "optimal" | "premium";
export type V1Resolution =
  | "360p"
  | "480p"
  | "540p"
  | "720p"
  | "1080p"
  | "1440p"
  | "2160p"
  | "4320p";
export type V1PreviewResolution = "360p" | "480p" | "540p" | "720p" | "1080p";
export type V1AudioPolicy = "auto" | "copy" | "transcode-aac" | "strip";
export type V1FrameRatePolicy = "preserve" | "cap" | "force";
export type V1ScalePolicy = "no-upscale" | "allow-upscale" | "downscale-only";
export type V1HdrPolicy = "sdr" | "preserve";
export type V1Priority = "normal" | "high";
export type V1ImageFormat = "jpg" | "webp" | "avif";

export type V1HlsRendition = {
  height: number;
  videoBitrate?: string;
  audioBitrate?: string;
};

export type V1EncodeOutput = {
  type: "encode";
  presetId?: string;
  codec?: V1Codec;
  container?: V1Container;
  quality?: V1Quality;
  resolution?: V1Resolution;
  fps?: number;
  audioPolicy?: V1AudioPolicy;
  frameRatePolicy?: V1FrameRatePolicy;
  scalePolicy?: V1ScalePolicy;
  hdr?: V1HdrPolicy;
  transformations?: V1Transformation[];
  destination?: V1Destination;
};

export type V1HlsOutput = {
  type: "hls";
  codec?: V1HlsCodec;
  packaging?: "cmaf" | "ts";
  quality?: V1Quality;
  fps?: number;
  hdr?: V1HdrPolicy;
  renditions?: V1HlsRendition[];
  segmentDuration?: number;
  gopSeconds?: number;
  privatePlayback?: boolean;
  subtitleWebvttUrl?: string;
  subtitleLanguage?: string;
  subtitleName?: string;
  transformations?: V1Transformation[];
  destination?: V1Destination;
};

export type V1ScreenshotsOutput = {
  type: "screenshots";
  quantity?: number;
  width?: number;
  formats?: V1ImageFormat[];
  transformations?: V1Transformation[];
  destination?: V1Destination;
};

export type V1StoryboardOutput = {
  type: "storyboard";
  intervalSec?: number;
  width?: number;
  columns?: number;
  formats?: V1ImageFormat[];
  transformations?: V1Transformation[];
  destination?: V1Destination;
};

export type V1PreviewClipOutput = {
  type: "preview_clip";
  codec?: V1Codec;
  snippets?: number;
  snippetDurationSec?: number;
  resolution?: V1PreviewResolution;
  transformations?: V1Transformation[];
  destination?: V1Destination;
};

export type V1Output =
  | V1EncodeOutput
  | V1HlsOutput
  | V1ScreenshotsOutput
  | V1StoryboardOutput
  | V1PreviewClipOutput;

export type V1JobStatus =
  | "created"
  | "queued"
  | "running"
  | "success"
  | "failed"
  | "canceled"
  | (string & {});

export type V1CreateJobRequest = {
  source: V1Source;
  outputs: V1Output[];
  priority?: V1Priority;
  webhookUrl?: string;
  externalId?: string;
  metadata?: Record<string, unknown>;
};

export type V1UploadTarget = {
  method: "PUT";
  url: string;
  key: string;
  expiresIn: number;
  completeUrl: string;
};

export type V1CreateJobOutputSummary = {
  id: string;
  index: number;
  type: V1Output["type"];
  status: V1JobStatus;
  perMinuteCredits: number;
};

export type V1CreateJobPricing = {
  currency: "USD";
  usdPerCredit: number;
  perMinuteCredits: number;
  estimatedCredits: number;
  estimatedUsd: number;
  reservedCredits: number;
};

export type V1CreateJobResponse = {
  id: string;
  status: V1JobStatus;
  priority: V1Priority;
  externalId: string | null;
  metadata: Record<string, unknown> | null;
  sourceFilename: string | null;
  upload: V1UploadTarget | null;
  outputs: V1CreateJobOutputSummary[];
  pricing: V1CreateJobPricing;
  expiresAt: string;
  statusUrl: string;
  pending?: boolean;
};

export type V1UploadCompleteResponse = {
  id: string;
  status: V1JobStatus;
  alreadyQueued?: boolean;
  durationSec?: number | null;
  reservedCredits?: number;
  estimatedCredits?: number;
  estimatedUsd?: number;
  pending?: boolean;
};

export type V1JobOutputDetail = {
  id: string;
  index: number;
  type: V1Output["type"] | (string & {});
  status: V1JobStatus;
  outputKey?: string | null;
  playbackUrl: string | null;
  downloadUrl: string | null;
  probe?: Record<string, unknown> | null;
  vmafScore: number | null;
  bytesOut: number | null;
  billedCredits: number | null;
  errorMessage: string | null;
  finishedAt?: string | null;
};

export type V1JobPricingDetail = {
  currency: "USD";
  usdPerCredit: number;
  estimatedCredits: number;
  reservedCredits: number;
  finalCredits: number | null;
  finalUsd: number | null;
};

export type V1JobDetail = {
  id: string;
  apiVersion?: string | null;
  status: V1JobStatus;
  progress: number | null;
  priority?: V1Priority | string | null;
  codec?: string | null;
  resolution?: string | null;
  fps?: number | null;
  externalId?: string | null;
  metadata?: Record<string, unknown> | null;
  sourceFilename?: string | null;
  outputFilename?: string | null;
  downloadUrl: string | null;
  playbackUrl: string | null;
  encoderUsed?: string | null;
  executionReport?: Record<string, unknown> | null;
  outputs: V1JobOutputDetail[];
  pricing?: V1JobPricingDetail;
  failureCode?: string | null;
  failureMessage?: string | null;
  createdAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  expiresAt?: string | null;
};

export type V1ListJobsParams = {
  status?: string;
  codec?: string;
  externalId?: string;
  search?: string;
  limit?: number;
  cursor?: string;
};

export type V1JobListItemOutput = {
  id: string;
  index: number;
  type: string;
  status: V1JobStatus;
  playbackUrl: string | null;
  downloadUrl: string | null;
  vmafScore: number | null;
  bytesOut: number | null;
  billedCredits: number | null;
  errorMessage: string | null;
};

export type V1JobListItem = {
  id: string;
  apiVersion?: string | null;
  status: V1JobStatus;
  priority?: string | null;
  codec?: string | null;
  resolution?: string | null;
  fps?: number | null;
  externalId?: string | null;
  metadata?: Record<string, unknown> | null;
  sourceFilename?: string | null;
  outputFilename?: string | null;
  estimatedCredits: number;
  finalCredits: number | null;
  finalUsd: number | null;
  encoderUsed?: string | null;
  executionReport?: Record<string, unknown> | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  outputs: V1JobListItemOutput[];
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
};

export type V1ListJobsResponse = {
  jobs: V1JobListItem[];
  nextCursor: string | null;
};

export type V1CancelJobResponse = {
  ok: boolean;
  id: string;
  canceled: boolean;
  releasedCredits: number;
  pending?: boolean;
};

export type V1DeleteJobFilesResponse = {
  ok: boolean;
  jobId: string;
  objectsDeleted: number;
  jobRetained: boolean;
};

export type V1EstimateRequest = {
  durationSec: number;
  priority?: V1Priority;
  outputs: V1Output[];
};

export type V1EstimateOutputItem = {
  index: number;
  type: V1Output["type"];
  perSecondCredits: number;
  perMinuteCredits: number;
  estimatedCredits: number;
  estimatedUsd: number;
};

export type V1EstimateResponse = {
  currency: "USD";
  usdPerCredit: number;
  baseUsdPerSecond: number;
  durationSec: number;
  billedSeconds: number;
  priority: V1Priority;
  totalPerMinuteCredits: number;
  totalEstimatedCredits: number;
  totalEstimatedUsd: number;
  outputs: V1EstimateOutputItem[];
};

export type V1VolumePackId =
  | "starter_10"
  | "growth_50"
  | "scale_250"
  | "enterprise_1000";

export type V1VolumePackTier = {
  id: V1VolumePackId;
  name: string;
  priceCents: number;
  baseCredits: number;
  bonusPercent: number;
  totalCredits: number;
  effectiveUsdPerCredit: number;
  estimatedMinutes1080pH264: number;
  estimatedMinutes1080pAv1: number;
  popular?: boolean;
};

export type V1PricingResponse = {
  currency: "USD";
  usdPerCredit: number;
  baseRatePerSecondUsd: number;
  baseRatePerMinuteUsd: number;
  baseRatePerMinuteCredits: number;
  trialStarterCredits: number;
  trialStarterUsd: number;
  trialDays: number;
  multipliers: {
    resolution: Record<string, number>;
    codec: Record<V1Codec, number>;
    quality: Record<V1Quality, number>;
    priority: Record<string, number>;
    fps: Record<string, number>;
    hlsBundleDiscount: number;
  };
  utilityPerMinCredits: {
    screenshots: number;
    storyboard: number;
    preview_clip: number;
  };
  packs: V1VolumePackTier[];
};

export type V1AutoTopupSettings = {
  enabled: boolean;
  thresholdCents: number;
  amountCents: number;
  monthlySpendCapCents: number | null;
};

export type V1BillingBalanceResponse = {
  currency: "USD";
  availableCredits: number;
  reservedCredits: number;
  availableUsd: number;
  reservedUsd: number;
  estimatedMinutes1080pH264: number;
  estimatedMinutes1080pAv1: number;
  trialGrantRemaining: number;
  trialExpiresAt: string | null;
  hasStripeCustomer: boolean;
  autoTopup: V1AutoTopupSettings;
};

export type V1PurchaseItem = {
  id: string;
  amountCents: number;
  currency: string;
  credits: number;
  status: string;
  createdAt: string;
};

export type V1PurchasesResponse = {
  purchases: V1PurchaseItem[];
};

export type V1CheckoutSessionRequest = {
  packId?: V1VolumePackId;
  customAmountUsd?: number;
};

export type V1CheckoutSessionResponse = {
  id: string;
  url: string | null;
  amountCents: number;
  totalCredits: number;
  bonusPercent: number;
};

export type V1BillingPortalSessionResponse = {
  url: string;
};

export type V1UpdateAutoTopupRequest = {
  enabled: boolean;
  thresholdCents?: number;
  amountCents?: number;
  monthlySpendCapCents?: number | null;
};

export type V1UpdateAutoTopupResponse = {
  ok: boolean;
  autoTopup: V1AutoTopupSettings;
};

export type S3CredentialSummary = {
  id: string;
  name: string;
  bucket: string;
  endpoint: string | null;
  region: string | null;
  accessKeyId: string;
  isDefault: boolean;
  createdAt: string;
};

export type CreateS3CredentialRequest = {
  name: string;
  bucket: string;
  endpoint?: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  isDefault?: boolean;
};

export type CreateS3CredentialResponse = {
  id: string;
  name: string;
  bucket: string;
  isDefault: boolean;
  secretFingerprint: string;
};

export type DeleteS3CredentialResponse = {
  ok: boolean;
};

export type WebhookTestResponse = {
  ok: boolean;
  status?: number;
  message: string;
};

export type UploadFileInput = Buffer | Uint8Array | Blob | string;

export type UploadFileOptions = {
  outputs: V1Output[];
  filename?: string;
  contentType?: string;
  priority?: V1Priority;
  webhookUrl?: string;
  externalId?: string;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
  signal?: AbortSignal;
};

export type UploadFileResult = Omit<V1CreateJobResponse, "upload"> & {
  durationSec?: number | null;
  alreadyQueued?: boolean;
};

export type WaitForJobOptions = {
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (job: V1JobDetail) => void;
  /**
   * When true (default), throws an Error if the job ends with status "failed" or "canceled".
   * Set to false to return the terminal job object instead.
   */
  throwOnFailure?: boolean;
  /**
   * Force polling the legacy `/ondemand/status/:jobId` endpoint instead of `/v1/jobs/:id`.
   */
  legacy?: boolean;
};
