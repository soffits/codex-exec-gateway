import assert from "node:assert/strict"
import fs from "node:fs/promises"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { readConfig } from "../src/config.ts"
import { Gateway } from "../src/gateway.ts"
import { createServer } from "../src/server.ts"

const PIXEL = "data:image/png;base64,AAAA"
const WEATHER = { type: "function", name: "weather", parameters: { type: "object", properties: { city: { type: "string" } } } }
const user = (text: string, ...images: string[]) => ({
  type: "message", role: "user",
  content: [{ type: "input_text", text }, ...images.map((image_url) => ({ type: "input_image", image_url }))],
})
const result = (call: any, output: string) => ({ type: "function_call_output", call_id: call.call_id, output })

async function start(env: Record<string, string> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-exec-gateway-"))
  const config = readConfig({ GATEWAY_KEY: "key", DATA_DIR: dir, CODEX_BIN: fileURLToPath(new URL("fake-codex.mjs", import.meta.url)), ...env })
  const gateway = new Gateway(config)
  await gateway.start()
  const server = createServer(config, gateway).listen(0, "127.0.0.1")
  await new Promise((resolve) => server.once("listening", resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  after(async () => {
    server.closeAllConnections()
    server.close()
    await gateway.stop()
    await fs.rm(dir, { recursive: true, force: true })
  })
  const send = (route: string, body: unknown, signal?: AbortSignal) =>
    fetch(base + route, { method: "POST", headers: { authorization: "Bearer key", "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) })
  return {
    base, dir, send,
    async ask(input: unknown, more: object = {}) {
      const response = await send("/v1/responses", { model: "gpt-test", input, ...more })
      const body: any = await response.json()
      return { status: response.status, body, output: body.output ?? [], text: body.output?.find((item: any) => item.type === "message")?.content[0].text }
    },
    async calls(): Promise<any[]> {
      const text = await fs.readFile(path.join(dir, "codex", "calls.jsonl"), "utf8").catch(() => "")
      return text.split("\n").filter(Boolean).map((line) => JSON.parse(line))
    },
  }
}

async function until<T>(look: () => Promise<T | undefined | false>): Promise<T> {
  for (let tries = 0; tries < 100; tries++) {
    const found = await look()
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error("it never happened")
}

test("a second turn resumes the thread and reports only its own usage", async () => {
  const gw = await start()
  const first = await gw.ask([user("one")], { instructions: "be kind" })
  assert.equal(first.text, "echo one")
  const second = await gw.ask([user("one"), ...first.output, user("two")], { instructions: "be kind" })
  assert.equal(second.text, "echo two")
  assert.equal(second.body.usage.input_tokens, 10)
  const [a, b] = await gw.calls()
  assert.ok(!a.args.includes("resume"))
  assert.ok(b.args.includes("resume"))
  assert.equal(b.prompt, "two")
  assert.equal(a.profile.developer_instructions, "be kind")
})

test("an edited conversation, other instructions or another picture start a new thread with the history", async () => {
  const gw = await start()
  const first = await gw.ask([user("one", PIXEL)])
  for (const [input, more] of [
    [[user("ONE", PIXEL), ...first.output, user("two")], {}],
    [[user("one", PIXEL), ...first.output, user("two")], { instructions: "new" }],
    [[user("one", "data:image/png;base64,BBBB"), ...first.output, user("two")], {}],
  ] as const) await gw.ask(input, more)
  for (const call of (await gw.calls()).slice(1)) {
    assert.ok(!call.args.includes("resume"))
    assert.match(call.prompt, /<assistant>\necho .+\n<\/assistant>[^]*\ntwo$/)
  }
})

test("client tools: parallel calls go out together and the turn goes on with their results", async () => {
  const gw = await start()
  const input = [user("CALL Oslo Rome")]
  const first = await gw.ask(input, { tools: [WEATHER] })
  const calls = first.output.filter((item: any) => item.type === "function_call")
  assert.deepEqual(calls.map((call: any) => JSON.parse(call.arguments).city).sort(), ["Oslo", "Rome"])
  const answers = calls.map((call: any) => result(call, `${JSON.parse(call.arguments).city} is fine`))
  const second = await gw.ask([...input, ...first.output, ...answers], { tools: [WEATHER] })
  assert.equal(second.text, "Oslo is fine + Rome is fine")
  const third = await gw.ask([...input, ...first.output, ...answers, ...second.output, user("bye")], { tools: [WEATHER] })
  assert.equal(third.text, "echo bye")
  const runs = await gw.calls()
  assert.equal(runs.length, 2)
  assert.ok(runs[1].args.includes("resume"))
})

test("Codex's shell is off when the client brings tools, and on otherwise", async () => {
  const gw = await start()
  await gw.ask("plain")
  await gw.ask("tools", { tools: [WEATHER] })
  const [plain, tools] = await gw.calls()
  assert.ok(plain.args.includes("workspace-write"))
  assert.equal(plain.profile.features, undefined)
  assert.ok(tools.args.includes("read-only"))
  assert.deepEqual(tools.profile.features, { shell_tool: false, unified_exec: false })
})

test("a result that comes after the wait ran out still gets an answer", async () => {
  const gw = await start({ TOOL_WAIT_MINUTES: "0.002" })
  const input = [user("CALL Oslo")]
  const first = await gw.ask(input, { tools: [WEATHER] })
  await until(async () => (await gw.calls()).find((call) => call.deleted))
  const call = first.output.find((item: any) => item.type === "function_call")
  const second = await gw.ask([...input, ...first.output, result(call, "sunny")], { tools: [WEATHER] })
  assert.equal(second.status, 200)
  assert.match((await gw.calls()).at(-1).prompt, /<tool_result id="[^"]+">\nsunny\n<\/tool_result>$/)
})

test("a full gateway drops a turn that waits for its client, but not one that runs", async () => {
  const gw = await start({ MAX_RUNS: "1" })
  await gw.ask([user("CALL Oslo")], { tools: [WEATHER] })
  assert.equal((await gw.ask("next")).text, "echo next")
  const hang = new AbortController()
  const hanging = gw.send("/v1/responses", { model: "gpt-test", input: "HANG" }, hang.signal).catch(() => {})
  await until(async () => (await gw.calls()).some((call) => call.prompt === "HANG"))
  assert.equal((await gw.ask("busy")).status, 429)
  hang.abort()
  await hanging
})

test("a client that goes away stops Codex and its thread is deleted", async () => {
  const gw = await start()
  const gone = new AbortController()
  const asking = gw.send("/v1/responses", { model: "gpt-test", input: "HANG", stream: true }, gone.signal).catch(() => {})
  await until(async () => (await fs.readdir(path.join(gw.dir, "codex"))).some((name) => name.startsWith("turns-")))
  await new Promise((resolve) => setTimeout(resolve, 100))
  gone.abort()
  await asking
  await until(async () => (await gw.calls()).find((call) => call.deleted))
  await until(async () => (await fs.readdir(path.join(gw.dir, "workspaces"))).length === 0)
  assert.ok(!(await fs.readdir(path.join(gw.dir, "codex"))).some((name) => name.startsWith("run-")))
})

test("pictures: in a chat, from the images endpoint and as an edit", async () => {
  const gw = await start()
  const first = await gw.ask([user("DRAW")])
  const drawn = (reply: any) => reply.output.filter((item: any) => item.type === "image_generation_call").map((item: any) => Buffer.from(item.result, "base64").toString())
  assert.deepEqual(drawn(first), ["png 1"])
  const text = first.output.filter((item: any) => item.type === "message")
  assert.deepEqual(drawn(await gw.ask([user("DRAW"), ...text, user("DRAW")])), ["png 2"])

  const made: any = await (await gw.send("/v1/images/generations", { prompt: "a cat", size: "1024x1024" })).json()
  assert.equal(Buffer.from(made.data[0].b64_json, "base64").toString(), "png 1")
  const form = new FormData()
  form.set("prompt", "bigger")
  form.set("image", new Blob(["x"], { type: "image/png" }), "x.png")
  const edited = await fetch(`${gw.base}/v1/images/edits`, { method: "POST", headers: { authorization: "Bearer key" }, body: form })
  assert.equal(edited.status, 200)
  const calls = await gw.calls()
  assert.match(calls.at(-2).prompt, /Size: 1024x1024\.[^]*Description:\na cat$/)
  assert.ok(calls.at(-1).args.includes("-i"))
})

test("errors come back in OpenAI's shape", async () => {
  const gw = await start()
  const cases = [
    ["FAIL You've hit your usage limit.", {}, 429, "rate_limit_exceeded"],
    ["CRASH", {}, 502, "codex_error"],
    ["hi", { model: "gpt-hidden" }, 404, "model_not_found"],
    ["hi", { reasoning: { effort: "ultra" } }, 400, "invalid_request_error"],
    ["hi", { previous_response_id: "resp_1" }, 400, "invalid_request_error"],
  ] as const
  for (const [input, more, status, code] of cases) {
    const reply = await gw.ask(input, more)
    assert.deepEqual([reply.status, reply.body.error.code], [status, code])
  }
  assert.equal((await fetch(`${gw.base}/v1/models`)).status, 401)
})

test("streams the events a Responses client expects", async () => {
  const gw = await start()
  const text = await (await gw.send("/v1/responses", { model: "gpt-test", input: "hi", stream: true })).text()
  const events = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)))
  assert.equal(events[0].type, "response.created")
  assert.equal(events.at(-1).type, "response.completed")
  assert.equal(events.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta).join(""), "echo hi")
  assert.deepEqual(events.map((event) => event.sequence_number), events.map((_, n) => n))
})

test("Codex never sees the gateway's key", async () => {
  process.env.GATEWAY_KEY = "key"
  const gw = await start()
  await gw.ask("hi")
  assert.ok(!(await gw.calls())[0].env.includes("GATEWAY_KEY"))
})
