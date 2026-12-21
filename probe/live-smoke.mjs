#!/usr/bin/env bun
// Live acceptance smoke test for magpie-dify against cloud.dify.ai.
//
// It spends a few real Dify credits (4 LLM calls) and rotates the session
// cookies once. Cookies are read from DIFY_COOKIE_FILE (raw Cookie header) or
// DIFY_COOKIES, and the rotated auth record is written only to
// DIFY_STATE_FILE (default /tmp/magpie-dify-state.json, mode 0600). Secrets
// are never printed.
//
// Usage:
//   DIFY_COOKIE_FILE=/tmp/dify_cookie_refreshed.txt \
//   DIFY_STATE_FILE=/tmp/magpie-dify-state.json \
//   bun probe/live-smoke.mjs
import { readFileSync, writeFileSync } from "node:fs"
import { createPlugin } from "../index.mjs"
import { createConsoleClient } from "../src/dify.mjs"
import { parseCookieInput, cookieHeader } from "../src/cookies.mjs"

const cookieFile = process.env.DIFY_COOKIE_FILE
const cookieText = process.env.DIFY_COOKIES || (cookieFile ? readFileSync(cookieFile, "utf8") : "")
if (!cookieText.trim()) {
  console.error("Set DIFY_COOKIE_FILE or DIFY_COOKIES")
  process.exit(2)
}
const stateFile = process.env.DIFY_STATE_FILE || "/tmp/magpie-dify-state.json"
const parsed = parseCookieInput(cookieText)
if (parsed.error) {
  console.error(parsed.error)
  process.exit(2)
}

function parseSSE(text) {
  const frames = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (!data) continue
    frames.push(data === "[DONE]" ? "[DONE]" : JSON.parse(data))
  }
  return frames
}

function writeState(auth) {
  writeFileSync(stateFile, JSON.stringify(auth, null, 2), { mode: 0o600 })
}

let savedAuth = null
const client = {
  auth: {
    async set(arg) {
      if (arg?.body) {
        savedAuth = arg.body
        writeState(savedAuth)
      }
      return { data: true }
    },
  },
}

const report = { ok: true, checks: [], creditsBefore: null, creditsAfter: null }

function record(name, details) {
  report.checks.push({ name, ...details })
}

try {
  const plugin = createPlugin({ client, fetchImpl: globalThis.fetch })

  // 1. Live authorize: parses cookies, reads profile, finds/creates app.
  const started = await plugin.auth.methods[0].authorize({ cookies: cookieHeader(parsed.cookies) })
  const authResult = await started.callback(null, {})
  if (authResult.type !== "success") throw new Error(`authorize failed: ${authResult.error}`)
  record("authorize", {
    accountIdPresent: Boolean(authResult.accountId),
    appIdPresent: Boolean(authResult.metadata?.appId),
    expiresInSeconds: Math.round((authResult.expires - Date.now()) / 1000),
  })
  let auth = {
    type: "oauth",
    access: authResult.access,
    refresh: "",
    expires: authResult.expires,
    accountId: authResult.accountId,
    name: authResult.name,
    metadata: authResult.metadata,
  }

  // 2. Force one real refresh-token rotation and verify the plugin parses
  //    Set-Cookie and persists the rotated session through client.auth.set.
  const consoleClient = createConsoleClient({ client, fetchImpl: globalThis.fetch })
  const state = consoleClient.stateFor(auth)
  await consoleClient.refresh(state)
  if (!savedAuth) throw new Error("refresh did not call client.auth.set")
  const beforeCookies = parsed.cookies
  const afterCookies = JSON.parse(savedAuth.access).cookies
  record("refresh", {
    accessRotated: beforeCookies["__Host-access_token"] !== afterCookies["__Host-access_token"],
    refreshRotated: beforeCookies["__Host-refresh_token"] !== afterCookies["__Host-refresh_token"],
    csrfRotated: beforeCookies["__Host-csrf_token"] !== afterCookies["__Host-csrf_token"],
    metadataPreserved: savedAuth.metadata?.appId === auth.metadata.appId,
    accountIdPreserved: savedAuth.accountId === auth.accountId,
  })
  auth = savedAuth
  const latest = () => savedAuth || auth

  // 3. Usage hook: credits + app runs + API requests.
  const usageBefore = await plugin.auth.usage(async () => latest())
  report.creditsBefore = usageBefore.windows?.find((w) => w.name === "Trial credits")?.display ?? null
  record("usage", {
    kind: usageBefore.kind,
    plan: usageBefore.plan,
    windows: (usageBefore.windows ?? []).map((w) => ({ name: w.name, display: w.display })),
    error: usageBefore.error ?? null,
  })

  // 4. OpenAI-compatible requests through the plugin loader.
  const loader = await plugin.auth.loader(async () => latest())
  const call = async (body) => {
    const response = await loader.fetch(
      new Request("https://dify.invalid/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    )
    return response
  }

  // 4a. Non-stream text (gpt-4o-mini, 1 credit).
  {
    const response = await call({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: "Answer with one word." },
        { role: "user", content: "Say pong" },
      ],
      max_tokens: 20,
      temperature: 0,
    })
    const text = await response.text()
    const body = response.ok ? JSON.parse(text) : { error: text }
    record("chat-nonstream", {
      status: response.status,
      content: body.choices?.[0]?.message?.content ?? null,
      finishReason: body.choices?.[0]?.finish_reason ?? null,
      usage: body.usage ?? null,
      error: response.ok ? null : body.error,
    })
    if (!response.ok) throw new Error(`chat-nonstream HTTP ${response.status}`)
  }

  // 4b. Tool call turn 1 (gpt-6-luna, 1 credit).
  const tools = [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Get current weather for a city.",
        parameters: {
          type: "object",
          properties: { city: { type: "string", description: "City name" } },
          required: ["city"],
          additionalProperties: false,
        },
      },
    },
  ]
  let toolCalls = []
  {
    const response = await call({
      model: "gpt-6-luna",
      messages: [{ role: "user", content: "What is the weather in Taipei? Use the get_weather tool." }],
      tools,
      tool_choice: "auto",
    })
    const body = await response.json()
    toolCalls = body.choices?.[0]?.message?.tool_calls ?? []
    record("tool-turn-1", {
      status: response.status,
      finishReason: body.choices?.[0]?.finish_reason ?? null,
      content: body.choices?.[0]?.message?.content ?? null,
      toolCalls: toolCalls.map((t) => ({ id: t.id, name: t.function?.name, arguments: t.function?.arguments })),
      usage: body.usage ?? null,
    })
    if (!response.ok || toolCalls.length === 0) throw new Error("tool turn 1 did not return tool_calls")
  }

  // 4c. Tool result turn 2 (gpt-6-luna, 1 credit).
  {
    const first = toolCalls[0]
    const response = await call({
      model: "gpt-6-luna",
      messages: [
        { role: "user", content: "What is the weather in Taipei? Use the get_weather tool." },
        { role: "assistant", content: null, tool_calls: toolCalls },
        {
          role: "tool",
          tool_call_id: first.id,
          name: first.function.name,
          content: JSON.stringify({ city: "Taipei", temperature_c: 25, condition: "sunny" }),
        },
      ],
      tools,
    })
    const body = await response.json()
    const message = body.choices?.[0]?.message
    record("tool-turn-2", {
      status: response.status,
      finishReason: body.choices?.[0]?.finish_reason ?? null,
      content: message?.content ?? null,
      toolCalls: message?.tool_calls ?? [],
      usage: body.usage ?? null,
    })
    if (!response.ok) throw new Error("tool turn 2 failed")
    if (body.choices?.[0]?.finish_reason !== "stop" || !message?.content) {
      throw new Error("tool turn 2 did not return a final text answer")
    }
  }

  // 4d. Streaming text with Gemini (1 credit).
  {
    const response = await call({
      model: "gemini-3.5-flash-lite",
      messages: [{ role: "user", content: "Count from 1 to 3, separated by spaces." }],
      stream: true,
    })
    const text = await response.text()
    const frames = response.ok ? parseSSE(text) : []
    const content = frames
      .filter((f) => f !== "[DONE]")
      .map((f) => f.choices?.[0]?.delta?.content ?? "")
      .join("")
    const usage = frames.find((f) => f !== "[DONE]" && f.usage)?.usage ?? null
    const finish = frames.find((f) => f !== "[DONE]" && f.choices?.[0]?.finish_reason)?.choices?.[0]?.finish_reason ?? null
    record("chat-stream", {
      status: response.status,
      content,
      finishReason: finish,
      usage,
      doneFrame: frames.at(-1) === "[DONE]",
      frames: frames.length,
      error: response.ok ? null : text.slice(0, 500),
    })
    if (!response.ok) throw new Error(`chat-stream HTTP ${response.status}`)
  }

  const usageAfter = await plugin.auth.usage(async () => latest())
  report.creditsAfter = usageAfter.windows?.find((w) => w.name === "Trial credits")?.display ?? null
} catch (error) {
  report.ok = false
  report.error = String(error?.message ?? error)
}

writeFileSync(stateFile, JSON.stringify(savedAuth ?? null, null, 2), { mode: 0o600 })
console.log(JSON.stringify(report, null, 2))
process.exit(report.ok ? 0 : 1)
