import { randomUUID } from "node:crypto"
import type { Usage } from "./codex.ts"
import type { Failure } from "./failure.ts"
import type { Output } from "./gateway.ts"

type Item = Record<string, unknown> & { id: string; type: string }
type Send = (event: Record<string, unknown> & { type: string }) => void

export class Reply {
  readonly id = `resp_${randomUUID().replaceAll("-", "")}`
  #createdAt = Math.floor(Date.now() / 1000)
  #model: string
  #send: Send
  #items: Item[] = []

  constructor(model: string, send: Send = () => {}) {
    this.#model = model
    this.#send = send
  }

  open() {
    this.#send({ type: "response.created", response: this.#object("in_progress") })
    this.#send({ type: "response.in_progress", response: this.#object("in_progress") })
  }

  add(output: Exclude<Output, { type: "end" }>) {
    const index = this.#items.length
    const item = itemOf(output)
    const at = { output_index: index, item_id: item.id }
    this.#items.push(item)
    if (output.type === "message") {
      const part = { type: "output_text", text: output.text, annotations: [] }
      this.#send({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", content: [] } })
      this.#send({ type: "response.content_part.added", ...at, content_index: 0, part: { ...part, text: "" } })
      this.#send({ type: "response.output_text.delta", ...at, content_index: 0, delta: output.text })
      this.#send({ type: "response.output_text.done", ...at, content_index: 0, text: output.text })
      this.#send({ type: "response.content_part.done", ...at, content_index: 0, part })
    } else if (output.type === "reasoning") {
      const part = { type: "summary_text", text: output.text }
      this.#send({ type: "response.output_item.added", output_index: index, item: { ...item, summary: [] } })
      this.#send({ type: "response.reasoning_summary_part.added", ...at, summary_index: 0, part: { ...part, text: "" } })
      this.#send({ type: "response.reasoning_summary_text.delta", ...at, summary_index: 0, delta: output.text })
      this.#send({ type: "response.reasoning_summary_text.done", ...at, summary_index: 0, text: output.text })
      this.#send({ type: "response.reasoning_summary_part.done", ...at, summary_index: 0, part })
    } else if (output.type === "call") {
      const [field, event] = output.call.tool.reply.type === "function_call"
        ? ["arguments", "response.function_call_arguments"]
        : ["input", "response.custom_tool_call_input"]
      this.#send({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", [field!]: "" } })
      this.#send({ type: `${event}.delta`, ...at, delta: output.call.input })
      this.#send({ type: `${event}.done`, ...at, [field!]: output.call.input })
    } else {
      this.#send({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", result: null } })
    }
    this.#send({ type: "response.output_item.done", output_index: index, item })
  }

  finish(usage: Usage) {
    const response = this.#object("completed", usage)
    this.#send({ type: "response.completed", response })
    return response
  }

  fail(failure: Failure) {
    this.#send({ type: "response.failed", response: { ...this.#object("failed"), error: { code: failure.code, message: failure.message } } })
  }

  #object(status: string, usage?: Usage) {
    return {
      id: this.id,
      object: "response",
      created_at: this.#createdAt,
      status,
      model: this.#model,
      output: status === "in_progress" ? [] : this.#items,
      error: null,
      incomplete_details: null,
      usage: usage
        ? {
            input_tokens: usage.input_tokens,
            input_tokens_details: { cached_tokens: usage.cached_input_tokens },
            output_tokens: usage.output_tokens,
            output_tokens_details: { reasoning_tokens: usage.reasoning_output_tokens },
            total_tokens: usage.input_tokens + usage.output_tokens,
          }
        : null,
    }
  }
}

function itemOf(output: Exclude<Output, { type: "end" }>): Item {
  const id = randomUUID().replaceAll("-", "")
  if (output.type === "message") {
    return {
      id: `msg_${id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      ...(output.phase ? { phase: output.phase } : {}),
      content: [{ type: "output_text", text: output.text, annotations: [] }],
    }
  }
  if (output.type === "reasoning") return { id: `rs_${id}`, type: "reasoning", summary: [{ type: "summary_text", text: output.text }] }
  if (output.type === "image") return { id: `ig_${id}`, type: "image_generation_call", status: "completed", output_format: "png", result: output.png.toString("base64") }
  const { reply } = output.call.tool
  return {
    id: `${reply.type === "function_call" ? "fc" : "ctc"}_${id}`,
    ...reply,
    status: "completed",
    call_id: output.call.id,
    [reply.type === "function_call" ? "arguments" : "input"]: output.call.input,
  }
}
