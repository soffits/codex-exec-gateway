import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import type { Config } from "./config.ts"
import { Codex, NO_USAGE, type CodexEvent, type Run, type Usage } from "./codex.ts"
import { codexFailure, Failure, invalid } from "./failure.ts"
import { instructionsFor, promptFor } from "./prompt.ts"
import { Queue } from "./queue.ts"
import { fingerprint, splitNew, type Request, type Step } from "./request.ts"
import { Threads, type Thread } from "./threads.ts"
import { ToolServer, type Call, type Toolbox } from "./toolbox.ts"

export type Output =
  | { type: "message"; text: string; phase?: string }
  | { type: "reasoning"; text: string }
  | { type: "image"; png: Buffer }
  | { type: "call"; call: Call }
  | { type: "end"; usage: Usage }

const CALLS_SETTLE_MS = 200

class Turn {
  readonly events = new Queue<CodexEvent | { type: "call"; call: Call }>()
  readonly pending = new Map<string, Call>()
  readonly scratch: string
  readonly thread: Thread
  readonly before: Usage
  readonly instructions: string
  steps: Step[]
  ended = false
  run?: Run
  toolbox?: Toolbox
  timer: NodeJS.Timeout | undefined

  constructor(scratch: string, thread: Thread, instructions: string, steps: Step[]) {
    this.scratch = scratch
    this.thread = thread
    this.before = thread.total
    this.instructions = instructions
    this.steps = steps
  }

  hold(ms: number, expired: () => void) {
    this.timer = setTimeout(expired, ms)
  }

  release() {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  stop() {
    this.run?.stop()
  }
}

export class Gateway {
  readonly codex: Codex
  #config: Config
  #threads: Threads
  #tools = new ToolServer()
  #turns = new Set<Turn>()
  #sweeper?: NodeJS.Timeout

  constructor(config: Config) {
    this.#config = config
    this.codex = new Codex(config)
    this.#threads = new Threads(config.dataDir)
  }

  async start() {
    await this.codex.prepare()
    await fs.rm(this.#dir("scratch"), { recursive: true, force: true })
    await this.#threads.load()
    await this.#tools.listen()
    this.#sweeper = setInterval(() => void this.#sweep(), 6 * 3_600_000)
    await this.#sweep()
  }

  async stop() {
    clearInterval(this.#sweeper)
    for (const turn of this.#turns) turn.stop()
    this.#tools.close()
    await this.#threads.saved()
  }

  async *respond(request: Request, signal: AbortSignal): AsyncGenerator<Output> {
    yield* this.#pump((await this.#continueHeld(request)) ?? (await this.#begin(request)), signal)
  }

  async #continueHeld(request: Request): Promise<Turn | undefined> {
    const results = request.steps.filter((step) => step.kind === "result")
    const turn = [...this.#turns].find((candidate) => results.some((result) => candidate.pending.has(result.id)))
    if (!turn) return undefined
    turn.release()
    if (turn.ended) return this.#afterMissedResult(turn, request)

    const { fresh } = splitNew(request.steps)
    const said = fresh.filter((step) => step.kind === "user").map((step) => step.text).join("\n\n")
    const answered = results.filter((result) => turn.pending.has(result.id))
    turn.steps = request.steps
    for (const result of answered) {
      const words = said && result === answered.at(-1) ? `\n\nThe user added a message meanwhile:\n${said}` : ""
      turn.pending.get(result.id)!.answer({
        content: [{ type: "text", text: result.text + words }, ...result.images.map(imageContent)],
      })
      turn.pending.delete(result.id)
    }
    return turn
  }

  async #afterMissedResult(turn: Turn, request: Request): Promise<Turn> {
    for (;;) {
      const event = await turn.events.next()
      if (event.type === "failed") {
        await this.#discard(turn)
        return this.#begin(request)
      }
      if (event.type === "done") {
        await this.#close(turn)
        return this.#begin(request, { ...turn.thread, total: event.total })
      }
    }
  }

  async #begin(request: Request, known?: Thread): Promise<Turn> {
    this.#makeRoom()
    const { past, fresh } = splitNew(request.steps)
    if (!fresh.length) throw invalid("the last item of input must be a message or a tool result")
    const effort = await this.#effortFor(request)
    const instructions = instructionsFor(request.instructions, request.tools.length > 0)
    const thread = known ?? (past.length ? this.#threads.take(fingerprint(instructions, past)) : undefined)
    const { text, images } = promptFor(thread ? [] : past, fresh)

    const id = randomUUID()
    const scratch = this.#dir("scratch", id)
    const workspace = thread?.workspace ?? this.#dir("workspaces", id)
    await fs.mkdir(scratch, { recursive: true })
    await fs.mkdir(workspace, { recursive: true })
    const turn = new Turn(scratch, thread ?? { id: "", workspace, total: NO_USAGE, usedAt: 0 }, instructions, request.steps)
    this.#turns.add(turn)
    try {
      if (request.tools.length) {
        turn.toolbox = await this.#tools.open(request.tools, (call) => turn.events.push({ type: "call", call }))
      }
      const imageFiles = await Promise.all(images.map((url, n) => saveImage(url, path.join(scratch, `image-${n + 1}`))))
      const schemaFile = path.join(scratch, "schema.json")
      if (request.outputSchema) await fs.writeFile(schemaFile, JSON.stringify(request.outputSchema))
      turn.run = await this.codex.run({
        model: request.model,
        prompt: text,
        images: imageFiles,
        workspace,
        shell: this.codex.sandboxed && !request.tools.length,
        ...(turn.thread.id ? { thread: turn.thread.id } : {}),
        ...(effort ? { effort } : {}),
        ...(instructions ? { instructions } : {}),
        ...(request.outputSchema ? { outputSchema: schemaFile } : {}),
        ...(turn.toolbox ? { toolServer: turn.toolbox.url } : {}),
        onEvent: (event) => {
          if (event.type === "thread") turn.thread.id = event.id
          else {
            if (event.type === "done" || event.type === "failed") turn.ended = true
            turn.events.push(event)
          }
        },
      })
    } catch (error) {
      await this.#discard(turn)
      throw error
    }
    return turn
  }

  async *#pump(turn: Turn, signal: AbortSignal): AsyncGenerator<Output> {
    const stop = () => turn.stop()
    if (signal.aborted) stop()
    signal.addEventListener("abort", stop, { once: true })
    const calls: Call[] = []
    const said: Step[] = []
    try {
      for (;;) {
        const event = calls.length ? await turn.events.next(CALLS_SETTLE_MS) : await turn.events.next()
        if (!event) break
        if (event.type === "call") {
          calls.push(event.call)
          turn.pending.set(event.call.id, event.call)
          yield event
        } else if (event.type === "done") {
          await this.#close(turn)
          this.#threads.keep(fingerprint(turn.instructions, [...turn.steps, ...said]), { ...turn.thread, total: event.total, usedAt: Date.now() })
          yield { type: "end", usage: since(turn.before, event.total) }
          return
        } else if (event.type === "failed") {
          await this.#discard(turn)
          throw codexFailure(event.message)
        } else if (event.type !== "thread") {
          if (event.type === "message") said.push({ kind: "assistant", text: event.text })
          yield event
        }
      }
      turn.hold(this.#config.toolWaitMs, () => void this.#discard(turn))
      yield { type: "end", usage: NO_USAGE }
    } finally {
      signal.removeEventListener("abort", stop)
    }
  }

  #makeRoom() {
    if (this.#turns.size < this.#config.maxRuns) return
    const held = [...this.#turns].find((turn) => turn.timer)
    if (!held) throw new Failure(429, "rate_limit_exceeded", `already running ${this.#config.maxRuns} requests`)
    void this.#discard(held)
  }

  async #discard(turn: Turn) {
    turn.stop()
    await this.#close(turn)
    await turn.run?.exited
    await this.#forget(turn.thread)
  }

  async #close(turn: Turn) {
    turn.release()
    this.#turns.delete(turn)
    turn.toolbox?.close()
    await fs.rm(turn.scratch, { recursive: true, force: true })
  }

  async #forget(thread: Thread) {
    if (thread.id) await this.codex.forget(thread.id)
    await fs.rm(thread.workspace, { recursive: true, force: true })
  }

  async #sweep() {
    for (const thread of this.#threads.takeOlderThan(Date.now() - this.#config.keepDays * 86_400_000)) await this.#forget(thread)
  }

  async #effortFor(request: Request): Promise<string | undefined> {
    const model = (await this.codex.models()).find((candidate) => candidate.slug === request.model)
    if (!model) throw new Failure(404, "model_not_found", `Codex does not offer ${request.model}`)
    if (!request.effort) return undefined
    const offered = model.supported_reasoning_levels.map((level) => level.effort)
    if (offered.includes(request.effort)) return request.effort
    if (request.effort === "none" || request.effort === "minimal") return offered[0]
    throw invalid(`${request.model} has no reasoning effort ${request.effort}; it has ${offered.join(", ")}`)
  }

  #dir(...parts: string[]) {
    return path.join(this.#config.dataDir, ...parts)
  }
}

function since(before: Usage, total: Usage): Usage {
  return {
    input_tokens: total.input_tokens - before.input_tokens,
    cached_input_tokens: total.cached_input_tokens - before.cached_input_tokens,
    output_tokens: total.output_tokens - before.output_tokens,
    reasoning_output_tokens: total.reasoning_output_tokens - before.reasoning_output_tokens,
  }
}

function dataUrl(url: string): { mimeType: string; data: string } {
  const match = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(url)
  if (!match) throw invalid("an image is not a base64 data URL")
  return { mimeType: match[1]!, data: match[2]! }
}

function imageContent(url: string) {
  return { type: "image" as const, ...dataUrl(url) }
}

async function saveImage(url: string, base: string): Promise<string> {
  const { mimeType, data } = dataUrl(url)
  const file = `${base}.${mimeType.slice("image/".length).replace("jpeg", "jpg")}`
  await fs.writeFile(file, Buffer.from(data, "base64"))
  return file
}
