import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { randomUUID } from "node:crypto"
import { stringify } from "smol-toml"
import type { Config } from "./config.ts"

export interface Usage {
  input_tokens: number
  cached_input_tokens: number
  output_tokens: number
  reasoning_output_tokens: number
}

export const NO_USAGE: Usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }

export type CodexEvent =
  | { type: "thread"; id: string }
  | { type: "message"; text: string; phase?: string }
  | { type: "reasoning"; text: string }
  | { type: "image"; png: Buffer }
  | { type: "done"; total: Usage }
  | { type: "failed"; message: string }

export interface RunOptions {
  model: string
  prompt: string
  images: string[]
  workspace: string
  shell: boolean
  thread?: string
  effort?: string
  instructions?: string
  outputSchema?: string
  toolServer?: string
  onEvent(event: CodexEvent): void
}

export interface Run {
  exited: Promise<void>
  stop(): void
}

export interface Model {
  slug: string
  display_name: string
  visibility: string
  priority: number
  context_window: number
  input_modalities: string[]
  default_reasoning_level?: string
  supported_reasoning_levels: { effort: string }[]
}

const KILL_AFTER_MS = 5_000

const PASSED_ENV = ["PATH", "HOME", "LANG", "TZ", "TERM", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "CODEX_CA_CERTIFICATE"]

export class Codex {
  readonly home: string
  sandboxed = false
  #bin: string
  #models: { at: number; list: Model[] } = { at: 0, list: [] }

  constructor(config: Config) {
    this.#bin = config.codex
    this.home = path.join(config.dataDir, "codex")
  }

  async prepare() {
    await fs.mkdir(this.home, { recursive: true, mode: 0o700 })
    const stale = (await fs.readdir(this.home)).filter((name) => /^run-.*\.config\.toml$/.test(name))
    await Promise.all(stale.map((name) => fs.rm(path.join(this.home, name))))
    this.sandboxed = (await this.#call(["sandbox", "--", "true"])).code === 0
  }

  async signedIn(): Promise<boolean> {
    return (await this.#call(["login", "status"])).code === 0
  }

  async models(): Promise<Model[]> {
    if (Date.now() - this.#models.at > 10 * 60_000) {
      const { code, stdout, stderr } = await this.#call(["debug", "models"])
      if (code !== 0) throw new Error(`codex debug models failed: ${stderr.trim().slice(-300)}`)
      const list = (JSON.parse(stdout).models as Model[]).filter((m) => m.visibility === "list")
      this.#models = { at: Date.now(), list: list.sort((a, b) => a.priority - b.priority) }
    }
    return this.#models.list
  }

  async forget(thread: string) {
    await this.#call(["delete", "--force", thread])
    await fs.rm(this.#pictures(thread), { recursive: true, force: true })
  }

  async run(options: RunOptions): Promise<Run> {
    const profile = `run-${randomUUID()}`
    const profileFile = path.join(this.home, `${profile}.config.toml`)
    await fs.writeFile(profileFile, stringify(profileOf(options)), { mode: 0o600 })

    const args = ["exec", "-p", profile, "-m", options.model, "-C", options.workspace, "--skip-git-repo-check"]
    args.push("-s", options.shell ? "workspace-write" : "read-only")
    if (options.thread) args.push("resume", options.thread)
    for (const image of options.images) args.push("-i", image)
    if (options.outputSchema) args.push("--output-schema", options.outputSchema)
    args.push("--json", "-")

    const seen = new Set(options.thread ? await this.#listPictures(options.thread) : [])
    const child = spawn(this.#bin, args, { cwd: options.workspace, env: this.#env(), stdio: ["pipe", "pipe", "pipe"], detached: true })
    child.stdin.on("error", () => {})
    child.stdin.end(options.prompt)

    let thread = options.thread
    let outcome: CodexEvent | undefined
    let stderr = ""
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-2000)))

    const read = async () => {
      for await (const line of createInterface({ input: child.stdout })) {
        const event = parseLine(line)
        if (!event) continue
        if (event.type === "thread.started") {
          thread = event.thread_id as string
          options.onEvent({ type: "thread", id: thread })
        } else if (event.type === "item.completed") {
          const item = event.item
          if (item.type === "agent_message") options.onEvent({ type: "message", text: item.text, phase: item.phase })
          else if (item.type === "reasoning") options.onEvent({ type: "reasoning", text: item.text })
          else if (item.type === "error") console.warn(`codex ${thread}: ${item.message}`)
          else if (item.type === "tool_call" && item.tool === "image_generation" && thread) {
            for (const file of await this.#listPictures(thread)) {
              if (seen.has(file)) continue
              seen.add(file)
              options.onEvent({ type: "image", png: await fs.readFile(file) })
            }
          }
        } else if (event.type === "turn.completed") {
          outcome ??= { type: "done", total: { ...NO_USAGE, ...event.usage } }
        } else if (event.type === "turn.failed") {
          outcome ??= { type: "failed", message: event.error?.message ?? "the turn failed" }
        } else if (event.type === "error") {
          console.warn(`codex ${thread}: ${event.message}`)
        }
      }
    }
    const ending = new Promise<string>((resolve) => {
      child.once("error", (error) => resolve(error.message))
      child.once("close", (code, signal) => resolve(`codex exited (${signal ?? code}): ${stderr.trim().slice(-500)}`))
    })
    const exited = Promise.all([ending, read().catch((error: Error) => error.message)]).then(async ([exit, broken]) => {
      await fs.rm(profileFile, { force: true })
      options.onEvent(outcome ?? { type: "failed", message: broken ?? exit })
    })

    const signalAll = (name: "SIGTERM" | "SIGKILL") => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      try {
        process.kill(-child.pid, name)
      } catch {}
    }
    return {
      exited,
      stop() {
        outcome ??= { type: "failed", message: "stopped" }
        signalAll("SIGTERM")
        setTimeout(signalAll, KILL_AFTER_MS, "SIGKILL").unref()
      },
    }
  }

  #env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { CODEX_HOME: this.home }
    for (const name of PASSED_ENV) if (process.env[name]) env[name] = process.env[name]
    return env
  }

  #pictures(thread: string) {
    return path.join(this.home, "generated_images", thread)
  }

  async #listPictures(thread: string): Promise<string[]> {
    const dir = this.#pictures(thread)
    const names = await fs.readdir(dir).catch(() => [])
    return names.filter((name) => name.endsWith(".png")).map((name) => path.join(dir, name))
  }

  #call(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(this.#bin, args, { env: this.#env(), stdio: ["ignore", "pipe", "pipe"] })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk))
      child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk))
      child.once("error", (error) => resolve({ code: -1, stdout, stderr: error.message }))
      child.once("close", (code) => resolve({ code, stdout, stderr }))
    })
  }
}

function profileOf(options: RunOptions) {
  return {
    ...(options.effort ? { model_reasoning_effort: options.effort } : {}),
    ...(options.instructions ? { developer_instructions: options.instructions } : {}),
    ...(options.shell ? {} : { features: { shell_tool: false, unified_exec: false } }),
    ...(options.toolServer
      ? { mcp_servers: { client: { url: options.toolServer, required: true, tool_timeout_sec: 86_400, default_tools_approval_mode: "approve" } } }
      : {}),
  }
}

function parseLine(line: string): any {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}
