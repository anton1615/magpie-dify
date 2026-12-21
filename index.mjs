// Dify Cloud (cloud.dify.ai) as a magpie provider plugin.
//
// Dify has no caller-supplied-tools OpenAI endpoint: the Service API accepts
// only {query, inputs, conversation_id} and the Console debug chat accepts a
// per-request model_config override (model, pre_prompt, completion_params).
// This plugin uses the Console debug endpoint so one signed-in Dify account
// exposes all workspace models at once; tools are emulated by prompting for a
// strict JSON wrapper and translating it back into OpenAI tool_calls.
import { randomUUID } from "node:crypto"
import { BASE, CATALOG, ID, NAME, NPM, SNAPSHOT_AT, modelRows } from "./src/catalog.mjs"
import { accessExpiresAt, parseCookieInput } from "./src/cookies.mjs"
import { createConsoleClient, estimateUsage } from "./src/dify.mjs"
import { bufferedSse, completion, streamResponse } from "./src/openai.mjs"
import {
  buildCompletionParams,
  buildToolPrompt,
  flattenMessages,
  normalizeToolChoice,
  normalizeTools,
  parseToolTurn,
  toolWrapperSchema,
  toolsEnabled,
} from "./src/prompt.mjs"

const json = (status, message, type) =>
  new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "content-type": "application/json" },
  })

const newId = () => randomUUID()
const chatId = () => "chatcmpl-" + randomUUID().replace(/-/g, "").slice(0, 24)

export function createPlugin({ client, fetchImpl = globalThis.fetch, baseUrl, appName, refreshLeadMs } = {}) {
  const consoleClient = createConsoleClient({ client, fetchImpl, baseUrl, appName, refreshLeadMs })
  const rows = modelRows()

  function failed(error) {
    if (error?.name === "AbortError" || error?.name === "TimeoutError") throw error
    const status = Number(error?.status) || 502
    return json(status, String(error?.message ?? error), error?.code || "dify_error")
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const provider = cfg.provider[ID] ?? {}
      provider.name ??= NAME
      provider.npm ??= NPM
      provider.api ??= BASE
      provider.models = { ...rows, ...(provider.models ?? {}) }
      cfg.provider[ID] = provider
    },

    provider: {
      id: ID,
      async models(provider) {
        return provider?.models ?? modelRows()
      },
    },

    auth: {
      provider: ID,
      single: false,
      maxConcurrency: 1,
      methods: [
        {
          type: "oauth",
          label: "貼上 cloud.dify.ai 的 Cookies（cookies.txt / Cookie 標頭 / JSON）",
          prompts: [
            {
              type: "text",
              key: "cookies",
              message:
                "cloud.dify.ai cookies（Netscape cookies.txt、Cookie 標頭或 JSON；需要 __Host-access_token、__Host-refresh_token、__Host-csrf_token）",
              placeholder:
                "# Netscape HTTP Cookie File ... 或 __Host-access_token=...; __Host-refresh_token=...; __Host-csrf_token=...",
              validate: (value) => parseCookieInput(value).error,
            },
          ],
          authorize: async (inputs) => ({
            url: "",
            method: "auto",
            instructions: "正在驗證 Dify cookies 並準備 magpie 用的 app（不會消耗 AI credits）…",
            callback: async (_code, options = {}) => {
              const parsed = parseCookieInput(inputs?.cookies)
              if (parsed.error) return { type: "failed", error: parsed.error }
              const cookies = parsed.cookies
              const auth = {
                type: "oauth",
                access: JSON.stringify({ cookies }),
                refresh: "",
                expires: accessExpiresAt(cookies),
                accountId: "",
                name: "",
                metadata: {},
              }
              try {
                // persist=false: the host saves the returned auth; do not write
                // a half-created account through client.auth.set mid sign-in.
                const state = consoleClient.stateFor(auth, { persist: false })
                const signal = options?.signal
                const profile = await consoleClient.profile(state, { signal })
                const appId = await consoleClient.ensureApp(state, { signal })
                const accountId = profile?.email || (profile?.id ? `dify:${profile.id}` : "dify-account")
                const name = profile?.name || profile?.email || accountId
                state.accountId = accountId
                state.name = name
                state.metadata = { ...(state.metadata ?? {}), appId }
                const access = JSON.stringify({ cookies: state.cookies })
                state.authAccess = access
                return {
                  type: "success",
                  access,
                  refresh: "",
                  expires: state.expiresAt || accessExpiresAt(state.cookies),
                  accountId,
                  name,
                  metadata: { appId },
                }
              } catch (error) {
                return { type: "failed", error: String(error?.message ?? error) }
              }
            },
          }),
        },
      ],

      async usage(getAuth, _provider, { signal } = {}) {
        const base = { kind: "balance", windows: [] }
        let state
        try {
          const auth = await getAuth()
          if (!auth) return { ...base, error: "尚未登入 Dify。", windows: [] }
          state = consoleClient.stateFor(auth)
          const [credits, features] = await Promise.all([
            consoleClient.credits(state, { signal }),
            consoleClient.features(state, { signal }).catch(() => null),
          ])
          const windows = []
          if (credits?.is_unlimited) {
            windows.push({ name: "Trial credits", balance: "unlimited", display: "Unlimited credits" })
          } else {
            const limit = Number(credits?.quota_limit) || 0
            const used = Number(credits?.quota_used) || 0
            const remainingRaw = Number(credits?.remaining_credits)
            const remaining = Number.isFinite(remainingRaw) ? remainingRaw : Math.max(0, limit - used)
            windows.push({
              name: "Trial credits",
              amount: used,
              limit,
              unit: "credits",
              display: `${remaining} / ${limit} credits left${credits?.is_exhausted ? " (exhausted)" : " (one-time, no reset)"}`,
            })
          }
          const runs = features?.app_runs
          if (runs && typeof runs === "object") {
            const used = Number(runs.usage) || 0
            const limit = Number(runs.limit) || 0
            windows.push({
              name: "App runs",
              amount: used,
              limit,
              unit: "runs",
              display: `${used} / ${limit} runs this period`,
            })
          }
          const rate = features?.api_rate_limit
          if (rate && typeof rate === "object") {
            const used = Number(rate.usage) || 0
            const limit = Number(rate.limit) || 0
            windows.push({
              name: "API requests",
              amount: used,
              limit,
              unit: "requests",
              display: `${used} / ${limit} API requests`,
              aside: true,
            })
          }
          return {
            ...base,
            plan: credits?.pool_type === "trial" ? "Sandbox trial" : String(credits?.pool_type ?? "Dify"),
            user: state.name || state.accountId,
            windows,
          }
        } catch (error) {
          if (error?.signIn || Number(error?.status) === 401) {
            return { ...base, error: "Dify 登入已過期，請重新匯入 cookies。", signIn: "expired" }
          }
          return { ...base, error: `讀取 Dify 額度失敗：${error?.message ?? error}` }
        }
      },

      loader: async (getAuth) => ({
        baseURL: BASE,
        apiKey: "dify",
        async fetch(input, init = {}) {
          const request = input instanceof Request ? new Request(input, init) : null
          const url = new URL(request ? request.url : String(input), BASE)
          const method = request ? request.method : init.method ?? "GET"
          const baseOrigin = new URL(BASE).origin
          if (url.origin !== baseOrigin || method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
            return json(404, "magpie-dify 只提供 /chat/completions。", "not_found")
          }
          let body
          try {
            body = JSON.parse(
              request ? await request.text() : typeof init.body === "string" ? init.body : await new Response(init.body).text(),
            )
          } catch {
            return json(400, "請求不是合法 JSON。", "invalid_request_error")
          }
          const signal = request ? request.signal : init.signal
          const model = String(body.model ?? "").replace(/^dify\//, "")
          if (!model) return json(400, "缺少 model。", "invalid_request_error")
          const meta = CATALOG[model]
          if (!meta) {
            return json(
              404,
              `沒有模型 ${model}。Dify workspace 目前有：${Object.keys(CATALOG).join("、")}。`,
              "model_not_found",
            )
          }
          if (!Array.isArray(body.messages) || body.messages.length === 0) {
            return json(400, "messages 必須是非空陣列。", "invalid_request_error")
          }
          let auth
          try {
            auth = await getAuth()
          } catch (error) {
            return failed(error)
          }
          if (!auth) return json(401, "尚未登入 Dify。", "authentication_error")

          try {
            const state = consoleClient.stateFor(auth)
            const tools = normalizeTools(body)
            const toolChoice = normalizeToolChoice(body.tool_choice)
            const toolMode = toolsEnabled(body, tools)
            const { system, transcript } = flattenMessages(body.messages)
            const toolSchema = toolWrapperSchema()
            const built = buildCompletionParams({ body, model: meta, toolMode, toolSchema })
            if (built.error) return json(400, built.error, "invalid_request_error")

            const prePrompt = toolMode
              ? buildToolPrompt({ system, tools, toolChoice })
              : [system || "You are a helpful assistant.", built.promptExtra].filter(Boolean).join("\n\n")
            const query = transcript
            const payload = {
              inputs: {},
              query,
              response_mode: "streaming",
              model_config: {
                model: {
                  provider: meta.provider,
                  name: model,
                  mode: "chat",
                  completion_params: built.params,
                },
                prompt_type: "simple",
                pre_prompt: prePrompt || "You are a helpful assistant.",
              },
            }
            const promptTokens = Math.ceil((prePrompt.length + query.length) / 3)
            const id = chatId()
            const usageFor = (result) => result?.usage ?? estimateUsage(promptTokens, result?.text ?? "")

            if (toolMode) {
              const result = await consoleClient.chat(state, payload, { signal })
              const parsedTurn = parseToolTurn(result.text, { newId })
              const calls = parsedTurn.calls
              const text = parsedTurn.text
              const finishReason = calls.length ? "tool_calls" : result.finishReason === "length" ? "length" : "stop"
              const usage = usageFor(result)
              if (body.stream) {
                return bufferedSse({ id, model, text, calls, usage, finishReason })
              }
              return Response.json(completion({ id, model, text, calls, usage, finishReason }))
            }

            if (body.stream) {
              return await streamResponse({
                id,
                model,
                signal,
                ask: (onDelta, onReady) => consoleClient.chat(state, payload, { signal, onDelta, onReady }),
                usageFrom: (result) => usageFor(result),
              })
            }
            const result = await consoleClient.chat(state, payload, { signal })
            const finishReason = result.finishReason === "length" ? "length" : "stop"
            return Response.json(
              completion({
                id,
                model,
                text: result.text,
                calls: [],
                usage: usageFor(result),
                finishReason,
              }),
            )
          } catch (error) {
            return failed(error)
          }
        },
      }),
    },
  }
}

export default async function DifyProvider(input = {}) {
  return createPlugin({ client: input?.client, fetchImpl: input?.fetchImpl, baseUrl: input?.baseUrl })
}

export const _internal = { createPlugin, BASE, ID, CATALOG, SNAPSHOT_AT }
