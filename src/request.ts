import { createHash } from "node:crypto"
import { Failure, invalid } from "./failure.ts"

export type Step =
  | { kind: "user"; text: string; images: string[] }
  | { kind: "assistant"; text: string }
  | { kind: "call"; id: string; name: string; input: string }
  | { kind: "result"; id: string; text: string; images: string[] }

export interface Tool {
  name: string
  description: string
  schema: Record<string, unknown>
  reply: { type: "function_call" | "custom_tool_call"; name: string; namespace?: string }
}

export interface Request {
  model: string
  stream: boolean
  instructions: string
  steps: Step[]
  tools: Tool[]
  effort?: string
  outputSchema?: unknown
}

export function parseRequest(body: any): Request {
  if (!body || typeof body !== "object") throw invalid("the body is not a JSON object")
  if (typeof body.model !== "string" || !body.model) throw invalid("model is missing")
  if (body.previous_response_id) throw invalid("previous_response_id is not supported: send the whole conversation in input")
  const items = typeof body.input === "string" ? [{ type: "message", role: "user", content: body.input }] : body.input
  if (!Array.isArray(items)) throw invalid("input must be a string or a list of items")

  const system: string[] = typeof body.instructions === "string" ? [body.instructions] : []
  const steps: Step[] = []
  for (const item of items) {
    const type = item?.type ?? "message"
    if (type === "message") {
      const { text, images } = contentOf(item.content)
      if (item.role === "system" || item.role === "developer") system.push(text)
      else if (item.role === "assistant") steps.push({ kind: "assistant", text })
      else steps.push({ kind: "user", text, images })
    } else if (type === "function_call" || type === "custom_tool_call") {
      steps.push({ kind: "call", id: item.call_id, name: fullName(item.name, item.namespace), input: item.arguments ?? item.input ?? "" })
    } else if (type === "function_call_output" || type === "custom_tool_call_output") {
      steps.push({ kind: "result", id: item.call_id, ...contentOf(item.output) })
    }
  }
  if (!steps.length) throw invalid("input has no message")

  const format = body.text?.format
  return {
    model: body.model,
    stream: body.stream === true,
    instructions: system.filter(Boolean).join("\n\n"),
    steps: merge(steps),
    tools: body.tool_choice === "none" ? [] : toolsOf(body.tools ?? []),
    ...(typeof body.reasoning?.effort === "string" ? { effort: body.reasoning.effort } : {}),
    ...(format?.type === "json_schema" ? { outputSchema: format.schema } : {}),
  }
}

export function splitNew(steps: Step[]): { past: Step[]; fresh: Step[] } {
  const last = steps.findLastIndex((step) => step.kind === "assistant" || step.kind === "call")
  return { past: steps.slice(0, last + 1), fresh: steps.slice(last + 1) }
}

export function fingerprint(instructions: string, steps: Step[]): string {
  const hash = createHash("sha256").update(JSON.stringify(instructions.trim()))
  for (const step of merge(steps)) {
    if (step.kind === "call") hash.update(JSON.stringify([step.kind, step.name, canonical(step.input)]))
    else if (step.kind === "assistant") hash.update(JSON.stringify([step.kind, squash(step.text)]))
    else hash.update(JSON.stringify([step.kind, squash(step.text), step.images]))
  }
  return hash.digest("hex")
}

function merge(steps: Step[]): Step[] {
  const out: Step[] = []
  for (const step of steps) {
    const last = out.at(-1)
    if (last?.kind === "assistant" && step.kind === "assistant") out[out.length - 1] = { ...last, text: join(last.text, step.text) }
    else if (last?.kind === "user" && step.kind === "user") out[out.length - 1] = { ...last, text: join(last.text, step.text), images: [...last.images, ...step.images] }
    else out.push(step)
  }
  return out
}

function join(a: string, b: string) {
  return a && b ? `${a}\n\n${b}` : a || b
}

function squash(text: string) {
  return text.replace(/\s+/g, "")
}

function canonical(input: string) {
  try {
    return JSON.stringify(sorted(JSON.parse(input)))
  } catch {
    return squash(input)
  }
}

function sorted(value: any): any {
  if (Array.isArray(value)) return value.map(sorted)
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]))
  return value
}

function contentOf(content: unknown): { text: string; images: string[] } {
  if (typeof content === "string") return { text: content, images: [] }
  const texts: string[] = []
  const images: string[] = []
  for (const part of Array.isArray(content) ? content : []) {
    if (typeof part?.text === "string") texts.push(part.text)
    else if (typeof part?.refusal === "string") texts.push(part.refusal)
    else if (part?.type === "input_image") {
      if (typeof part.image_url !== "string" || !part.image_url.startsWith("data:image/")) throw invalid("images must be sent as data URLs")
      images.push(part.image_url)
    } else if (part?.type) throw new Failure(400, "unsupported_content", `${part.type} content is not supported`)
  }
  return { text: texts.join("\n\n"), images }
}

function toolsOf(list: any[], namespace?: string): Tool[] {
  return list.flatMap((tool): Tool[] => {
    if (tool?.type === "namespace") return toolsOf(tool.tools ?? [], tool.name)
    if (tool?.type !== "function" && tool?.type !== "custom") return []
    const custom = tool.type === "custom"
    return [{
      name: fullName(tool.name, namespace),
      description: [tool.description, custom && tool.format?.definition ? `The input must match this grammar:\n${tool.format.definition}` : ""].filter(Boolean).join("\n\n"),
      schema: custom
        ? { type: "object", properties: { input: { type: "string" } }, required: ["input"] }
        : { ...(tool.parameters ?? {}), type: "object" },
      reply: { type: custom ? "custom_tool_call" : "function_call", name: tool.name, ...(namespace ? { namespace } : {}) },
    }]
  })
}

function fullName(name: string, namespace?: string) {
  return namespace ? `${namespace}__${name}` : name
}
