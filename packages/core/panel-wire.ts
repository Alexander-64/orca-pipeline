import { gzipSync, gunzipSync } from 'node:zlib'
import type { Request } from './terminal-ipc'
import type { HistoryQuery } from './types'

export type PanelOperation =
  | { op: 'project-catalog' }
  | { op: 'project-preview'; template: string; choice: string; sdd?: import('./project-creation').SddInput }
  | { op: 'create-project'; input: import('./project-creation').NewProject }
  | { op: 'files' }
  | { op: 'open'; name: string }
  | { op: 'save'; name: string; source: string; previous: string | null }
  | { op: 'page'; query: HistoryQuery; limit: number }
  | { op: 'lookup'; id: string }
  | { op: 'request'; message: Request }

export function pack(value: unknown): string {
  return gzipSync(Buffer.from(JSON.stringify(value))).toString('base64url')
}
export function unpack<T>(encoded: string): T {
  if (encoded.length > 2_000_000 || !/^[\w-]+$/.test(encoded)) throw new Error('Invalid panel payload')
  return JSON.parse(gunzipSync(Buffer.from(encoded, 'base64url'), { maxOutputLength: 8_000_000 }).toString())
}
