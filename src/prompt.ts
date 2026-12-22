import type { Step } from "./request.ts"

const CLIENT_TOOLS = "The tools of the `client` MCP server belong to the person you are talking to and act on their machine and files. This session's own working directory is empty and unrelated to them, so do their work through those tools. They can take minutes. When you call one from `exec`, begin with `// @exec: {\"yield_time_ms\": 600000}`, and if you have to `wait` for one, give it the same yield_time_ms."

export function instructionsFor(system: string, hasTools: boolean): string {
  return [system, hasTools ? CLIENT_TOOLS : ""].filter(Boolean).join("\n\n")
}

export function promptFor(past: Step[], fresh: Step[]): { text: string; images: string[] } {
  const images: string[] = []
  const place = (step: Step) => {
    if (step.kind !== "user" && step.kind !== "result") return ""
    return step.images.map((image) => `\n[attached image ${images.push(image)}]`).join("")
  }
  const tagged = (step: Step) => {
    if (step.kind === "call") return `<tool_call id="${step.id}" name="${step.name}">\n${step.input}\n</tool_call>`
    if (step.kind === "result") return `<tool_result id="${step.id}">\n${step.text}${place(step)}\n</tool_result>`
    return `<${step.kind}>\n${step.text}${step.kind === "user" ? place(step) : ""}\n</${step.kind}>`
  }
  const before = past.length ? `This conversation began elsewhere. So far:\n\n${past.map(tagged).join("\n\n")}\n\nIt continues now:\n\n` : ""
  const now = fresh.map((step) => (step.kind === "user" ? step.text + place(step) : tagged(step)))
  return { text: before + now.join("\n\n"), images }
}
