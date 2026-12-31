# opencode-usage-otel

An opencode v2 plugin that pushes token, cost, message and session counts over OTLP. One file, no extra dependencies.

It sends counts labelled by model, provider and agent. It doesn't send prompts, titles, session IDs, project names, paths, hostname or username.

## Setup

Clone it, then add it to `opencode.json` and restart opencode:

```json
"plugins": [
  {
    "package": "/path/to/opencode-usage-otel",
    "options": {
      "endpoint": "https://otlp.example.com/v1/metrics",
      "intervalSeconds": 30,
      "instance": "workstation"
    }
  }
]
```

The receiver has to accept OTLP over HTTP as JSON. Tested with Grafana Alloy v1.23.0 and Prometheus v3.15.0 (`--web.enable-otlp-receiver`).

| Option | Env var | Default |
|---|---|---|
| `endpoint` | `OPENCODE_OTLP_ENDPOINT` | none, the plugin does nothing without it |
| `intervalSeconds` | `OPENCODE_OTLP_INTERVAL_SECONDS` | `30` |
| `instance` | `OPENCODE_OTLP_INSTANCE` | `local` |
| `headers` | `OPENCODE_OTLP_HEADERS` (JSON) or `OPENCODE_OTLP_HEADERS_FILE` | none |

## Metrics

| Metric | Labels, besides `opencode_instance` |
|---|---|
| `opencode_tokens_total` | `agent`, `model`, `provider`, `type` (`input`, `output`, `cache_read`, `cache_write`) |
| `opencode_reasoning_tokens_total` | `agent`, `model`, `provider` |
| `opencode_estimated_cost_usd_total` | `agent`, `model`, `provider` |
| `opencode_unpriced_tokens_total` | `agent`, `model`, `provider`, `type` |
| `opencode_unpriced_records_total` | `agent`, `model`, `provider` |
| `opencode_assistant_messages_total` | `agent`, `model`, `provider` |
| `opencode_user_messages_total` | none |
| `opencode_sessions_total` | none |
| `opencode_usage_last_record_timestamp_seconds` | none |
| `opencode_exporter_last_push_timestamp_seconds` | none |

- `output` already includes reasoning tokens, so don't add the two together
- Cost is an estimate from the list prices in `PRICE_TABLE` in `index.ts`, not a bill. Models without a price show up in the `unpriced` metrics instead of as $0
- Counters start at zero each time opencode starts, so query them with `increase()` or `rate()`

## Limits

- Only counts usage while it's loaded, with no backfill
- Title generation and direct `generate` calls aren't counted, because opencode doesn't expose their usage to plugins
- If opencode is killed, usage since the last successful push is lost
- Sends nothing when `OPENBOT_AGENT_PROCESS=1`, because OpenBot records that usage itself
