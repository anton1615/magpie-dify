import { describe, expect, test } from "bun:test"
import { createPlugin } from "../index.mjs"

const APP_ID = "app-1"
const COOKIE_NAMES = ["__Host-access_token", "__Host-refresh_token", "__Host-csrf_token"]

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}
function fakeJwt(payload) {
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.sig`
}
function freshToken(seconds = 3600) {
  return fakeJwt({ sub: "user-1", exp: Math.floor(Date.now() / 1000) + seconds })
}
function cookieJar({ access, refresh = "refresh-1", csrf = "csrf-1" } = {}) {
  return {
    "__Host-access_token": access ?? freshToken(),
    "__Host-refresh_token": refresh,
    "__Host-csrf_token": csrf,
  }
}
function authFor(cookies, metadata = { appId: APP_ID }) {
  return {
    type: "oauth",
    access: JSON.stringify({ cookies }),
    refresh: "",
    expires: 0,
    accountId: "user@example.com",
    name: "Test User",
    metadata,
  }
}
function sseResponse(events, { status = 200 } = {}) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n"
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } })
}
function messageEvents(text, usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }) {
  const mid = Math.floor(text.length / 2)
  const events = []
  if (mid > 0) events.push({ event: "message", answer: text.slice(0, mid) })
  if (mid < text.length) events.push({ event: "message", answer: text.slice(mid) })
  events.push({ event: "message_end", metadata: { usage } })
  return events
}
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
}
function refreshResponse(updates) {
  return {
    ok: true,
    status: 200,
    headers: {
      getSetCookie: () => Object.entries(updates).map(([name, value]) => `${name}=${value}; Path=/; Secure; HttpOnly`),
    },
    body: null,
    text: async () => "",
    json: async () => ({}),
  }
}
function pathOf(url) {
  return new URL(String(url)).pathname + new URL(String(url)).search
}
function parseSSE(text) {
  return text
    .split(/\n\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => block.replace(/^data:\s*/, ""))
    .filter(Boolean)
    .map((data) => (data === "[DONE]" ? "[DONE]" : JSON.parse(data)))
}
function makeFetch(routes) {
  const requests = []
  const fetchImpl = async (url, init = {}) => {
    const path = pathOf(url)
    const entry = {
      url: String(url),
      path,
      method: String(init.method ?? "GET").toUpperCase(),
      headers: init.headers ?? {},
      body: init.body,
      json: () => JSON.parse(init.body),
    }
    requests.push(entry)
    for (const route of routes) {
      if (route.method && route.method !== entry.method) continue
      if (route.match instanceof RegExp ? !route.match.test(path) : route.match !== path) continue
      return typeof route.reply === "function" ? route.reply(entry) : route.reply
    }
    return jsonResponse({ code: "not_found", message: `no mock route for ${entry.method} ${path}`, status: 404 }, 404)
  }
  return { fetchImpl, requests }
}
async function loadPlugin(routes, { client, auth = authFor(cookieJar()) } = {}) {
  const mock = makeFetch(routes)
  const plugin = createPlugin({ client, fetchImpl: mock.fetchImpl })
  const loader = await plugin.auth.loader(async () => auth)
  const call = (body) =>
    loader.fetch(
      new Request("https://dify.invalid/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    )
  return { plugin, loader, call, ...mock, auth }
}

describe("plugin configuration", () => {
  test("declares provider, 23 models and local fetch", async () => {
    const plugin = createPlugin({ client: undefined, fetchImpl: async () => {
      throw new Error("no network at setup")
    } })
    const cfg = { provider: {} }
    await plugin.config(cfg)
    expect(cfg.provider.dify.npm).toBe("@ai-sdk/openai-compatible")
    expect(cfg.provider.dify.api).toBe("https://dify.invalid/v1")
    expect(Object.keys(cfg.provider.dify.models).length).toBe(23)
    expect(cfg.provider.dify.models["gpt-6-luna"].tool_call).toBe(true)
    expect(cfg.provider.dify.models["gpt-6-luna"].variants.high).toEqual({ reasoningEffort: "high" })
    expect(cfg.provider.dify.models["gemini-3.5-flash-lite"].limit.context).toBe(1048576)
    expect(cfg.provider.dify.models["gemini-3.5-flash-lite"].attachment).toBe(false)
    expect(plugin.auth.provider).toBe("dify")
    expect(plugin.auth.single).toBe(false)
    expect(plugin.auth.methods[0].type).toBe("oauth")
  })

  test("cookie prompt validation rejects incomplete cookies", () => {
    const plugin = createPlugin({ fetchImpl: async () => jsonResponse({}) })
    const validate = plugin.auth.methods[0].prompts[0].validate
    const good = COOKIE_NAMES.map((name) => `${name}=value`).join("; ")
    expect(validate(good)).toBeUndefined()
    expect(validate("__Host-access_token=value")).toContain("__Host-refresh_token")
  })
})

describe("authorize", () => {
  test("parses cookies, reuses or creates the magpie app, and returns auth", async () => {
    const cookies = cookieJar()
    const jar = COOKIE_NAMES.map((name) => `#HttpOnly_cloud.dify.ai\tFALSE\t/\tTRUE\t2000000000\t${name}\t${cookies[name]}`).join("\n")
    const mock = makeFetch([
      { method: "GET", match: "/console/api/account/profile", reply: jsonResponse({ id: "u-1", email: "user@example.com", name: "Test User" }) },
      { method: "GET", match: "/console/api/apps?page=1&limit=100&mode=chat", reply: jsonResponse({ data: [], total: 0 }) },
      { method: "POST", match: "/console/api/apps", reply: (entry) => {
        expect(entry.json()).toEqual({
          name: "magpie-dify",
          description: "Magpie Dify bridge",
          mode: "chat",
          icon_type: "emoji",
          icon: "🤖",
          icon_background: "#FFEAD5",
        })
        return jsonResponse({ id: APP_ID, name: "magpie-dify", mode: "chat" }, 201)
      } },
    ])
    const plugin = createPlugin({ fetchImpl: mock.fetchImpl })
    const method = plugin.auth.methods[0]
    const started = await method.authorize({ cookies: jar })
    expect(typeof started.callback).toBe("function")
    const result = await started.callback(null, {})
    expect(result.type).toBe("success")
    expect(result.accountId).toBe("user@example.com")
    expect(result.name).toBe("Test User")
    expect(result.metadata).toEqual({ appId: APP_ID })
    expect(JSON.parse(result.access).cookies["__Host-csrf_token"]).toBe(cookies["__Host-csrf_token"])
    expect(JSON.parse(result.access).cookies["__Host-refresh_token"]).toBe(cookies["__Host-refresh_token"])
    expect(result.expires).toBeGreaterThan(Date.now())
    const profileCall = mock.requests.find((r) => r.path === "/console/api/account/profile")
    expect(profileCall.headers.cookie).toContain(`__Host-access_token=${cookies["__Host-access_token"]}`)
    expect(profileCall.headers["x-csrf-token"]).toBe(cookies["__Host-csrf_token"])
  })

  test("reuses an existing magpie-dify app", async () => {
    const cookies = cookieJar()
    const mock = makeFetch([
      { method: "GET", match: "/console/api/account/profile", reply: jsonResponse({ id: "u-1", email: "user@example.com", name: "Test User" }) },
      {
        method: "GET",
        match: "/console/api/apps?page=1&limit=100&mode=chat",
        reply: jsonResponse({ data: [{ id: "existing-app", name: "magpie-dify", mode: "chat" }] }),
      },
    ])
    const plugin = createPlugin({ fetchImpl: mock.fetchImpl })
    const started = await plugin.auth.methods[0].authorize({ cookies: JSON.stringify(cookies) })
    const result = await started.callback(null, {})
    expect(result.type).toBe("success")
    expect(result.metadata.appId).toBe("existing-app")
    expect(mock.requests.some((r) => r.method === "POST")).toBe(false)
  })

  test("returns failed result for invalid cookies or auth failure", async () => {
    const bad = createPlugin({ fetchImpl: async () => jsonResponse({}) })
    const started = await bad.auth.methods[0].authorize({ cookies: "nope" })
    const result = await started.callback(null, {})
    expect(result.type).toBe("failed")
    expect(result.error).toContain("缺少必要 cookie")

    const mock = makeFetch([
      { method: "GET", match: "/console/api/account/profile", reply: jsonResponse({ code: "unauthorized", message: "unauthorized", status: 401 }, 401) },
      { method: "POST", match: "/console/api/refresh-token", reply: jsonResponse({ code: "unauthorized", message: "bad refresh", status: 401 }, 401) },
    ])
    const plugin = createPlugin({ fetchImpl: mock.fetchImpl })
    const started2 = await plugin.auth.methods[0].authorize({ cookies: JSON.stringify(cookieJar()) })
    const result2 = await started2.callback(null, {})
    expect(result2.type).toBe("failed")
    expect(result2.error).toContain("過期")
  })
})

describe("chat completions", () => {
  test("non-streaming text call maps Dify SSE and usage", async () => {
    const auth = authFor(cookieJar())
    const { call, requests } = await loadPlugin(
      [
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: sseResponse(messageEvents("Hello world", { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 })),
        },
      ],
      { auth },
    )
    const response = await call({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Say hello" },
      ],
      temperature: 0.2,
      max_tokens: 50,
    })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.object).toBe("chat.completion")
    expect(body.model).toBe("gpt-4o-mini")
    expect(body.choices[0].message).toEqual({ role: "assistant", content: "Hello world" })
    expect(body.choices[0].finish_reason).toBe("stop")
    expect(body.usage).toEqual({ prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 })
    const sent = requests[0]
    const payload = sent.json()
    expect(payload.response_mode).toBe("streaming")
    expect(payload.query).toContain("[user]\nSay hello")
    expect(payload.model_config).toEqual({
      model: {
        provider: "langgenius/openai/openai",
        name: "gpt-4o-mini",
        mode: "chat",
        completion_params: { temperature: 0.2, max_tokens: 50 },
      },
      prompt_type: "simple",
      pre_prompt: "Be brief.",
    })
    expect(sent.headers["x-csrf-token"]).toBe("csrf-1")
    expect(sent.headers.cookie).toContain("__Host-access_token=")
  })

  test("streaming text call emits OpenAI SSE chunks", async () => {
    const auth = authFor(cookieJar())
    const { call } = await loadPlugin(
      [
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: sseResponse(messageEvents("Hello streaming world")),
        },
      ],
      { auth },
    )
    const response = await call({ model: "gpt-4.1", messages: [{ role: "user", content: "Hi" }], stream: true })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const frames = parseSSE(await response.text())
    expect(frames.at(-1)).toBe("[DONE]")
    const chunks = frames.slice(0, -1)
    expect(chunks[0].choices[0].delta).toEqual({ role: "assistant", content: "" })
    const text = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("")
    expect(text).toBe("Hello streaming world")
    const finish = chunks.find((c) => c.choices?.[0]?.finish_reason)
    expect(finish.choices[0].finish_reason).toBe("stop")
    const usageChunk = chunks.find((c) => c.usage)
    expect(usageChunk.choices).toEqual([])
    expect(usageChunk.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 })
  })

  test("pre-stream Dify SSE error becomes an HTTP error", async () => {
    const auth = authFor(cookieJar())
    const { call } = await loadPlugin(
      [
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: sseResponse([
            { event: "error", code: "completion_request_error", status: 400, message: "Incorrect API key provided" },
          ]),
        },
      ],
      { auth },
    )
    const response = await call({ model: "qwen3.7-plus", messages: [{ role: "user", content: "Hi" }], stream: true })
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error.type).toBe("completion_request_error")
    expect(body.error.message).toContain("Incorrect API key")
  })

  test("tool request uses strict wrapper schema and returns tool_calls", async () => {
    const auth = authFor(cookieJar())
    const toolTurn = JSON.stringify({
      type: "tool_calls",
      content: "",
      tool_calls: [{ id: "call_weather_1", name: "get_weather", arguments: '{"city":"Taipei"}' }],
    })
    const { call, requests } = await loadPlugin(
      [
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: sseResponse(messageEvents(toolTurn, { prompt_tokens: 114, completion_tokens: 20, total_tokens: 134 })),
        },
      ],
      { auth },
    )
    const response = await call({
      model: "gpt-6-luna",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "What is the weather in Taipei?" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Weather lookup",
            parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          },
        },
      ],
      tool_choice: "auto",
    })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.choices[0].finish_reason).toBe("tool_calls")
    expect(body.choices[0].message.content).toBeNull()
    expect(body.choices[0].message.tool_calls).toEqual([
      { id: "call_weather_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Taipei"}' } },
    ])
    expect(body.usage.total_tokens).toBe(134)
    const payload = requests[0].json()
    const params = payload.model_config.model.completion_params
    expect(params.response_format).toBe("json_schema")
    expect(JSON.parse(params.json_schema).name).toBe("dify_agent_turn")
    expect(payload.model_config.pre_prompt).toContain("get_weather")
    expect(payload.model_config.pre_prompt).toContain("Required JSON schema")
    expect(payload.query).toContain("What is the weather in Taipei?")
  })

  test("second tool turn includes tool result and returns text", async () => {
    const auth = authFor(cookieJar())
    const textTurn = JSON.stringify({ type: "text", content: "It is sunny in Taipei, 25C.", tool_calls: [] })
    const { call, requests } = await loadPlugin(
      [
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: sseResponse(messageEvents(textTurn)),
        },
      ],
      { auth },
    )
    const response = await call({
      model: "gpt-6-luna",
      messages: [
        { role: "user", content: "What is the weather in Taipei?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_weather_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Taipei"}' } }],
        },
        { role: "tool", tool_call_id: "call_weather_1", name: "get_weather", content: "sunny, 25C" },
      ],
      tools: [
        {
          type: "function",
          function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } },
        },
      ],
    })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.choices[0].finish_reason).toBe("stop")
    expect(body.choices[0].message.content).toBe("It is sunny in Taipei, 25C.")
    expect(body.choices[0].message.tool_calls).toBeUndefined()
    const payload = requests[0].json()
    expect(payload.query).toContain("[assistant tool calls]")
    expect(payload.query).toContain("[tool result name=get_weather id=call_weather_1]")
    expect(payload.query).toContain("sunny, 25C")
  })

  test("tool streaming buffers into tool_calls SSE chunks", async () => {
    const auth = authFor(cookieJar())
    const toolTurn = JSON.stringify({
      type: "tool_calls",
      content: "",
      tool_calls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"Taipei"}' }],
    })
    const { call } = await loadPlugin(
      [
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: sseResponse(messageEvents(toolTurn)),
        },
      ],
      { auth },
    )
    const response = await call({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "Weather?" }],
      tools: [
        {
          type: "function",
          function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } },
        },
      ],
      stream: true,
    })
    expect(response.status).toBe(200)
    const frames = parseSSE(await response.text())
    expect(frames[0].choices[0].delta).toEqual({ role: "assistant", content: "" })
    const callDelta = frames.find((f) => f.choices?.[0]?.delta?.tool_calls)
    expect(callDelta.choices[0].delta.tool_calls).toEqual([
      { index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Taipei"}' } },
    ])
    const finish = frames.find((f) => f.choices?.[0]?.finish_reason)
    expect(finish.choices[0].finish_reason).toBe("tool_calls")
    expect(frames.at(-1)).toBe("[DONE]")
  })

  test("tool_choice none disables the tool wrapper and uses plain streaming", async () => {
    const auth = authFor(cookieJar())
    const { call, requests } = await loadPlugin(
      [
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: sseResponse(messageEvents("Plain answer")),
        },
      ],
      { auth },
    )
    const response = await call({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "Hi" }],
      tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
      tool_choice: "none",
    })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.choices[0].message.content).toBe("Plain answer")
    const payload = requests[0].json()
    expect(payload.model_config.model.completion_params.response_format).toBeUndefined()
    expect(payload.model_config.model.completion_params.json_schema).toBeUndefined()
    expect(payload.model_config.pre_prompt).not.toContain("Available tools")
  })

  test("Gemini tool request uses json_schema + thinking_level without response_format", async () => {
    const auth = authFor(cookieJar())
    const toolTurn = JSON.stringify({ type: "text", content: "ok", tool_calls: [] })
    const { call, requests } = await loadPlugin(
      [
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: sseResponse(messageEvents(toolTurn)),
        },
      ],
      { auth },
    )
    const response = await call({
      model: "dify/gemini-3.5-flash-lite",
      messages: [{ role: "user", content: "Hi" }],
      tools: [{ type: "function", function: { name: "noop", parameters: { type: "object" } } }],
      max_tokens: 256,
      reasoning_effort: "medium",
    })
    expect(response.status).toBe(200)
    const payload = requests[0].json()
    expect(payload.model_config.model.name).toBe("gemini-3.5-flash-lite")
    expect(payload.model_config.model.provider).toBe("langgenius/gemini/google")
    const params = payload.model_config.model.completion_params
    expect(params.json_schema).toBeTruthy()
    expect(params.response_format).toBeUndefined()
    expect(params.max_output_tokens).toBe(256)
    expect(params.thinking_level).toBe("Medium")
  })

  test("unknown model and missing auth are rejected", async () => {
    const { call } = await loadPlugin([], { auth: authFor(cookieJar()) })
    const unknown = await call({ model: "no-such-model", messages: [{ role: "user", content: "Hi" }] })
    expect(unknown.status).toBe(404)
    expect((await unknown.json()).error.type).toBe("model_not_found")

    const mock = makeFetch([])
    const plugin = createPlugin({ fetchImpl: mock.fetchImpl })
    const loader = await plugin.auth.loader(async () => undefined)
    const response = await loader.fetch(
      new Request("https://dify.invalid/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "Hi" }] }),
      }),
    )
    expect(response.status).toBe(401)
    expect((await response.json()).error.type).toBe("authentication_error")
  })
})

describe("session refresh and persistence", () => {
  test("proactively refreshes expired access, persists rotated cookies, and uses new CSRF", async () => {
    const expired = cookieJar({ access: freshToken(-10), refresh: "refresh-old", csrf: "csrf-old" })
    const auth = authFor(expired)
    const newAccess = freshToken(3600)
    const saved = []
    const client = { auth: { set: async (arg) => { saved.push(arg); return { data: true } } } }
    const { call, requests } = await loadPlugin(
      [
        {
          method: "POST",
          match: "/console/api/refresh-token",
          reply: refreshResponse({
            "__Host-access_token": newAccess,
            "__Host-refresh_token": "refresh-new",
            "__Host-csrf_token": "csrf-new",
          }),
        },
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: sseResponse(messageEvents("Refreshed")),
        },
      ],
      { client, auth },
    )
    const response = await call({ model: "gpt-4o-mini", messages: [{ role: "user", content: "Hi" }] })
    expect(response.status).toBe(200)
    expect((await response.json()).choices[0].message.content).toBe("Refreshed")
    const refreshReq = requests.find((r) => r.path === "/console/api/refresh-token")
    expect(refreshReq).toBeTruthy()
    expect(refreshReq.headers["x-csrf-token"]).toBe("csrf-old")
    expect(refreshReq.headers.cookie).toContain("__Host-refresh_token=refresh-old")
    const chatReq = requests.find((r) => r.path.includes("/chat-messages"))
    expect(chatReq.headers.cookie).toContain("__Host-refresh_token=refresh-new")
    expect(chatReq.headers.cookie).toContain("__Host-csrf_token=csrf-new")
    expect(chatReq.headers["x-csrf-token"]).toBe("csrf-new")
    expect(saved.length).toBe(1)
    const body = saved[0].body
    expect(saved[0].path).toEqual({ id: "dify" })
    expect(body.type).toBe("oauth")
    expect(body.accountId).toBe("user@example.com")
    expect(body.name).toBe("Test User")
    expect(body.metadata).toEqual({ appId: APP_ID })
    expect(JSON.parse(body.access).cookies).toMatchObject({
      "__Host-access_token": newAccess,
      "__Host-refresh_token": "refresh-new",
      "__Host-csrf_token": "csrf-new",
    })
  })

  test("retries once after a 401 and rotates cookies", async () => {
    const auth = authFor(cookieJar({ access: freshToken(3600), refresh: "refresh-old", csrf: "csrf-old" }))
    let chatCount = 0
    const saved = []
    const client = { auth: { set: async (arg) => { saved.push(arg); return { data: true } } } }
    const { call, requests } = await loadPlugin(
      [
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: () => {
            chatCount += 1
            if (chatCount === 1) return jsonResponse({ code: "unauthorized", message: "unauthorized", status: 401 }, 401)
            return sseResponse(messageEvents("after refresh"))
          },
        },
        {
          method: "POST",
          match: "/console/api/refresh-token",
          reply: refreshResponse({
            "__Host-access_token": freshToken(3600),
            "__Host-refresh_token": "refresh-2",
            "__Host-csrf_token": "csrf-2",
          }),
        },
      ],
      { client, auth },
    )
    const response = await call({ model: "gpt-4o-mini", messages: [{ role: "user", content: "Hi" }] })
    expect(response.status).toBe(200)
    expect((await response.json()).choices[0].message.content).toBe("after refresh")
    expect(chatCount).toBe(2)
    expect(requests.filter((r) => r.path === "/console/api/refresh-token").length).toBe(1)
    expect(saved.length).toBe(1)
    expect(chatCount).toBe(2)
  })

  test("concurrent requests on an expired token share one refresh", async () => {
    const auth = authFor(cookieJar({ access: freshToken(-10), refresh: "refresh-old", csrf: "csrf-old" }))
    let refreshCount = 0
    const { call } = await loadPlugin(
      [
        {
          method: "POST",
          match: "/console/api/refresh-token",
          reply: async () => {
            refreshCount += 1
            await new Promise((r) => setTimeout(r, 10))
            return refreshResponse({
              "__Host-access_token": freshToken(3600),
              "__Host-refresh_token": "refresh-shared",
              "__Host-csrf_token": "csrf-shared",
            })
          },
        },
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: () => sseResponse(messageEvents("shared")),
        },
      ],
      { auth },
    )
    const [a, b] = await Promise.all([
      call({ model: "gpt-4o-mini", messages: [{ role: "user", content: "A" }] }),
      call({ model: "gpt-4o-mini", messages: [{ role: "user", content: "B" }] }),
    ])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(refreshCount).toBe(1)
  })

  test("refresh failure returns 401 and marks sign-in expired", async () => {
    const auth = authFor(cookieJar({ access: freshToken(-10), refresh: "refresh-old", csrf: "csrf-old" }))
    const { call } = await loadPlugin(
      [
        {
          method: "POST",
          match: "/console/api/refresh-token",
          reply: jsonResponse({ code: "unauthorized", message: "refresh expired", status: 401 }, 401),
        },
      ],
      { auth },
    )
    const response = await call({ model: "gpt-4o-mini", messages: [{ role: "user", content: "Hi" }] })
    expect(response.status).toBe(401)
    expect((await response.json()).error.type).toBe("dify_signed_out")
  })

  test("deleted app is recreated once on 404", async () => {
    const auth = authFor(cookieJar())
    let chatCount = 0
    const { call, requests } = await loadPlugin(
      [
        {
          method: "POST",
          match: `/console/api/apps/${APP_ID}/chat-messages`,
          reply: () => {
            chatCount += 1
            if (chatCount === 1) return jsonResponse({ code: "not_found", message: "app not found", status: 404 }, 404)
            return sseResponse(messageEvents("recreated"))
          },
        },
        {
          method: "POST",
          match: `/console/api/apps/app-2/chat-messages`,
          reply: sseResponse(messageEvents("recreated")),
        },
        {
          method: "GET",
          match: "/console/api/apps?page=1&limit=100&mode=chat",
          reply: jsonResponse({ data: [{ id: "app-2", name: "magpie-dify", mode: "chat" }] }),
        },
      ],
      { auth },
    )
    const response = await call({ model: "gpt-4o-mini", messages: [{ role: "user", content: "Hi" }] })
    expect(response.status).toBe(200)
    expect((await response.json()).choices[0].message.content).toBe("recreated")
    expect(requests.some((r) => r.method === "GET" && r.path.startsWith("/console/api/apps?"))).toBe(true)
  })
})

describe("usage", () => {
  test("reports trial credits, app runs and API requests as a balance card", async () => {
    const auth = authFor(cookieJar())
    const mock = makeFetch([
      {
        method: "GET",
        match: "/console/api/workspaces/current/model-providers/credits",
        reply: jsonResponse({
          pool_type: "trial",
          quota_limit: 200,
          quota_used: 35,
          remaining_credits: 165,
          is_unlimited: false,
          is_exhausted: false,
          next_credit_reset_date: 0,
        }),
      },
      {
        method: "GET",
        match: "/console/api/features",
        reply: jsonResponse({
          app_runs: { usage: 27, limit: 500, reset_date: 1798761600 },
          api_rate_limit: { usage: 27, limit: 5000, reset_date: 1798675200 },
        }),
      },
    ])
    const plugin = createPlugin({ fetchImpl: mock.fetchImpl })
    const usage = await plugin.auth.usage(async () => auth)
    expect(usage.kind).toBe("balance")
    expect(usage.plan).toBe("Sandbox trial")
    expect(usage.user).toBe("Test User")
    expect(usage.windows[0]).toEqual({
      name: "Trial credits",
      amount: 35,
      limit: 200,
      unit: "credits",
      display: "165 / 200 credits left (one-time, no reset)",
    })
    expect(usage.windows[1]).toEqual({
      name: "App runs",
      amount: 27,
      limit: 500,
      unit: "runs",
      display: "27 / 500 runs this period",
    })
    expect(usage.windows[2]).toMatchObject({ name: "API requests", amount: 27, limit: 5000, aside: true })
  })

  test("returns signIn expired when session cannot refresh", async () => {
    const auth = authFor(cookieJar({ access: freshToken(-10), refresh: "old", csrf: "old" }))
    const mock = makeFetch([
      {
        method: "POST",
        match: "/console/api/refresh-token",
        reply: jsonResponse({ code: "unauthorized", message: "expired", status: 401 }, 401),
      },
    ])
    const plugin = createPlugin({ fetchImpl: mock.fetchImpl })
    const usage = await plugin.auth.usage(async () => auth)
    expect(usage.signIn).toBe("expired")
    expect(usage.windows).toEqual([])
    expect(usage.error).toContain("過期")
  })

  test("returns error for missing auth", async () => {
    const plugin = createPlugin({ fetchImpl: async () => jsonResponse({}) })
    const usage = await plugin.auth.usage(async () => undefined)
    expect(usage.error).toContain("尚未登入")
    expect(usage.windows).toEqual([])
  })
})
