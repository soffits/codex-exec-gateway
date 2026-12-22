#!/usr/bin/env node
/** Stands in for the Codex CLI: the last line of the prompt says what to do. */
import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { text } from "node:stream/consumers"
import { parse } from "smol-toml"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

const home = process.env.CODEX_HOME
const args = process.argv.slice(2)
const after = (flag) => args[args.indexOf(flag) + 1]
const print = (event) => console.log(JSON.stringify(event))
const note = (entry) => fs.appendFileSync(path.join(home, "calls.jsonl"), `${JSON.stringify(entry)}\n`)

if (args[0] === "sandbox" || args[0] === "login") process.exit(0)
if (args[0] === "delete") {
  note({ deleted: args.at(-1) })
  process.exit(0)
}
if (args[0] === "debug") {
  const model = (slug, visibility, efforts) => ({
    slug, visibility, display_name: slug.toUpperCase(), priority: 1, context_window: 1000, input_modalities: ["text", "image"],
    supported_reasoning_levels: efforts.map((effort) => ({ effort })),
  })
  print({ models: [model("gpt-test", "list", ["low", "high"]), model("gpt-hidden", "hide", [])] })
  process.exit(0)
}

const prompt = await text(process.stdin)
const profile = parse(fs.readFileSync(path.join(home, `${after("-p")}.config.toml`), "utf8"))
const resumed = args.includes("resume") ? after("resume") : undefined
note({ args, prompt, profile, env: Object.keys(process.env) })

const thread = resumed ?? randomUUID()
const turnsFile = path.join(home, `turns-${thread}`)
const turns = (fs.existsSync(turnsFile) ? Number(fs.readFileSync(turnsFile)) : 0) + 1
fs.writeFileSync(turnsFile, String(turns))
print({ type: "thread.started", thread_id: thread })
const say = (words) => print({ type: "item.completed", item: { type: "agent_message", text: words } })

const [order, ...rest] = prompt.trim().split("\n").at(-1).split(" ")
if (order === "HANG") await new Promise((resolve) => setTimeout(resolve, 60_000))
if (order === "FAIL") {
  print({ type: "turn.failed", error: { message: rest.join(" ") } })
  process.exit(1)
}
if (order === "CRASH") {
  console.error("something broke")
  process.exit(3)
}
if (order === "DRAW" || prompt.includes("image generation tool")) {
  const dir = path.join(home, "generated_images", thread)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${turns}.png`), `png ${turns}`)
  print({ type: "item.completed", item: { type: "tool_call", tool: "image_generation" } })
  say("done")
} else if (order === "CALL") {
  const client = new Client({ name: "fake-codex", version: "1" })
  await client.connect(new StreamableHTTPClientTransport(new URL(profile.mcp_servers.client.url)))
  const results = await Promise.all(rest.map((city) => client.callTool({ name: "weather", arguments: { city } })))
  say(results.map((result) => result.content[0].text).join(" + "))
  await client.close()
} else say(`echo ${order} ${rest.join(" ")}`.trim())
print({ type: "turn.completed", usage: { input_tokens: 10 * turns, cached_input_tokens: 4 * turns, output_tokens: 2 * turns, reasoning_output_tokens: turns } })
