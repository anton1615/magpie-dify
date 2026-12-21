// OpenAI chat-completions <-> Dify prompt translation and tool-call emulation.
// Dify's Service API and Console debug API do not accept caller tools, so we
// flatten the transcript and ask the model for one strict JSON wrapper object.

export const TOOL_WRAPPER_NAME = "dify_agent_turn"

export function toolWrapperSchema() {
  return {
    name: TOOL_WRAPPER_NAME,
    strict: true,
    schema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["text", "tool_calls"] },
        content: { type: "string" },
        tool_calls: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              arguments: { type: "string" },
            },
            required: ["id", "name", "arguments"],
            additionalProperties: false,
          },
        },
      },
      required: ["type", "content", "tool_calls"],
      additionalProperties: false,
    },
  }
}

export function contentText(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (!part || typeof part !== "object") return ""
        if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
          return typeof part.text === "string" ? part.text : ""
        }
        if (part.type === "image_url" || part.type === "input_image") {
          return "[image omitted: magpie-dify only forwards text]"
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (content == null) return ""
  return typeof content === "object" ? JSON.stringify(content) : String(content)
}

export function normalizeTools(body) {
  const raw = Array.isArray(body?.tools)
    ? body.tools
    : Array.isArray(body?.functions)
      ? body.functions.map((fn) => ({ type: "function", function: fn }))
      : []
  const out = []
  for (const tool of raw) {
    if (!tool || typeof tool !== "object") continue
    const fn = tool.type === "function" || !tool.type ? tool.function ?? tool : null
    if (!fn || typeof fn.name !== "string" || !fn.name.trim()) continue
    out.push({
      name: fn.name.trim(),
      description: typeof fn.description === "string" ? fn.description : "",
      parameters:
        fn.parameters && typeof fn.parameters === "object"
          ? fn.parameters
          : { type: "object", properties: {} },
    })
  }
  return out
}

export function normalizeToolChoice(value) {
  if (value == null) return "auto"
  if (typeof value === "string") return value
  if (typeof value === "object") {
    const name = value.function?.name ?? value.name
    if (typeof name === "string" && name.trim()) return { type: "function", function: { name: name.trim() } }
  }
  return "auto"
}

export function toolsEnabled(body, tools) {
  return Array.isArray(tools) && tools.length > 0 && normalizeToolChoice(body?.tool_choice) !== "none"
}

export function flattenMessages(messages) {
  const system = []
  const blocks = []
  for (const message of messages ?? []) {
    if (!message || typeof message !== "object") continue
    const role = String(message.role ?? "user").toLowerCase()
    const text = contentText(message.content).trim()
    if (role === "system" || role === "developer") {
      if (text) system.push(text)
      continue
    }
    if (role === "assistant") {
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      const parts = []
      if (text) parts.push(text)
      if (calls.length) {
        parts.push("[assistant tool calls]")
        for (const call of calls) {
          const name = call?.function?.name ?? call?.name ?? "unknown"
          const args = call?.function?.arguments ?? call?.arguments ?? "{}"
          const id = call?.id ? ` id=${call.id}` : ""
          parts.push(`- ${name}(${typeof args === "string" ? args : JSON.stringify(args)})${id}`)
        }
      }
      blocks.push(`[assistant]\n${parts.join("\n") || "(empty)"}`)
      continue
    }
    if (role === "tool" || role === "function") {
      const meta = `${message.name ? ` name=${message.name}` : ""}${message.tool_call_id ? ` id=${message.tool_call_id}` : ""}`
      blocks.push(`[tool result${meta}]\n${text || "(empty)"}`)
      continue
    }
    blocks.push(`[${role || "user"}]\n${text || "(empty)"}`)
  }
  return { system: system.join("\n\n"), transcript: blocks.join("\n\n") || "(empty)" }
}

export function buildToolPrompt({ system = "", tools = [], toolChoice = "auto" }) {
  const defs = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
  const schema = toolWrapperSchema()
  let choiceLine = "Call a tool only when it is needed for the latest request; otherwise answer directly."
  if (toolChoice === "required") choiceLine = "You MUST call at least one tool in this response."
  else if (typeof toolChoice === "object" && toolChoice?.function?.name) {
    choiceLine = `You MUST call the tool named "${toolChoice.function.name}" in this response.`
  }
  return [
    system,
    "You are an API assistant. You cannot invoke tools directly; instead you reply with one JSON object that follows the required schema.",
    'To call tools: set "type" to "tool_calls", leave "content" empty, and put each call in "tool_calls" with a unique "id" (for example call_1), the exact tool "name", and "arguments" as a JSON-encoded string that matches that tool parameter schema.',
    'To answer normally: set "type" to "text", put the final answer in "content", and use an empty "tool_calls" array.',
    "If the conversation already contains a [tool result] block, that tool has already executed: use its content to answer with type \"text\". Never repeat a tool call with the same name and arguments when its result is already present, unless the result is missing or reports an error. Only call another tool after a result if the result is insufficient for the user's request.",
    "Never wrap the JSON in markdown fences. Use only tools from the available list.",
    `Available tools (JSON):\n${JSON.stringify(defs)}`,
    `Required JSON schema:\n${JSON.stringify(schema.schema)}`,
    choiceLine,
  ]
    .filter(Boolean)
    .join("\n\n")
}

export function parseToolTurn(raw, { newId } = {}) {
  const original = String(raw ?? "")
  let text = original.trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)
  if (fence) text = fence[1].trim()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { text: original.trim(), calls: [], parsed: false }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { text: original.trim(), calls: [], parsed: false }
  }
  const rawCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : []
  let made = 0
  const calls = []
  for (const call of rawCalls) {
    if (!call || typeof call !== "object") continue
    const name = String(call.name ?? call.function?.name ?? "").trim()
    if (!name) continue
    let args = call.arguments ?? call.function?.arguments ?? "{}"
    if (typeof args !== "string") args = JSON.stringify(args ?? {})
    let id = typeof call.id === "string" ? call.id.trim() : ""
    if (!id) id = newId ? String(newId()) : `call_${++made}`
    calls.push({ id, type: "function", function: { name, arguments: args } })
  }
  if (calls.length) return { text: "", calls, parsed: true }
  if (parsed.type === "text" || typeof parsed.content === "string" || parsed.type === "tool_calls") {
    return { text: typeof parsed.content === "string" ? parsed.content : "", calls: [], parsed: true }
  }
  return { text: original.trim(), calls: [], parsed: false }
}

function maxParamName(allowed) {
  if (allowed.has("max_tokens")) return "max_tokens"
  if (allowed.has("max_output_tokens")) return "max_output_tokens"
  return null
}

function applyResponseFormat(body, allowed, model, params) {
  const rf = body?.response_format
  if (!rf) return ""
  const type = typeof rf === "string" ? rf : rf.type
  if (type === "json_schema") {
    const js = rf.json_schema
    if (!js?.schema) return "response_format.json_schema.schema is required"
    if (!allowed.has("json_schema")) return `model ${model.id} does not support response_format json_schema`
    params.json_schema = JSON.stringify({
      name: js.name || "response",
      strict: js.strict !== false,
      schema: js.schema,
    })
    if (allowed.has("response_format") && model.family !== "gemini") params.response_format = "json_schema"
    return ""
  }
  if (type === "json_object") {
    if (allowed.has("response_format")) params.response_format = "json_object"
    else return "Respond with a valid JSON object only."
    return ""
  }
  if (type === "text") {
    if (allowed.has("response_format")) params.response_format = "text"
  }
  return ""
}

export function buildCompletionParams({ body, model, toolMode, toolSchema }) {
  const allowed = new Set(model.params ?? [])
  const params = {}
  const number = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined)

  for (const key of ["temperature", "top_p", "presence_penalty", "frequency_penalty", "top_k"]) {
    const value = number(body?.[key])
    if (allowed.has(key) && value !== undefined) params[key] = value
  }
  const maxTokens = number(body?.max_completion_tokens) ?? number(body?.max_tokens)
  const maxKey = maxParamName(allowed)
  if (maxTokens !== undefined && maxKey) params[maxKey] = Math.max(1, Math.floor(maxTokens))
  const seed = number(body?.seed)
  if (seed !== undefined && allowed.has("seed")) params.seed = Math.floor(seed)

  const effortRaw = body?.reasoning_effort ?? body?.reasoning?.effort
  if (typeof effortRaw === "string" && effortRaw.trim()) {
    const effort = effortRaw.trim().toLowerCase()
    if (allowed.has("reasoning_effort") && (model.reasoningEfforts ?? []).includes(effort)) {
      params.reasoning_effort = effort
    } else if (allowed.has("thinking_level") && (model.thinkingLevels ?? []).length) {
      const map = { none: "Minimal", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "High", max: "High" }
      const level = map[effort]
      if (level && model.thinkingLevels.includes(level)) params.thinking_level = level
    } else if (allowed.has("enable_thinking")) {
      params.enable_thinking = effort !== "none"
    }
  }
  if (allowed.has("verbosity") && typeof body?.verbosity === "string") params.verbosity = body.verbosity

  let promptExtra = ""
  if (toolMode) {
    if (allowed.has("json_schema")) {
      params.json_schema = JSON.stringify(toolSchema)
      if (allowed.has("response_format") && model.family !== "gemini") params.response_format = "json_schema"
    } else if (allowed.has("response_format")) {
      params.response_format = "json_object"
    }
  } else {
    const note = applyResponseFormat(body, allowed, model, params)
    if (note.startsWith("Respond with")) promptExtra = note
    else if (note) return { error: note, params }
  }
  return { params, promptExtra }
}
