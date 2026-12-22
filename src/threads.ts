import fs from "node:fs/promises"
import path from "node:path"
import type { Usage } from "./codex.ts"

export interface Thread {
  id: string
  workspace: string
  total: Usage
  usedAt: number
}

export class Threads {
  #file: string
  #heads = new Map<string, Thread>()
  #saving: Promise<void> = Promise.resolve()

  constructor(dataDir: string) {
    this.#file = path.join(dataDir, "threads.json")
  }

  async load() {
    const text = await fs.readFile(this.#file, "utf8").catch(() => "{}")
    this.#heads = new Map(Object.entries(JSON.parse(text)))
  }

  take(head: string): Thread | undefined {
    const thread = this.#heads.get(head)
    if (thread) {
      this.#heads.delete(head)
      this.#save()
    }
    return thread
  }

  keep(head: string, thread: Thread) {
    this.#heads.set(head, thread)
    this.#save()
  }

  takeOlderThan(time: number): Thread[] {
    const old = [...this.#heads].filter(([, thread]) => thread.usedAt < time)
    for (const [head] of old) this.#heads.delete(head)
    if (old.length) this.#save()
    return old.map(([, thread]) => thread)
  }

  saved() {
    return this.#saving
  }

  #save() {
    this.#saving = this.#saving.then(async () => {
      const next = `${this.#file}.next`
      await fs.writeFile(next, JSON.stringify(Object.fromEntries(this.#heads)))
      await fs.rename(next, this.#file)
    }).catch((error) => console.error(`threads.json not saved: ${error.message}`))
  }
}
