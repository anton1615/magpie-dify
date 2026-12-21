#!/usr/bin/env bun
// Captures Dify Console's model catalog + parameter rules into
// probe/catalog-snapshot.json (then rebuild with scripts/build-catalog.mjs).
// Costs no AI credits.
//
// Usage:
//   DIFY_COOKIE_FILE=/tmp/dify_cookie_refreshed.txt bun probe/catalog-probe.mjs --write
//   DIFY_STATE_FILE=/tmp/magpie-dify-state.json bun probe/catalog-probe.mjs --write
import { readFileSync, writeFileSync } from "node:fs"
import { createConsoleClient } from "../src/dify.mjs"
import { cookieHeader, parseCookieInput } from "../src/cookies.mjs"

const args = new Set(process.argv.slice(2))
const write = args.has("--write")
const stateFile = process.env.DIFY_STATE_FILE
const cookieFile = process.env.DIFY_COOKIE_FILE
let auth = null
if (stateFile) {
  try {
    auth = JSON.parse(readFileSync(stateFile, "utf8"))
  } catch {}
}
if (!auth) {
  const text = process.env.DIFY_COOKIES || (cookieFile ? readFileSync(cookieFile, "utf8") : "")
  const parsed = parseCookieInput(text)
  if (parsed.error) {
    console.error(parsed.error)
    process.exit(2)
  }
  auth = {
    type: "oauth",
    access: JSON.stringify({ cookies: parsed.cookies }),
    refresh: "",
    expires: 0,
    accountId: "dify-probe",
    name: "Dify probe",
    metadata: {},
  }
}
const client = {
  auth: {
    async set(arg) {
      if (arg?.body && stateFile) writeFileSync(stateFile, JSON.stringify(arg.body, null, 2), { mode: 0o600 })
      return { data: true }
    },
  },
}
const consoleClient = createConsoleClient({ client, fetchImpl: globalThis.fetch })
const state = consoleClient.stateFor(auth)
async function getJson(path) {
  const response = await consoleClient.request(state, path)
  if (!response.ok) throw new Error(`${path} HTTP ${response.status}: ${await response.text()}`)
  return response.json()
}

const llm = await getJson("/console/api/workspaces/current/models/model-types/llm")
const models = {}
for (const prov of llm.data ?? []) {
  for (const m of prov.models ?? []) {
    const rules = await getJson(
      `/console/api/workspaces/current/model-providers/${prov.provider}/models/parameter-rules?model=${encodeURIComponent(m.model)}`,
    )
    const list = rules.data ?? []
    const byName = Object.fromEntries(list.map((x) => [x.name, x]))
    const mt = byName.max_tokens ?? byName.max_output_tokens ?? {}
    const re = byName.reasoning_effort ?? {}
    const tl = byName.thinking_level ?? {}
    const features = m.features ?? []
    const params = list.map((x) => x.name)
    models[m.model] = {
      provider: prov.provider,
      family: prov.provider.includes("openai")
        ? "openai"
        : prov.provider.includes("gemini")
          ? "gemini"
          : prov.provider.includes("tongyi")
            ? "tongyi"
            : "other",
      context: m.model_properties?.context_size ?? 0,
      output: Number(mt.max) || 0,
      defaultOutput: Number(mt.default) || 0,
      toolCall: features.includes("tool-call") || features.includes("multi-tool-call"),
      reasoning: params.includes("reasoning_effort") || params.includes("thinking_level") || params.includes("enable_thinking"),
      params,
      reasoningEfforts: re.options ?? [],
      thinkingLevels: tl.options ?? [],
    }
  }
}
const snapshot = {
  capturedAt: new Date().toISOString(),
  source: "https://cloud.dify.ai/console/api/workspaces/current/models/model-types/llm",
  models,
}
if (write) {
  writeFileSync(new URL("./catalog-snapshot.json", import.meta.url), JSON.stringify(snapshot, null, 1) + "\n")
  console.log(`wrote probe/catalog-snapshot.json with ${Object.keys(models).length} models; run node scripts/build-catalog.mjs`)
} else {
  console.log(JSON.stringify(snapshot, null, 2))
}
