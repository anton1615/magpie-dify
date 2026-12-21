import { describe, expect, test } from "bun:test"
import { CATALOG } from "../src/catalog.mjs"
import {
  buildCompletionParams,
  buildToolPrompt,
  flattenMessages,
  normalizeToolChoice,
  normalizeTools,
  parseToolTurn,
  toolWrapperSchema,
  toolsEnabled,
} from "../src/prompt.mjs"

describe("message flattening", () => {
  test("joins system/developer text and formats transcript roles", () => {
    const { system, transcript } = flattenMessages([
      { role: "system", content: "Be concise." },
      { role: "developer", content: [{ type: "text", text: "Use tools carefully." }] },
      { role: "user", content: [{ type: "text", text: "Weather?" }, { type: "image_url", image_url: { url: "x" } }] },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", function: { name: "get_weather", arguments: '{"city":"Taipei"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "sunny, 25C" },
      { role: "assistant", content: "It is sunny." },
    ])
    expect(system).toBe("Be concise.\n\nUse tools carefully.")
    expect(transcript).toContain("[user]\nWeather?\n[image omitted: magpie-dify only forwards text]")
    expect(transcript).toContain('[assistant]\n[assistant tool calls]\n- get_weather({"city":"Taipei"}) id=call_1')
    expect(transcript).toContain("[tool result name=get_weather id=call_1]\nsunny, 25C")
    expect(transcript).toContain("[assistant]\nIt is sunny.")
  })

  test("handles empty messages", () => {
    expect(flattenMessages([])).toEqual({ system: "", transcript: "(empty)" })
  })
})

describe("tools", () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Get weather",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
    },
  ]

  test("normalises OpenAI and legacy function tools", () => {
    expect(normalizeTools({ tools })[0].name).toBe("get_weather")
    expect(normalizeTools({ functions: [tools[0].function] })[0].name).toBe("get_weather")
    expect(normalizeTools({ tools: [{ type: "other" }] })).toEqual([])
    expect(toolsEnabled({ tools }, normalizeTools({ tools }))).toBe(true)
    expect(toolsEnabled({ tools, tool_choice: "none" }, normalizeTools({ tools }))).toBe(false)
    expect(normalizeToolChoice({ type: "function", function: { name: "get_weather" } })).toEqual({
      type: "function",
      function: { name: "get_weather" },
    })
  })

  test("builds a prompt with tools, schema and tool_choice instruction", () => {
    const prompt = buildToolPrompt({ system: "Be nice.", tools: normalizeTools({ tools }), toolChoice: "required" })
    expect(prompt).toContain("Be nice.")
    expect(prompt).toContain('"name":"get_weather"')
    expect(prompt).toContain('"additionalProperties":false')
    expect(prompt).toContain("MUST call at least one tool")
    expect(prompt).toContain("already executed")
    const named = buildToolPrompt({ tools: normalizeTools({ tools }), toolChoice: normalizeToolChoice({ function: { name: "get_weather" } }) })
    expect(named).toContain('MUST call the tool named "get_weather"')
  })

  test("wrapper schema is strict and requires every field", () => {
    const wrapper = toolWrapperSchema()
    expect(wrapper.strict).toBe(true)
    expect(wrapper.schema.required).toEqual(["type", "content", "tool_calls"])
    expect(wrapper.schema.additionalProperties).toBe(false)
    expect(wrapper.schema.properties.tool_calls.items.additionalProperties).toBe(false)
  })

  test("parses tool calls, text answers and malformed JSON", () => {
    const calls = parseToolTurn(
      JSON.stringify({
        type: "tool_calls",
        content: "",
        tool_calls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"Taipei"}' }],
      }),
    )
    expect(calls.calls).toEqual([
      { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Taipei"}' } },
    ])
    expect(calls.text).toBe("")
    const fenced = parseToolTurn(
      "```json\n" +
        JSON.stringify({
          type: "tool_calls",
          content: "",
          tool_calls: [{ name: "get_weather", arguments: { city: "Taipei" } }],
        }) +
        "\n```",
      { newId: () => "call_generated" },
    )
    expect(fenced.calls[0].id).toBe("call_generated")
    expect(fenced.calls[0].function.arguments).toBe('{"city":"Taipei"}')
    expect(parseToolTurn(JSON.stringify({ type: "text", content: "hello", tool_calls: [] }))).toEqual({
      text: "hello",
      calls: [],
      parsed: true,
    })
    expect(parseToolTurn("plain prose")).toEqual({ text: "plain prose", calls: [], parsed: false })
  })
})

describe("completion parameter mapping", () => {
  const schema = toolWrapperSchema()

  test("OpenAI json_schema tool turn keeps only supported parameters", () => {
    const meta = CATALOG["gpt-6-luna"]
    const built = buildCompletionParams({
      body: {
        temperature: 0.2,
        max_completion_tokens: 100,
        reasoning_effort: "high",
        verbosity: "low",
      },
      model: meta,
      toolMode: true,
      toolSchema: schema,
    })
    expect(built.params.max_tokens).toBe(100)
    expect(built.params.reasoning_effort).toBe("high")
    expect(built.params.verbosity).toBe("low")
    expect(built.params.temperature).toBeUndefined()
    expect(built.params.response_format).toBe("json_schema")
    expect(built.params.json_schema).toBe(JSON.stringify(schema))
  })

  test("Gemini uses thinking_level and json_schema without response_format", () => {
    const meta = CATALOG["gemini-3.5-flash-lite"]
    const built = buildCompletionParams({
      body: { max_tokens: 512, reasoning_effort: "medium", temperature: 0.4 },
      model: meta,
      toolMode: true,
      toolSchema: schema,
    })
    expect(built.params.max_output_tokens).toBe(512)
    expect(built.params.thinking_level).toBe("Medium")
    expect(built.params.temperature).toBeUndefined()
    expect(built.params.json_schema).toBe(JSON.stringify(schema))
    expect(built.params.response_format).toBeUndefined()
  })

  test("Qwen json_object fallback and enable_thinking", () => {
    const meta = CATALOG["qwen3.6-plus"]
    const built = buildCompletionParams({
      body: { max_tokens: 300, reasoning_effort: "none" },
      model: meta,
      toolMode: true,
      toolSchema: schema,
    })
    expect(built.params.response_format).toBe("json_object")
    expect(built.params.json_schema).toBeUndefined()
    expect(built.params.max_tokens).toBe(300)
    expect(built.params.enable_thinking).toBe(false)
    expect(built.params.thinking_budget).toBeUndefined()
  })

  test("client response_format for non-tool requests", () => {
    const openai = buildCompletionParams({
      body: {
        response_format: {
          type: "json_schema",
          json_schema: { name: "out", strict: true, schema: { type: "object", properties: { ok: { type: "boolean" } } } },
        },
      },
      model: CATALOG["gpt-4o-mini"],
      toolMode: false,
      toolSchema: schema,
    })
    expect(openai.params.response_format).toBe("json_schema")
    expect(JSON.parse(openai.params.json_schema).name).toBe("out")
    const gemini = buildCompletionParams({
      body: { response_format: { type: "json_object" } },
      model: CATALOG["gemini-3.5-flash-lite"],
      toolMode: false,
      toolSchema: schema,
    })
    expect(gemini.promptExtra).toContain("JSON object")
    const unsupported = buildCompletionParams({
      body: { response_format: { type: "json_schema", json_schema: { schema: { type: "object" } } } },
      model: CATALOG["qwen3.6-plus"],
      toolMode: false,
      toolSchema: schema,
    })
    expect(unsupported.error).toContain("does not support response_format json_schema")
  })
})
