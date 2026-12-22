import { readConfig } from "./config.ts"
import { Gateway } from "./gateway.ts"
import { createServer } from "./server.ts"

const config = readConfig()
const gateway = new Gateway(config)
await gateway.start()
const server = createServer(config, gateway)
server.requestTimeout = 0
server.listen(config.port, config.host, async () => {
  console.log(`listening on ${config.host}:${config.port}; signed in: ${await gateway.codex.signedIn()}; Codex's shell: ${gateway.codex.sandboxed ? "on" : "off, its sandbox can't start here"}`)
})

for (const name of ["SIGTERM", "SIGINT"] as const) {
  process.once(name, async () => {
    server.close()
    await gateway.stop()
    process.exit(0)
  })
}
