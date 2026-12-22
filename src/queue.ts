export class Queue<T> {
  #items: T[] = []
  #waiting: ((item: T) => void) | null = null

  push(item: T) {
    const waiting = this.#waiting
    this.#waiting = null
    if (waiting) waiting(item)
    else this.#items.push(item)
  }

  next(): Promise<T>
  next(timeoutMs: number): Promise<T | undefined>
  next(timeoutMs?: number): Promise<T | undefined> {
    if (this.#items.length) return Promise.resolve(this.#items.shift())
    return new Promise((resolve) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        this.#waiting = null
        resolve(undefined)
      }, timeoutMs)
      this.#waiting = (item) => {
        clearTimeout(timer)
        resolve(item)
      }
    })
  }
}
