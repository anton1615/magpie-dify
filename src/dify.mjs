// Dify Cloud Console client used by the magpie plugin.
// The console debug API accepts per-request model_config overrides, which is
// what lets us expose all workspace models without baking one app config.
import {
  accessExpiresAt,
  applyCookieUpdates,
  cookieHeader,
  parseAuthCookies,
  readSetCookies,
} from "./cookies.mjs"

export const CLOUD_BASE = "https://cloud.dify.ai"
export const DEFAULT_APP_NAME = "magpie-dify"
export const REFRESH_LEAD_MS = 5 * 60 * 1000

export class DifyError extends Error {
  constructor(message, { status = 500, code = "dify_error", signIn = false, body = null } = {}) {
    super(message)
    this.name = "DifyError"
    this.status = status
    this.code = code
    this.signIn = Boolean(signIn)
    this.body = body
  }
}

export function conciseMessage(raw, limit = 1200) {
  const text = typeof raw === "string" ? raw.trim() : raw == null ? "" : JSON.stringify(raw)
  if (!text) return ""
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed === "string") return conciseMessage(parsed, limit)
    if (parsed && typeof parsed === "object") {
      const inner = parsed.message ?? parsed.error ?? parsed.detail
      if (typeof inner === "string" && inner.trim()) return conciseMessage(inner, limit)
      const trace = parsed.args?.traceback ?? parsed.traceback
      if (typeof trace === "string") {
        const lines = trace.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
        const last = lines[lines.length - 1] ?? trace
        return last.length > limit ? last.slice(0, limit) + "…" : last
      }
    }
  } catch {}
  return text.length > limit ? text.slice(0, limit) + "…" : text
}

export function httpError(status, bodyText) {
  let payload = null
  try {
    payload = JSON.parse(bodyText)
  } catch {}
  const message =
    conciseMessage(payload?.message ?? payload?.error ?? bodyText ?? "") ||
    `Dify Console API HTTP ${status}`
  const code = payload?.code || (status === 401 ? "unauthorized" : `http_${status}`)
  return new DifyError(message, {
    status: Number(payload?.status) || status,
    code,
    signIn: status === 401 || (payload?.status === 401 && status === 401),
    body: payload,
  })
}

export function sseEventError(event) {
  const rawStatus = Number(event?.status) || 502
  const code = String(event?.code ?? "dify_stream_error")
  const message = conciseMessage(event?.message ?? "") || code
  const quota = /quota|credit|exhaust|insufficient|limit/i.test(message) || /quota/i.test(code)
  if (rawStatus === 429 || quota) {
    return new DifyError(message, { status: 429, code: quota ? "quota_exceeded" : "rate_limit_error", signIn: false })
  }
  if (rawStatus >= 400 && rawStatus < 500) {
    // Provider-side auth/param failures are upstream faults, not a Dify
    // session expiry; keep 401/403 from marking the magic account signed out.
    const status = rawStatus === 401 || rawStatus === 403 ? 400 : rawStatus
    return new DifyError(message, { status, code, signIn: false })
  }
  return new DifyError(message, { status: 502, code, signIn: false })
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return null
  const prompt = Number(raw.prompt_tokens)
  const completion = Number(raw.completion_tokens)
  const total = Number(raw.total_tokens)
  if (!Number.isFinite(prompt) && !Number.isFinite(completion) && !Number.isFinite(total)) return null
  const p = Number.isFinite(prompt) ? prompt : 0
  const c = Number.isFinite(completion) ? completion : 0
  return { prompt_tokens: p, completion_tokens: c, total_tokens: Number.isFinite(total) ? total : p + c }
}

export function estimateUsage(promptTokens, text) {
  const prompt = Math.max(0, Math.ceil(Number(promptTokens) || 0))
  const completion = Math.max(0, Math.ceil(String(text ?? "").length / 3))
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

async function* sseEvents(response) {
  const body = response.body
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "")
        buffer = buffer.slice(index + 1)
        if (!line.startsWith("data:")) continue
        const data = line.slice(5).trimStart()
        if (!data || data === "[DONE]") continue
        try {
          const event = JSON.parse(data)
          if (event && typeof event === "object") yield event
        } catch {}
      }
    }
    const tail = (buffer + decoder.decode()).trim()
    if (tail.startsWith("data:")) {
      const data = tail.slice(5).trimStart()
      if (data && data !== "[DONE]") {
        try {
          const event = JSON.parse(data)
          if (event && typeof event === "object") yield event
        } catch {}
      }
    }
  } finally {
    reader.releaseLock?.()
  }
}

function combineSignals(signal, timeoutMs) {
  if (!signal && !timeoutMs) return undefined
  const timeout = timeoutMs ? AbortSignal.timeout(timeoutMs) : null
  if (signal && timeout) return AbortSignal.any([signal, timeout])
  return signal ?? timeout
}

export function createConsoleClient({
  client,
  fetchImpl = globalThis.fetch,
  baseUrl = CLOUD_BASE,
  appName = DEFAULT_APP_NAME,
  refreshLeadMs = REFRESH_LEAD_MS,
  apiTimeoutMs = 25_000,
  chatTimeoutMs = 10 * 60_000,
} = {}) {
  const states = new Map()

  const stateKey = (auth, cookies) => {
    const id = auth?.accountId || auth?.metadata?.accountId
    if (id) return `acct:${id}`
    return `token:${cookies?.["__Host-refresh_token"] || cookies?.["__Host-access_token"] || ""}`
  }

  function saveState(state) {
    const set = client?.auth?.set
    if (typeof set !== "function" || state.persist === false) return Promise.resolve()
    const body = {
      type: "oauth",
      access: state.authAccess,
      refresh: "",
      expires: state.expiresAt || 0,
      accountId: state.accountId,
      name: state.name,
      metadata: { ...(state.metadata ?? {}), appId: state.appId || state.metadata?.appId },
    }
    return Promise.resolve()
      .then(() => set({ path: { id: "dify" }, body }))
      .then((result) => {
        if (result?.error) throw result.error
      })
      .catch((error) => {
        // Keep serving with the rotated cookies in memory, but leave a trace:
        // a restart before a successful save would use the rotated-away token.
        console.error(`dify: failed to persist rotated cookies: ${error?.message ?? error}`)
      })
  }

  function stateFor(auth, { persist = true } = {}) {
    const cookies = parseAuthCookies(auth)
    if (!cookies) throw new DifyError("Dify cookies 無效，請重新登入。", { status: 401, code: "dify_signed_out", signIn: true })
    const key = stateKey(auth, cookies)
    let state = states.get(key)
    const externalAccess = auth?.access || auth?.key || ""
    if (state) {
      if (externalAccess && externalAccess !== state.authAccess && externalAccess !== state.writtenAccess) {
        // A new login replaced the stored auth while the process kept running.
        state = null
      }
    }
    if (!state) {
      state = {
        key,
        cookies,
        authAccess: externalAccess,
        writtenAccess: "",
        expiresAt: accessExpiresAt(cookies),
        accountId: auth?.accountId || auth?.metadata?.accountId || "",
        name: auth?.name || auth?.accountId || "",
        metadata: { ...(auth?.metadata ?? {}) },
        appId: auth?.metadata?.appId || "",
        persist: persist !== false,
        version: 0,
        refreshing: null,
      }
      states.set(key, state)
    } else {
      if (persist !== false) state.persist = true
      if (auth?.name) state.name = auth.name
      if (auth?.accountId) state.accountId = auth.accountId
      state.metadata = { ...(auth?.metadata ?? {}), ...(state.metadata ?? {}) }
      if (auth?.metadata?.appId) state.appId = auth.metadata.appId
    }
    return state
  }

  async function refresh(state) {
    if (state.refreshing) return state.refreshing
    state.refreshing = (async () => {
      const refreshToken = state.cookies["__Host-refresh_token"]
      if (!refreshToken) {
        throw new DifyError("Dify cookies 缺少 refresh token，請重新登入。", {
          status: 401,
          code: "dify_signed_out",
          signIn: true,
        })
      }
      const headers = {
        accept: "application/json",
        cookie: cookieHeader(state.cookies),
        "x-csrf-token": state.cookies["__Host-csrf_token"] || "",
      }
      let response
      try {
        response = await fetchImpl(`${baseUrl}/console/api/refresh-token`, {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(apiTimeoutMs),
        })
      } catch (error) {
        throw new DifyError(`Dify token 刷新失敗：${error?.message ?? error}`, {
          status: 502,
          code: "refresh_failed",
        })
      }
      if (!response.ok) {
        const text = await response.text().catch(() => "")
        const error = httpError(response.status, text)
        if (response.status === 401 || response.status === 403) {
          throw new DifyError("Dify 登入已過期，請重新匯入 cookies。", {
            status: 401,
            code: "dify_signed_out",
            signIn: true,
          })
        }
        throw error
      }
      await response.body?.cancel?.().catch?.(() => {})
      const rotated = readSetCookies(response.headers)
      if (!rotated.updates["__Host-access_token"] && Object.keys(rotated.updates).length === 0) {
        throw new DifyError("Dify token 刷新回應沒有 Set-Cookie，請重新登入。", {
          status: 401,
          code: "dify_signed_out",
          signIn: true,
        })
      }
      state.cookies = applyCookieUpdates(state.cookies, rotated)
      state.version += 1
      state.expiresAt = accessExpiresAt(state.cookies) || 0
      state.authAccess = JSON.stringify({ cookies: state.cookies })
      state.writtenAccess = state.authAccess
      await saveState(state)
      return state
    })().finally(() => {
      state.refreshing = null
    })
    return state.refreshing
  }

  async function request(state, path, { method = "GET", body, headers = {}, signal, retry = true, timeoutMs = apiTimeoutMs } = {}) {
    if (state.expiresAt && Date.now() >= state.expiresAt - refreshLeadMs) {
      try {
        await refresh(state)
      } catch (error) {
        // If the current access token has not expired yet, a transient
        // refresh failure should not kill the request.
        if (error?.signIn || Date.now() >= state.expiresAt) throw error
      }
    }
    const version = state.version
    const finalHeaders = {
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
      cookie: cookieHeader(state.cookies),
      "x-csrf-token": state.cookies["__Host-csrf_token"] || "",
    }
    let response
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: finalHeaders,
        body,
        signal: combineSignals(signal, timeoutMs),
      })
    } catch (error) {
      if (error?.name === "AbortError" || error?.name === "TimeoutError") throw error
      throw new DifyError(`連線 Dify 失敗：${error?.message ?? error}`, { status: 502, code: "dify_network" })
    }
    if (response.status === 401 && retry) {
      await response.body?.cancel?.().catch?.(() => {})
      if (state.version === version) await refresh(state)
      return request(state, path, { method, body, headers, signal, retry: false, timeoutMs })
    }
    return response
  }

  async function ensureApp(state, { signal, rediscover = false } = {}) {
    if (state.appId && !rediscover) return state.appId
    const listResponse = await request(state, "/console/api/apps?page=1&limit=100&mode=chat", { signal })
    if (!listResponse.ok) {
      const text = await listResponse.text().catch(() => "")
      throw httpError(listResponse.status, text)
    }
    const list = await listResponse.json().catch(() => ({}))
    let app = (list.data ?? []).find((item) => item?.name === appName)
    if (!app) {
      const createResponse = await request(state, "/console/api/apps", {
        method: "POST",
        body: JSON.stringify({
          name: appName,
          description: "Magpie Dify bridge",
          mode: "chat",
          icon_type: "emoji",
          icon: "🤖",
          icon_background: "#FFEAD5",
        }),
        signal,
      })
      if (!createResponse.ok) {
        const text = await createResponse.text().catch(() => "")
        throw httpError(createResponse.status, text)
      }
      app = await createResponse.json().catch(() => ({}))
    }
    const appId = app?.id || app?.app_id
    if (!appId) throw new DifyError("Dify 沒有回傳 app id。", { status: 502, code: "dify_no_app" })
    state.appId = String(appId)
    state.metadata = { ...(state.metadata ?? {}), appId: state.appId }
    await saveState(state)
    return state.appId
  }

  async function chatOnce(state, payload, { signal, onDelta, onReady, timeoutMs = chatTimeoutMs } = {}) {
    const appId = await ensureApp(state, { signal })
    const response = await request(state, `/console/api/apps/${appId}/chat-messages`, {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { accept: "text/event-stream", "content-type": "application/json" },
      signal,
      timeoutMs,
    })
    if (!response.ok) {
      const text = await response.text().catch(() => "")
      throw httpError(response.status, text)
    }
    const contentType = response.headers?.get?.("content-type") ?? ""
    if (contentType.includes("application/json")) {
      const data = await response.json().catch(() => ({}))
      if (data?.event === "error") throw sseEventError(data)
      const text = String(data?.answer ?? "")
      onReady?.()
      if (text) onDelta?.(text)
      return {
        text,
        usage: normalizeUsage(data?.metadata?.usage),
        finishReason: data?.metadata?.finish_reason || null,
      }
    }
    let text = ""
    let usage = null
    let finishReason = null
    let readyCalled = false
    const markReady = () => {
      if (!readyCalled) {
        readyCalled = true
        onReady?.()
      }
    }
    for await (const event of sseEvents(response)) {
      if (event.event === "error") throw sseEventError(event)
      markReady()
      if (event.event === "message") {
        const answer = typeof event.answer === "string" ? event.answer : ""
        if (answer) {
          text += answer
          onDelta?.(answer)
        }
      } else if (event.event === "message_end") {
        usage = normalizeUsage(event.metadata?.usage)
        finishReason = event.metadata?.finish_reason || null
      } else if (event.event === "message_replace") {
        // Moderation replacement carries the full answer; accumulate only if
        // nothing streamed yet, otherwise keep the streamed text.
        if (!text && typeof event.answer === "string") {
          text = event.answer
          onDelta?.(event.answer)
        }
      }
    }
    markReady()
    return { text, usage, finishReason }
  }

  async function chat(state, payload, options = {}) {
    await ensureApp(state, { signal: options.signal })
    try {
      return await chatOnce(state, payload, options)
    } catch (error) {
      // App deleted while the account stayed signed in: find/create it again once.
      if (error?.status === 404 && !options.__appRetried) {
        state.appId = ""
        await ensureApp(state, { signal: options.signal, rediscover: true })
        return chatOnce(state, payload, options)
      }
      throw error
    }
  }

  async function profile(state, { signal } = {}) {
    const response = await request(state, "/console/api/account/profile", { signal })
    if (!response.ok) {
      const text = await response.text().catch(() => "")
      throw httpError(response.status, text)
    }
    return response.json()
  }

  async function credits(state, { signal } = {}) {
    const response = await request(state, "/console/api/workspaces/current/model-providers/credits", { signal })
    if (!response.ok) {
      const text = await response.text().catch(() => "")
      throw httpError(response.status, text)
    }
    return response.json()
  }

  async function features(state, { signal } = {}) {
    const response = await request(state, "/console/api/features", { signal })
    if (!response.ok) return null
    return response.json().catch(() => null)
  }

  return { states, stateFor, refresh, request, ensureApp, chat, profile, credits, features, saveState }
}
