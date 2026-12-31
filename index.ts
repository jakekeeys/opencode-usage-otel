import { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// ---- ported price table (USD per 1,000,000 tokens; rates only) ----
type Rates = { input: number; output: number; cache_read: number; cache_write: number | null }
type Entry =
  | ({ mode: "fixed" } & Rates)
  | { mode: "deepseek_time"; offpeak: Rates; peak: Rates }
  | { mode: "prompt_tier"; tiers: Array<{ max_prompt: number | null } & Rates> }

const PRICE_TABLE: Record<string, Entry> = {
  "deepseek-v4.1-flash": {
    mode: "deepseek_time",
    offpeak: { input: 0.15, cache_read: 0.003, output: 0.6, cache_write: null },
    peak: { input: 0.3, cache_read: 0.006, output: 1.2, cache_write: null },
  },
  "deepseek-v4-pro": {
    mode: "deepseek_time",
    offpeak: { input: 0.66, cache_read: 0.022, output: 1.98, cache_write: null },
    peak: { input: 1.32, cache_read: 0.044, output: 3.96, cache_write: null },
  },
  "claude-opus-4-6": { mode: "fixed", input: 5.0, output: 25.0, cache_read: 0.5, cache_write: 6.25 },
  "claude-opus-5-5": { mode: "fixed", input: 4.0, output: 20.0, cache_read: 0.2, cache_write: 5.0 },
  "claude-opus-5-6": { mode: "fixed", input: 4.0, output: 20.0, cache_read: 0.2, cache_write: 5.0 },
  "claude-sonnet-4-6": { mode: "fixed", input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75 },
  "claude-sonnet-5-6": { mode: "fixed", input: 2.0, output: 10.0, cache_read: 0.1, cache_write: 2.5 },
  "claude-haiku-4-5": { mode: "fixed", input: 1.0, output: 5.0, cache_read: 0.1, cache_write: 1.25 },
  "claude-haiku-5-5": {
    mode: "prompt_tier",
    tiers: [
      { max_prompt: 100000, input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
      { max_prompt: null, input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 },
    ],
  },
  "claude-fable-5-2": { mode: "fixed", input: 8.0, output: 40.0, cache_read: 0.2, cache_write: 10.0 },
  "claude-agent/opus": { mode: "fixed", input: 4.0, output: 20.0, cache_read: 0.2, cache_write: 5.0 },
  "claude-agent/haiku": {
    mode: "prompt_tier",
    tiers: [
      { max_prompt: 100000, input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
      { max_prompt: null, input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 },
    ],
  },
  "grok-4.6": {
    mode: "prompt_tier",
    tiers: [
      { max_prompt: 199999, input: 2.0, output: 6.0, cache_read: 0.5, cache_write: null },
      { max_prompt: null, input: 4.0, output: 12.0, cache_read: 1.0, cache_write: null },
    ],
  },
}

const MODEL_KEYS: Record<string, string> = {
  "deepseek-v4.1-flash": "deepseek-v4.1-flash",
  "deepseek-v4-flash": "deepseek-v4.1-flash",
  "deepseek-v4-pro": "deepseek-v4-pro",
  "claude-opus-4-6": "claude-opus-4-6",
  "us.anthropic.claude-opus-4-6-v1": "claude-opus-4-6",
  "anthropic/claude-opus-4.6": "claude-opus-4-6",
  "claude-opus-5-5": "claude-opus-5-5",
  "claude-opus-5-6": "claude-opus-5-6",
  "claude-sonnet-4-6": "claude-sonnet-4-6",
  "claude-sonnet-5-6": "claude-sonnet-5-6",
  "claude-haiku-4-5": "claude-haiku-4-5",
  "claude-haiku-5-5": "claude-haiku-5-5",
  "claude-fable-5-2": "claude-fable-5-2",
  "grok-4.6": "grok-4.6",
}

type Tokens = {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

const TOKEN_TYPES = ["input", "output", "cache_read", "cache_write"] as const
const EVENT_TYPES = [
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.created",
  "session.forked",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
] as const

const priceKey = (provider: string | null, model: string | null) => {
  if (provider === "claude-agent" && (model === "opus" || model === "haiku")) return "claude-agent/" + model
  return model ? MODEL_KEYS[model] : undefined
}

const milli = (rate: number) => {
  const scaled = rate * 1000
  const n = Math.round(scaled)
  if (Math.abs(scaled - n) > 1e-6) throw new Error("price rate precision")
  return n
}

const ratesFor = (provider: string | null, model: string | null, dt: Date, promptTokens: number) => {
  const entry = PRICE_TABLE[priceKey(provider, model) ?? ""]
  if (!entry) return null
  if (entry.mode === "fixed") return entry
  if (entry.mode === "deepseek_time") {
    const day = dt.getUTCDay()
    const hour = dt.getUTCHours()
    const peak = day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10))
    return peak ? entry.peak : entry.offpeak
  }
  return entry.tiers.find((t) => t.max_prompt === null || promptTokens <= t.max_prompt) ?? null
}

const costNanos = (rates: Rates | null, t: { input: number; output: number; cache_read: number; cache_write: number }) => {
  if (!rates) return null
  if (t.cache_write && rates.cache_write === null) return null
  let nanos =
    t.input * milli(rates.input) +
    t.output * milli(rates.output) +
    t.cache_read * milli(rates.cache_read)
  if (t.cache_write) nanos += t.cache_write * milli(rates.cache_write as number)
  return nanos
}

// ---- process-wide state, shared by every Location plugin instance ----
type Series = {
  metric: string
  labels: Record<string, string>
  kind: "sum" | "gauge"
  value: number
  pendingZero: boolean
}
type StepInfo = { agent: string; model: string; provider: string; started: number }
type State = {
  refs: number
  endpoint: string | null
  headers: Record<string, string>
  intervalMs: number
  instance: string
  serviceInstanceId: string
  serviceName: string
  startNs: bigint
  series: Map<string, Series>
  steps: Map<string, StepInfo>
  terminal: Set<string>
  seenSessions: Set<string>
  userInbox: Set<string>
  lastRecordMs: number
  lastPushSeconds: number
  timer: any
  slotDir: string | null
  pushing: Promise<boolean> | null
  stopped: boolean
  pushFailing: boolean
}

const STATE_KEY = Symbol.for("opencode.usage.otel.state")

const stateOf = (): State => {
  const root = globalThis as any
  if (!root[STATE_KEY]) {
    root[STATE_KEY] = {
      refs: 0,
      endpoint: null,
      headers: {},
      intervalMs: 30000,
      instance: "local",
      serviceInstanceId: "local",
      serviceName: "opencode",
      startNs: BigInt(Date.now()) * 1_000_000n,
      series: new Map(),
      steps: new Map(),
      terminal: new Set(),
      seenSessions: new Set(),
      userInbox: new Set(),
      lastRecordMs: 0,
      lastPushSeconds: 0,
      timer: undefined,
      slotDir: null,
      pushing: null,
      stopped: false,
      pushFailing: false,
    } satisfies State
  }
  return root[STATE_KEY] as State
}

const seriesKey = (metric: string, labels: Record<string, string>) =>
  JSON.stringify([metric, Object.keys(labels).sort().map((k) => [k, labels[k]])])

const ensureSeries = (state: State, metric: string, labels: Record<string, string>, kind: "sum" | "gauge") => {
  const key = seriesKey(metric, labels)
  let s = state.series.get(key)
  if (!s) {
    s = { metric, labels, kind, value: 0, pendingZero: kind === "sum" }
    state.series.set(key, s)
  }
  return s
}

const add = (state: State, metric: string, labels: Record<string, string>, delta: number) => {
  const s = ensureSeries(state, metric, labels, "sum")
  if (Number.isFinite(delta) && delta > 0) s.value += delta
}

const baseLabels = (state: State, agent: string, model: string, provider: string) => ({
  opencode_instance: state.instance,
  agent,
  model,
  provider,
})

const recordUsage = (
  state: State,
  providerRaw: string | null,
  modelRaw: string | null,
  agentRaw: string | null,
  tokens: Tokens | undefined,
  startedMs: number,
  assistant: boolean,
) => {
  if (!tokens) return
  const provider = providerRaw || "unknown"
  const model = modelRaw || "unknown"
  const agent = agentRaw || "unknown"
  const labels = baseLabels(state, agent, model, provider)
  const input = Math.max(0, Number(tokens.input ?? 0) || 0)
  const output = Math.max(0, Number(tokens.output ?? 0) || 0)
  const reasoning = Math.max(0, Number(tokens.reasoning ?? 0) || 0)
  const read = Math.max(0, Number(tokens.cache?.read ?? 0) || 0)
  const write = Math.max(0, Number(tokens.cache?.write ?? 0) || 0)
  const folded = { input, output: output + reasoning, cache_read: read, cache_write: write }
  for (const t of TOKEN_TYPES) ensureSeries(state, "opencode_tokens_total", { ...labels, type: t }, "sum")
  for (const t of TOKEN_TYPES) add(state, "opencode_tokens_total", { ...labels, type: t }, folded[t])
  ensureSeries(state, "opencode_reasoning_tokens_total", labels, "sum")
  add(state, "opencode_reasoning_tokens_total", labels, reasoning)
  if (assistant) {
    ensureSeries(state, "opencode_assistant_messages_total", labels, "sum")
    add(state, "opencode_assistant_messages_total", labels, 1)
  }
  const prompt = input + read + write
  const rates = ratesFor(providerRaw, modelRaw, new Date(startedMs), prompt)
  const nanos = costNanos(rates, folded)
  if (nanos !== null) {
    ensureSeries(state, "opencode_estimated_cost_usd_total", labels, "sum")
    add(state, "opencode_estimated_cost_usd_total", labels, nanos)
  } else {
    for (const t of TOKEN_TYPES) ensureSeries(state, "opencode_unpriced_tokens_total", { ...labels, type: t }, "sum")
    for (const t of TOKEN_TYPES) add(state, "opencode_unpriced_tokens_total", { ...labels, type: t }, folded[t])
    ensureSeries(state, "opencode_unpriced_records_total", labels, "sum")
    add(state, "opencode_unpriced_records_total", labels, 1)
  }
  if (startedMs > state.lastRecordMs) state.lastRecordMs = startedMs
}

const markTerminal = (state: State, id: string) => {
  if (state.terminal.has(id)) return false
  state.terminal.add(id)
  if (state.terminal.size > 4096) {
    const first = state.terminal.values().next().value
    if (typeof first === "string") state.terminal.delete(first)
  }
  return true
}

const onStepStarted = (state: State, event: any) => {
  const d = event?.data
  const id = d?.assistantMessageID
  if (typeof id !== "string") return
  state.steps.set(id, {
    agent: typeof d.agent === "string" ? d.agent : "unknown",
    model: typeof d.model?.id === "string" ? d.model.id : "unknown",
    provider: typeof d.model?.providerID === "string" ? d.model.providerID : "unknown",
    started: Number.isFinite(event.created) ? event.created : Date.now(),
  })
  if (state.steps.size > 2048) {
    const first = state.steps.keys().next().value
    if (typeof first === "string") state.steps.delete(first)
  }
}

const onStepTerminal = (state: State, event: any) => {
  const d = event?.data
  const id = typeof d?.assistantMessageID === "string" ? d.assistantMessageID : ""
  if (!id || !markTerminal(state, id)) return
  const started = state.steps.get(id)
  state.steps.delete(id)
  const tokens = d?.tokens && typeof d.tokens === "object" ? (d.tokens as Tokens) : undefined
  if (!started && !tokens) return
  const ts = started?.started ?? (Number.isFinite(event.created) ? event.created : Date.now())
  recordUsage(
    state,
    started?.provider ?? null,
    started?.model ?? null,
    started?.agent ?? null,
    tokens,
    ts,
    true,
  )
}

const onCompactionTerminal = (state: State, event: any) => {
  const d = event?.data
  const tokens = d?.tokens && typeof d.tokens === "object" ? (d.tokens as Tokens) : undefined
  if (!tokens) return
  const ts = Number.isFinite(event.created) ? event.created : Date.now()
  recordUsage(
    state,
    typeof d?.model?.providerID === "string" ? d.model.providerID : null,
    typeof d?.model?.id === "string" ? d.model.id : null,
    null,
    tokens,
    ts,
    false,
  )
}

const touchSession = (state: State, sessionID: unknown) => {
  if (typeof sessionID !== "string" || !sessionID || state.seenSessions.has(sessionID)) return
  state.seenSessions.add(sessionID)
  add(state, "opencode_sessions_total", { opencode_instance: state.instance }, 1)
  if (state.seenSessions.size > 4096) {
    const first = state.seenSessions.values().next().value
    if (typeof first === "string") state.seenSessions.delete(first)
  }
}

const onEvent = (state: State, event: any) => {
  touchSession(state, event?.data?.sessionID)
  switch (event?.type) {
    case "session.step.started":
      return onStepStarted(state, event)
    case "session.step.ended":
    case "session.step.failed":
      return onStepTerminal(state, event)
    case "session.compaction.ended":
    case "session.compaction.failed":
      return onCompactionTerminal(state, event)
    case "session.inbox.enqueued":
      if (event?.data?.item?.type === "user" && typeof event?.data?.inboxID === "string") {
        state.userInbox.add(event.data.inboxID)
        if (state.userInbox.size > 4096) {
          const first = state.userInbox.values().next().value
          if (typeof first === "string") state.userInbox.delete(first)
        }
      }
      return
    case "session.inbox.delivered":
      if (typeof event?.data?.inboxID === "string" && state.userInbox.delete(event.data.inboxID))
        add(state, "opencode_user_messages_total", { opencode_instance: state.instance }, 1)
      return
    case "session.inbox.cancelled":
      if (typeof event?.data?.inboxID === "string") state.userInbox.delete(event.data.inboxID)
      return
  }
}

// ---- config, process slot, OTLP push ----
const parseHeaders = (options: any): Record<string, string> => {
  let out: Record<string, string> = {}
  const merge = (raw: unknown, source: string) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v
    }
  }
  if (options?.headers && typeof options.headers === "object") merge(options.headers, "options")
  const env = process.env.OPENCODE_OTLP_HEADERS
  if (env) {
    try {
      merge(JSON.parse(env), "env")
    } catch {
      console.error("opencode-usage-otel: OPENCODE_OTLP_HEADERS is not valid JSON")
    }
  }
  const file = process.env.OPENCODE_OTLP_HEADERS_FILE
  if (file) {
    try {
      merge(JSON.parse(readFileSync(file, "utf8")), "file")
    } catch {
      console.error("opencode-usage-otel: OPENCODE_OTLP_HEADERS_FILE could not be read or parsed")
    }
  }
  return out
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const acquireSlot = (instance: string): { slot: number; dir: string } | null => {
  try {
    const root = path.join(tmpdir(), "opencode-usage-otel-slots")
    mkdirSync(root, { recursive: true })
    const key = createHash("sha256").update(instance).digest("hex").slice(0, 16)
    for (let slot = 0; slot < 16; slot++) {
      const dir = path.join(root, `${key}-${slot}`)
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          mkdirSync(dir)
          writeFileSync(path.join(dir, "pid"), String(process.pid))
          return { slot, dir }
        } catch (e: any) {
          if (e?.code !== "EEXIST") return null
          if (attempt > 0) break
          try {
            const pid = Number(readFileSync(path.join(dir, "pid"), "utf8"))
            if (!Number.isFinite(pid) || !pidAlive(pid)) {
              rmSync(dir, { recursive: true, force: true })
              continue
            }
          } catch {}
          break
        }
      }
    }
  } catch {
    return null
  }
  return null
}

const resetIdentity = (state: State, serviceInstanceId: string) => {
  state.serviceInstanceId = serviceInstanceId
  state.startNs = BigInt(Date.now()) * 1_000_000n
  state.series.clear()
  state.steps.clear()
  state.terminal.clear()
  state.seenSessions.clear()
  state.userInbox.clear()
  state.lastRecordMs = 0
  state.lastPushSeconds = 0
  state.pushFailing = false
}

const initState = (state: State, options: any): boolean => {
  if (!state.endpoint) {
    const endpoint = (options?.endpoint ?? process.env.OPENCODE_OTLP_ENDPOINT ?? "").trim()
    if (!endpoint) return false
    const instance = String(options?.instance ?? process.env.OPENCODE_OTLP_INSTANCE ?? "local").trim() || "local"
    const intervalRaw = Number(options?.intervalSeconds ?? process.env.OPENCODE_OTLP_INTERVAL_SECONDS ?? 30)
    const intervalMs = Number.isFinite(intervalRaw) && intervalRaw > 0 ? Math.max(50, intervalRaw * 1000) : 30000
    state.endpoint = endpoint
    state.headers = parseHeaders(options)
    state.intervalMs = intervalMs
    state.instance = instance
  }
  if (!state.slotDir) {
    const acquired = acquireSlot(state.instance)
    if (!acquired) {
      console.error("opencode-usage-otel: no free process slot; OTLP push disabled")
      return false
    }
    state.slotDir = acquired.dir
    const serviceInstanceId = acquired.slot === 0 ? state.instance : `${state.instance}-${acquired.slot + 1}`
    if (serviceInstanceId !== state.serviceInstanceId) resetIdentity(state, serviceInstanceId)
  }
  state.stopped = false
  return true
}

const attrs = (labels: Record<string, string>) =>
  Object.keys(labels)
    .sort()
    .map((key) => ({ key, value: { stringValue: String(labels[key]) } }))

const buildPayload = (state: State) => {
  const nowNs = BigInt(Date.now()) * 1_000_000n
  const grouped = new Map<string, { metric: string; kind: "sum" | "gauge"; points: any[] }>()
  const includedKeys: string[] = []
  for (const [key, s] of state.series) {
    if (s.kind === "sum") {
      includedKeys.push(key)
      let value = s.pendingZero ? 0 : s.value
      const point: any = {
        attributes: attrs(s.labels),
        startTimeUnixNano: String(state.startNs),
        timeUnixNano: String(nowNs),
      }
      if (s.metric === "opencode_estimated_cost_usd_total") point.asDouble = value / 1_000_000_000
      else point.asInt = String(Math.round(value))
      let g = grouped.get(s.metric)
      if (!g) {
        g = { metric: s.metric, kind: "sum", points: [] }
        grouped.set(s.metric, g)
      }
      g.points.push(point)
    } else {
      const point: any = {
        attributes: attrs(s.labels),
        timeUnixNano: String(nowNs),
        asDouble: s.value,
      }
      let g = grouped.get(s.metric)
      if (!g) {
        g = { metric: s.metric, kind: "gauge", points: [] }
        grouped.set(s.metric, g)
      }
      g.points.push(point)
    }
  }
  const gauge = (metric: string, value: number) => {
    let g = grouped.get(metric)
    if (!g) {
      g = { metric, kind: "gauge", points: [] }
      grouped.set(metric, g)
    }
    g.points.push({
      attributes: attrs({ opencode_instance: state.instance }),
      timeUnixNano: String(nowNs),
      asDouble: value,
    })
  }
  gauge("opencode_usage_last_record_timestamp_seconds", state.lastRecordMs > 0 ? state.lastRecordMs / 1000 : 0)
  gauge("opencode_exporter_last_push_timestamp_seconds", state.lastPushSeconds)
  if (grouped.size === 0) return { payload: null, includedKeys }
  const metrics = [...grouped.values()]
    .sort((a, b) => a.metric.localeCompare(b.metric))
    .map((g) =>
      g.kind === "sum"
        ? {
            name: g.metric,
            sum: {
              dataPoints: g.points,
              aggregationTemporality: 2,
              isMonotonic: true,
            },
          }
        : { name: g.metric, gauge: { dataPoints: g.points } },
    )
  return {
    includedKeys,
    payload: {
      resourceMetrics: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: state.serviceName } },
              { key: "service.instance.id", value: { stringValue: state.serviceInstanceId } },
            ],
          },
          scopeMetrics: [
            {
              scope: { name: "opencode-usage-otel", version: "0.1.0" },
              metrics,
            },
          ],
        },
      ],
    },
  }
}

const pushOnce = (state: State): Promise<boolean> => {
  if (state.pushing) return state.pushing
  const run = (async () => {
    if (!state.endpoint) return false
    const { payload, includedKeys } = buildPayload(state)
    if (!payload) return false
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 3000)
    try {
      const res = await fetch(state.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...state.headers },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      if (!res.ok) {
        if (!state.pushFailing) console.error(`opencode-usage-otel: push failed status=${res.status}`)
        state.pushFailing = true
        return false
      }
      if (state.pushFailing) console.error(`opencode-usage-otel: push recovered status=${res.status}`)
      state.pushFailing = false
      state.lastPushSeconds = Date.now() / 1000
      for (const key of includedKeys) {
        const s = state.series.get(key)
        if (s) s.pendingZero = false
      }
      return true
    } catch (err: any) {
      if (!state.pushFailing) console.error(`opencode-usage-otel: push failed error=${err?.name ?? typeof err}`)
      state.pushFailing = true
      return false
    } finally {
      clearTimeout(timeout)
      state.pushing = null
    }
  })()
  state.pushing = run
  return run
}

const schedule = (state: State) => {
  if (state.timer || state.refs <= 0 || !state.endpoint || state.stopped) return
  state.timer = setTimeout(() => {
    state.timer = undefined
    void pushOnce(state).finally(() => schedule(state))
  }, state.intervalMs)
  state.timer?.unref?.()
}

export default Plugin.define({
  id: "opencode-usage-otel",
  async setup(ctx) {
    if (process.env.OPENBOT_AGENT_PROCESS === "1") return
    const state = stateOf()
    const endpoint = String(ctx.options?.endpoint ?? process.env.OPENCODE_OTLP_ENDPOINT ?? "").trim()
    if (!endpoint) return
    if (!initState(state, ctx.options)) return
    state.refs += 1
    state.stopped = false
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: [...EVENT_TYPES], signal: controller.signal })) {
          try {
            onEvent(state, event)
          } catch {
            // never let a malformed event affect OpenCode
          }
        }
      } catch {
        if (!controller.signal.aborted) console.error("opencode-usage-otel: event stream failed")
      }
    })()
    schedule(state)
    return async () => {
      controller.abort()
      state.refs = Math.max(0, state.refs - 1)
      if (state.refs > 0) return
      state.stopped = true
      if (state.timer) {
        clearTimeout(state.timer)
        state.timer = undefined
      }
      try {
        await pushOnce(state)
      } catch {
        // shutdown flush is best effort
      }
      if (state.refs > 0) {
        state.stopped = false
        schedule(state)
        return
      }
      if (state.slotDir) {
        try {
          rmSync(state.slotDir, { recursive: true, force: true })
        } catch {}
        state.slotDir = null
      }
    }
  },
})
