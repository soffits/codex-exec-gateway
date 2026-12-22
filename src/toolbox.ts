import http from "node:http"
import type { AddressInfo } from "node:net"
import { randomUUID } from "node:crypto"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import type { Tool } from "./request.ts"

export interface Call {
  id: string
  tool: Tool
  input: string
  answer(result: CallToolResult): void
}

export interface Toolbox {
  url: string
  close(): void
}

export class ToolServer {
  #boxes = new Map<string, StreamableHTTPServerTransport>()
  #http = http.createServer((request, response) => {
    const box = this.#boxes.get(request.url?.split("/")[1] ?? "")
    if (box) void box.handleRequest(request, response)
    else response.writeHead(404).end()
  })

  async listen() {
    await new Promise<void>((resolve) => this.#http.listen(0, "127.0.0.1", resolve))
  }

  close() {
    this.#http.closeAllConnections()
    this.#http.close()
  }

  async open(tools: Tool[], onCall: (call: Call) => void): Promise<Toolbox> {
    const server = new Server({ name: "client", version: "1.0.0" }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.schema as { type: "object" } })),
    }))
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      const tool = tools.find((candidate) => candidate.name === params.name)
      if (!tool) return { isError: true, content: [{ type: "text" as const, text: `there is no tool ${params.name}` }] }
      return new Promise<CallToolResult>((answer) => {
        const input = tool.reply.type === "custom_tool_call" ? String(params.arguments?.input ?? "") : JSON.stringify(params.arguments ?? {})
        onCall({ id: `call_${randomUUID().replaceAll("-", "")}`, tool, input, answer })
      })
    })
    const id = randomUUID()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() })
    await server.connect(transport)
    this.#boxes.set(id, transport)
    const { port } = this.#http.address() as AddressInfo
    return {
      url: `http://127.0.0.1:${port}/${id}`,
      close: () => {
        this.#boxes.delete(id)
        void server.close()
      },
    }
  }
}
