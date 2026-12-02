import { randomUUID } from 'node:crypto'

export type JsonStorage = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  keys?(): Promise<string[]>
  delete?(key: string): Promise<void>
}

type Manifest = { format: 'pipeline.chunks.v1'; generation: string; count: number }
const chunkLength = 32_000
function manifest(value: unknown): value is Manifest {
  const v = value as Partial<Manifest> | null
  return !!v && v.format === 'pipeline.chunks.v1' && typeof v.generation === 'string' && Number.isSafeInteger(v.count) && v.count! > 0
}
const chunkKey = (key: string, value: Manifest, index: number) => `${key}.${value.generation}.${index}`

// A journal and a snapshot reader can wrap the same store. Serialize recovery
// with writes so an in-flight generation is never mistaken for an abandoned one.
type Queue = { pending: Promise<void>; recovered: Set<string> }
const queues = new WeakMap<JsonStorage,Queue>()
const chunkSuffix = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.(0|[1-9]\d*)$/

// Orca limits each JSON value to 256 KiB. Keep existing inline values readable,
// and publish a large snapshot only after every immutable chunk is durable.
export class ChunkedJsonStorage {
  private readonly queue: Queue
  constructor(private readonly storage: JsonStorage) {
    this.queue = queues.get(storage) ?? {pending:Promise.resolve(),recovered:new Set<string>()}
    queues.set(storage,this.queue)
  }

  private async recover(key: string, current: unknown): Promise<void> {
    if (this.queue.recovered.has(key) || !this.storage.keys || !this.storage.delete) return
    const prefix = key + '.'
    for (const name of await this.storage.keys()) {
      if (!name.startsWith(prefix)) continue
      const chunk = chunkSuffix.exec(name.slice(prefix.length))
      if (chunk && (!manifest(current) || chunk[1] !== current.generation)) await this.storage.delete(name)
    }
    this.queue.recovered.add(key)
  }

  get(key: string): Promise<unknown> {
    const operation = this.queue.pending.then(() => this.read(key))
    this.queue.pending = operation.then(() => {}, () => {})
    return operation
  }

  private async read(key: string): Promise<unknown> {
    const value = await this.storage.get(key)
    await this.recover(key,value)
    if (!manifest(value)) return value
    const parts: string[] = []
    for (let index = 0; index < value.count; index++) {
      const part = await this.storage.get(chunkKey(key, value, index))
      if (typeof part !== 'string') throw new Error(`Incomplete stored snapshot: ${key}, chunk ${index}`)
      parts.push(part)
    }
    return JSON.parse(parts.join(''))
  }

  set(key: string, value: unknown): Promise<void> {
    const encoded = JSON.stringify(value)
    const operation = this.queue.pending.then(async () => {
      const previous = await this.storage.get(key)
      await this.recover(key,previous)
      let next: Manifest | undefined
      let written = 0
      try {
        if (Buffer.byteLength(encoded, 'utf8') <= 192_000) {
          await this.storage.set(key, JSON.parse(encoded))
        } else {
          next = { format: 'pipeline.chunks.v1', generation: randomUUID(), count: Math.ceil(encoded.length / chunkLength) }
          for (let index = 0; index < next.count; index++) {
            // At most six JSON bytes per UTF-16 code unit, including escaping.
            await this.storage.set(chunkKey(key, next, index), encoded.slice(index * chunkLength, (index + 1) * chunkLength))
            written++
          }
          await this.storage.set(key, next)
        }
      } catch (error) {
        if (next) await this.cleanup(key, { ...next, count: written })
        throw error
      }
      if (manifest(previous)) await this.cleanup(key, previous)
    })
    this.queue.pending = operation.catch(() => {})
    return operation
  }

  private async cleanup(key: string, value: Manifest): Promise<void> {
    for (let index = 0; index < value.count; index++) {
      // Cleanup cannot turn a committed write into an apparent failed write.
      await this.storage.delete?.(chunkKey(key, value, index)).catch(() => {})
    }
  }
}
