// OpenAI chat-completions response shapes for magpie-dify.
const encoder = new TextEncoder()

export function errorOf(error) {
  const out = {
    message: String(error?.message ?? error),
    type: error?.code ?? "dify_error",
  }
  const status = Number(error?.status)
  if (Number.isFinite(status) && status >= 400) out.status = status
  return out
}

function chunk(id, model, delta, finishReason = null, extra = {}, created = Math.floor(Date.now() / 1000)) {
  return encoder.encode(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...extra,
    })}\n\n`,
  )
}

export function completion({ id, model, text, calls = [], usage, finishReason = "stop", created = Math.floor(Date.now() / 1000) }) {
  const hasCalls = calls.length > 0
  const message = { role: "assistant", content: hasCalls ? text || null : text ?? "" }
  if (hasCalls) message.tool_calls = calls
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: hasCalls ? "tool_calls" : finishReason === "length" ? "length" : "stop",
      },
    ],
    usage,
  }
}

export function bufferedSse({ id, model, text = "", calls = [], usage, finishReason = "stop" }) {
  const created = Math.floor(Date.now() / 1000)
  const frames = [chunk(id, model, { role: "assistant", content: "" }, null, {}, created)]
  if (calls.length) {
    if (text) frames.push(chunk(id, model, { content: text }, null, {}, created))
    frames.push(
      chunk(
        id,
        model,
        {
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: call.function,
          })),
        },
        null,
        {},
        created,
      ),
    )
  } else if (text) {
    frames.push(chunk(id, model, { content: text }, null, {}, created))
  }
  const finish = calls.length ? "tool_calls" : finishReason === "length" ? "length" : "stop"
  frames.push(chunk(id, model, {}, finish, {}, created))
  frames.push(chunk(id, model, {}, null, { choices: [], usage }, created))
  frames.push(encoder.encode("data: [DONE]\n\n"))
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(frame)
        controller.close()
      },
    }),
    { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
  )
}

// Streams a Dify chat call as OpenAI chunks. ask(onDelta, onReady) must call
// onReady after the upstream has answered with a non-error event; a failure
// before that becomes an HTTP error instead of a 200 SSE frame.
export async function streamResponse({ id, model, signal, ask, usageFrom }) {
  const abort = new AbortController()
  const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
  const frames = []
  let controller = null
  let ended = false
  let failure = null
  let ready = false
  let upstreamReady = false
  let resolveReady
  const readyPromise = new Promise((resolve) => {
    resolveReady = resolve
  })
  const push = (frame) => {
    if (controller) controller.enqueue(frame)
    else frames.push(frame)
  }
  const markReady = () => {
    if (!ready) {
      ready = true
      upstreamReady = true
      resolveReady()
    }
  }
  const created = Math.floor(Date.now() / 1000)
  push(chunk(id, model, { role: "assistant", content: "" }, null, {}, created))
  ;(async () => {
    try {
      const result = await ask(
        (delta) => {
          if (delta) push(chunk(id, model, { content: delta }, null, {}, created))
        },
        markReady,
      )
      markReady()
      const finish = result?.finishReason === "length" ? "length" : "stop"
      push(chunk(id, model, {}, finish, {}, created))
      push(chunk(id, model, {}, null, { choices: [], usage: usageFrom(result) }, created))
      push(encoder.encode("data: [DONE]\n\n"))
    } catch (error) {
      failure = error
      if (ready && !combined.aborted) {
        push(encoder.encode(`data: ${JSON.stringify({ error: errorOf(error) })}\n\n`))
      }
    } finally {
      ended = true
      if (!ready) {
        ready = true
        resolveReady()
      }
      if (controller) {
        try {
          controller.close()
        } catch {}
      }
    }
  })()
  await readyPromise
  if (failure && !upstreamReady) throw failure
  return new Response(
    new ReadableStream({
      start(streamController) {
        controller = streamController
        for (const frame of frames.splice(0)) streamController.enqueue(frame)
        if (ended) streamController.close()
      },
      cancel() {
        abort.abort()
      },
    }),
    { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
  )
}
