import { Failure, invalid } from "./failure.ts"
import type { Gateway } from "./gateway.ts"
import type { Request } from "./request.ts"

export const IMAGE_MODEL = "gpt-image-2"

export interface ImageRequest {
  prompt: string
  n: number
  size?: string
  quality?: string
  background?: string
  images: string[]
}

export async function imageFromForm(form: FormData): Promise<ImageRequest> {
  if (form.get("mask")) throw invalid("mask is not supported: describe the area to change in the prompt")
  const files = [...form.getAll("image"), ...form.getAll("image[]")].filter((entry) => typeof entry !== "string")
  const images = await Promise.all(files.map(async (file) => `data:${file.type || "image/png"};base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}`))
  if (!images.length) throw invalid("image is missing")
  return imageFromFields(Object.fromEntries([...form].filter(([, value]) => typeof value === "string")), images)
}

export function imageFromFields(fields: any, images: string[] = []): ImageRequest {
  if (typeof fields?.prompt !== "string" || !fields.prompt.trim()) throw invalid("prompt is missing")
  const n = Number(fields.n ?? 1)
  if (!Number.isInteger(n) || n < 1 || n > 10) throw invalid("n must be 1 to 10")
  const given = (name: string) => (fields[name] && fields[name] !== "auto" ? { [name]: String(fields[name]) } : {})
  return { prompt: fields.prompt, n, images, ...given("size"), ...given("quality"), ...given("background") }
}

export async function drawImages(gateway: Gateway, driver: string, request: ImageRequest, signal: AbortSignal) {
  const pictures: string[] = []
  let words = ""
  for await (const output of gateway.respond(await drawingRequest(gateway, driver, request), signal)) {
    if (output.type === "image") pictures.push(output.png.toString("base64"))
    if (output.type === "message") words = output.text
  }
  if (!pictures.length) throw new Failure(502, "no_image", `Codex drew no image: ${words.slice(0, 500)}`)
  return { created: Math.floor(Date.now() / 1000), output_format: "png", data: pictures.map((b64_json) => ({ b64_json })) }
}

async function drawingRequest(gateway: Gateway, driver: string, { prompt, n, size, quality, background, images }: ImageRequest): Promise<Request> {
  const model = driver || (await gateway.codex.models())[0]?.slug
  if (!model) throw new Failure(503, "no_model", "Codex offers no model")
  const wishes = [size && `Size: ${size}.`, quality && `Quality: ${quality}.`, background && `Background: ${background}.`].filter(Boolean).join(" ")
  const text = [
    images.length
      ? `Edit the attached image${images.length > 1 ? "s" : ""} with your image generation tool${n > 1 ? `, making ${n} separate results` : ""}.`
      : `Make ${n > 1 ? `${n} separate images` : "one image"} with your image generation tool${n > 1 ? ", one call for each" : ""}.`,
    "Pass the description below on as it is, without adding to it or asking anything. Afterwards answer only \"done\".",
    wishes,
    `Description:\n${prompt}`,
  ].filter(Boolean).join("\n\n")
  return { model, stream: false, instructions: "", steps: [{ kind: "user", text, images }], tools: [], effort: "low" }
}
