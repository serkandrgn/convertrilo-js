# Convertrilo MCP Quickstart

The npm package installs `convertrilo-mcp`, a zero-dependency local stdio MCP
server for video encoding agents and workflow tools.

## Install

```bash
npm install -g @convertrilo/sdk
```

## Authenticate

Recommended local setup:

```bash
convertrilo login --open
```

This opens Developer Settings, asks for an API key, and saves it at:

```text
~/.convertrilo/config.json
```

`convertrilo-mcp` reads that saved config. For CI or remote agent hosts, set:

```bash
export CONVERTRILO_API_KEY="cvr_..."
export CONVERTRILO_BASE_URL="https://api.convertrilo.com"
```

## MCP Client Config

```json
{
  "mcpServers": {
    "convertrilo": {
      "command": "convertrilo-mcp"
    }
  }
}
```

During local package development, point the client at your local build:

```json
{
  "mcpServers": {
    "convertrilo": {
      "command": "node",
      "args": [
        "/path/to/convertrilo-js/dist/src/mcp.js"
      ]
    }
  }
}
```

## Tools

- `create_job` — Unified `/v1/jobs` encoding, adaptive HLS/CMAF, storyboard, screenshots, and preview clips
- `create_encode_job` — Shorthand for single-output MP4 or HLS jobs from a URL
- `estimate_job` — Transparent USD and credit cost preview via `/v1/estimate`
- `get_job_status` — Full job status, `playbackUrl`, `downloadUrl`, VMAF, and cost breakdown
- `list_jobs` — Filterable, paginated job listing
- `wait_for_job` — Poll until terminal status (`success`, `failed`, or `canceled`)
- `cancel_job` — Cancel a queued or running job and release held credits
- `get_token_balance` — Read authenticated credit & USD balance

Example `create_job` arguments (HLS CMAF streaming ladder):

```json
{
  "source": {
    "type": "url",
    "url": "https://example.com/input.mp4"
  },
  "outputs": [
    {
      "type": "hls",
      "codec": "h264",
      "packaging": "cmaf",
      "renditions": [
        { "height": 1080 },
        { "height": 720 },
        { "height": 480 }
      ]
    }
  ],
  "idempotencyKey": "asset-123:hls"
}
```

## Safety Notes

- Use scoped API keys so agents only receive permissions required for their workflow.
- For S3 or Google Drive delivery, save credentials in the Convertrilo dashboard and pass `destinationId` or `credentialId` — `convertrilo-mcp` intentionally rejects raw S3 secret keys.
- Use deterministic `idempotencyKey` values when an agent may retry the same request.
