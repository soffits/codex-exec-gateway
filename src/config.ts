import path from "node:path"
import { fileURLToPath } from "node:url"

export interface Config {
  key: string
  host: string
  port: number
  dataDir: string
  codex: string
  maxRuns: number
  toolWaitMs: number
  keepDays: number
  imageDriver: string
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const key = env.GATEWAY_KEY ?? ""
  if (!key) throw new Error("GATEWAY_KEY is not set")
  return {
    key,
    host: env.HOST ?? "0.0.0.0",
    port: Number(env.PORT ?? 8080),
    dataDir: path.resolve(env.DATA_DIR ?? "data"),
    codex: env.CODEX_BIN ?? fileURLToPath(new URL("../node_modules/.bin/codex", import.meta.url)),
    maxRuns: Number(env.MAX_RUNS ?? 4),
    toolWaitMs: Number(env.TOOL_WAIT_MINUTES ?? 10) * 60_000,
    keepDays: Number(env.KEEP_DAYS ?? 14),
    imageDriver: env.IMAGE_DRIVER_MODEL ?? "",
  }
}
