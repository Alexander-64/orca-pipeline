import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pack, unpack, type PanelOperation } from '../packages/core/panel-wire'
import type { OrcaClient } from './cli'
import type { Workspace } from './types'

type Host = { id: string; name: string }
type Tree = {
  worktreeId: string
  repo: string
  path: string
  branch?: string
  displayName?: string
  workspaceKind?: string
  isMainWorktree?: boolean
  isArchived?: boolean
}
type TerminalRead = { tail: string[]; nextCursor: number; limited?: boolean }
const prefix = 'runtime:'

export function paired(workspace: Workspace) {
  return workspace.hostId?.startsWith(prefix) === true
}

export class PairedProjects {
  readonly projects = new Map<string, Workspace[]>()

  constructor(private readonly client: Pick<OrcaClient, 'call'>) {}

  async hosts(): Promise<Host[]> {
    const { hosts } = await this.client.call(['host', 'list'])
    return (Array.isArray(hosts) ? hosts : [])
      .filter(host => host.kind === 'environment')
      .map(({ id, name }) => ({ id, name }))
  }

  async select(id: string): Promise<Workspace[]> {
    const host = (await this.hosts()).find(host => host.id === id)
    if (!host) throw new Error('Choose an available paired host')
    const { worktrees } = await this.client.call(['worktree', 'ps', '--environment', id])
    const rows = (worktrees as Tree[]).filter(tree => !tree.isArchived && tree.path && tree.worktreeId)
    const projects = rows.map((tree): Workspace => {
      const label = tree.isMainWorktree ? tree.repo : tree.repo + ' / ' + (tree.displayName || tree.path.split('/').at(-1))
      return {
        id: prefix + id + '/' + tree.worktreeId,
        hostId: prefix + id,
        path: tree.path,
        name: host.name + ' / ' + label,
        branch: tree.branch ?? null,
        kind: tree.workspaceKind === 'folder' ? 'folder' : 'worktree'
      }
    })
    this.projects.set(id, projects)
    return projects
  }

  async ensureWorkspace(workspaceId?: string): Promise<void> {
    const host = workspaceId?.match(/^runtime:([^/]+)\//)?.[1]
    if (host && !this.projects.get(host)?.some(workspace => workspace.id === workspaceId)) {
      await this.select(host)
    }
  }

  async call<T>(workspace: Workspace, operation: PanelOperation): Promise<T> {
    if (!paired(workspace)) throw new Error('Choose a paired host')
    const environment = workspace.hostId!.slice(prefix.length)
    const token = randomUUID()
    const payload = pack({ path: workspace.path, operation })
    if (payload.length > 100_000) throw new Error('Project request is too large')
    // Only the encoded data enters the command. Short lines also fit canonical terminal input buffers.
    const command = "pipeline panel-request " + token + " '" + payload.match(/.{1,768}/g)!.join('\n') + "'"
    const { terminal } = await this.client.call([
      'terminal', 'create', '--environment', environment, '--worktree', 'path:' + workspace.path,
      '--title', 'Agent Pipeline', '--command', command
    ])
    const handle = (terminal as { handle?: string })?.handle
    if (!handle) throw new Error('Paired host returned no terminal')

    const args = ['--environment', environment, '--terminal', handle]
    const parts = new Map<number, string>()
    let cursor = 0
    try {
      const deadline = Date.now() + 108_000
      while (Date.now() < deadline) {
        const response = await this.client.call(['terminal', 'read', ...args, '--cursor', String(cursor), '--limit', '1000'])
        const batch = response.terminal as TerminalRead
        for (const line of batch.tail) {
          if (/pipeline: (?:command )?not found|command not found: pipeline/i.test(line)) {
            throw new Error('Install the matching pipeline CLI in the paired host terminal PATH.')
          }
          const match = line.trim().match(/^AP1\.([\da-f-]+)\.(\d+|end)\.([\w-]+)$/)
          if (!match || match[1] !== token) continue
          if (match[2] !== 'end') {
            parts.set(Number(match[2]), match[3])
            continue
          }
          const count = Number(match[3])
          if (parts.size !== count) throw new Error('Incomplete result from paired host')
          const encoded = Array.from({ length: count }, (_, index) => parts.get(index)).join('')
          const result = unpack<{ ok: boolean; value: T; error?: string }>(encoded)
          if (!result.ok) throw new Error(result.error || 'Project request failed')
          return result.value
        }
        cursor = batch.nextCursor
        if (!batch.limited) await sleep(350)
      }
      throw new Error('Paired host timed out. Check its pipeline installation and reopen project history.')
    } finally {
      await this.client.call(['terminal', 'close', ...args]).catch(() => undefined)
    }
  }
}
