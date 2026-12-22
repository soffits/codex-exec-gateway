import http from "node:http"
import { timingSafeEqual, createHash } from "node:crypto"
import type { Config } from "./config.ts"
import { Failure, invalid } from "./failure.ts"
import type { Gateway } from "./gateway.ts"
import { drawImages, IMAGE_MODEL, imageFromFields, imageFromForm } from "./images.ts"
import { Reply } from "./reply.ts"
import { parseRequest } from "./request.ts"

const MAX_BODY = 64 * 1024 * 1024
const COMMIT_AFTER_MS = 10_000
const PING_MS = 15_000

export function createServer(config: Config, gateway: Gateway): http.Server {
  return http.createServer((request, response) => {
    const gone = new AbortController()
    response.once("close", () => {
      if (!response.writableFinished) gone.abort()
    })
    route(config, gateway, request, response, gone.signal).catch((error) => {
      const failure = error instanceof Failure ? error : new Failure(500, "internal_error", "internal error")
      if (failure !== error) console.error(error)
      if (gone.signal.aborted) return
      if (response.headersSent) response.end()
      else json(response, failure.status, { error: { type: failure.code, code: failure.code, message: failure.message } })
    })
  })
}

async function route(config: Config, gateway: Gateway, request: http.IncomingMessage, response: http.ServerResponse, gone: AbortSignal) {
  const path = (request.url ?? "/").split("?")[0]
  if (path === "/healthz") return json(response, 200, { ok: true, signed_in: await gateway.codex.signedIn(), shell: gateway.codex.sandboxed })
  if (!allowed(request.headers.authorization, config.key)) throw new Failure(401, "invalid_api_key", "wrong or missing API key")

  switch (`${request.method} ${path}`) {
    case "GET /v1/models":
      return json(response, 200, await modelList(gateway))
    case "POST /v1/responses":
      return respond(gateway, parseRequest(await readJson(request)), response, gone)
    case "POST /v1/images/generations":
      return json(response, 200, await drawImages(gateway, config.imageDriver, imageFromFields(await readJson(request)), gone))
    case "POST /v1/images/edits":
      return json(response, 200, await drawImages(gateway, config.imageDriver, await imageFromForm(await readForm(request)), gone))
  }
  throw new Failure(404, "not_found", `there is no ${request.method} ${path}`)
}

async function respond(gateway: Gateway, request: ReturnType<typeof parseRequest>, response: http.ServerResponse, gone: AbortSignal) {
  let sequence = 0
  const reply = new Reply(request.model, request.stream
    ? (event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence++ })}\n\n`)
    : undefined)
  const commit = () => {
    if (!request.stream || response.headersSent) return
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
    reply.open()
  }
  const committing = setTimeout(commit, COMMIT_AFTER_MS)
  const ping = setInterval(() => {
    if (response.headersSent && request.stream) response.write(": waiting\n\n")
  }, PING_MS)
  try {
    for await (const output of gateway.respond(request, gone)) {
      commit()
      if (output.type !== "end") reply.add(output)
      else {
        const finished = reply.finish(output.usage)
        if (request.stream) response.end()
        else json(response, 200, finished)
      }
    }
  } catch (error) {
    if (response.headersSent && error instanceof Failure) reply.fail(error)
    throw error
  } finally {
    clearTimeout(committing)
    clearInterval(ping)
  }
}

async function modelList(gateway: Gateway) {
  const chat = (await gateway.codex.models()).map((model) => ({
    id: model.slug,
    object: "model",
    owned_by: "openai",
    name: model.display_name,
    context_window: model.context_window,
    input_modalities: model.input_modalities.filter((kind) => kind === "text" || kind === "image"),
    output_modalities: ["text"],
    supported_reasoning_efforts: model.supported_reasoning_levels.map((level) => level.effort),
  }))
  return { object: "list", data: [...chat, { id: IMAGE_MODEL, object: "model", owned_by: "openai", output_modalities: ["image"] }] }
}

function allowed(header: string | undefined, key: string) {
  const digest = (text: string) => createHash("sha256").update(text).digest()
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${key}`))
}

async function readBody(request: http.IncomingMessage): Promise<Buffer<ArrayBuffer>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY) throw new Failure(413, "request_too_large", "the request is larger than 64 MB")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJson(request: http.IncomingMessage): Promise<unknown> {
  const body = await readBody(request)
  try {
    return JSON.parse(body.toString("utf8"))
  } catch {
    throw invalid("the body is not JSON")
  }
}

async function readForm(request: http.IncomingMessage): Promise<FormData> {
  const body = await readBody(request)
  return new Response(body, { headers: { "content-type": request.headers["content-type"] ?? "" } }).formData().catch(() => {
    throw invalid("the body is not a multipart form")
  })
}

function json(response: http.ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
}
