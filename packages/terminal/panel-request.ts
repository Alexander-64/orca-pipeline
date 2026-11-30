import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { createProject, projectCatalog, projectPreview } from '../core/project-creation'
import { RunStore } from '../runtime/store'
import { request } from '../core/terminal-ipc'
import { pack, unpack, type PanelOperation } from '../core/panel-wire'
import { listScenarios, openScenario, saveScenario } from '../../src/scenarioFiles'
import type { PipelineRun, Workspace } from '../core/types'

export async function panelRequest(path: string, token: string, payload: string, wake: (path: string) => Promise<void>) {
  if (!/^[a-f0-9-]{36}$/.test(token)) throw new Error('Invalid panel request ID')
  async function execute() {
    const input = unpack<{ path: string; operation: PanelOperation }>(payload.replace(/\s/g, ''))
    if (input.path !== path) throw new Error('The terminal opened in a different project')
    const op = input.operation
    const workspace: Workspace = { id: path, name: path, kind: 'folder', branch: null, path, hostId: 'local' }
    switch (op.op) {
      case 'project-preview': return projectPreview(op.template,op.choice,undefined,op.sdd)
      case 'project-catalog': return projectCatalog()
      case 'create-project': return createProject(op.input)
      case 'files': return listScenarios(workspace)
      case 'open': return openScenario(workspace, op.name)
      case 'save': {
        // Paired terminals are separate processes. Keep the old-content check and rename in one critical section.
        const state = join(path, '.agent-pipeline', 'runtime')
        await mkdir(state, { recursive: true, mode: 0o700 })
        const lock = new DatabaseSync(join(state, 'scenario-edits.sqlite'))
        try {
          lock.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
          await saveScenario(workspace, op.name, op.source, op.previous)
          return true
        } finally {
          lock.close()
        }
      }
      case 'request': {
        const msg = op.message
        if (!['run','pause','resume','retry','stop','approve','assign','send','recover'].includes(msg.command)) throw new Error('Unsupported runtime action')
        if (msg.command === 'run' && msg.backend !== 'local') throw new Error('Choose project executors')
        await wake(path)
        return request(path, msg, 100_000)
      }
      case 'page':
      case 'lookup': {
        const file = join(path, '.agent-pipeline', 'runtime', 'state.sqlite')
        if (!existsSync(file)) return op.op === 'page' ? [] : null
        const store = new RunStore(file, true)
        try {
          if (op.op === 'page') return store.runPage(path, op.query, Math.max(1, Math.min(100, op.limit)))
          const run = store.get<PipelineRun>('run:' + op.id)
          if (!run || run.workspacePath !== path || run.id !== op.id) return null
          return { ...run, backend: store.get<{backend?: string}>('native-run:' + run.runId)?.backend ?? 'local' }
        } finally { store.close() }
      }
      default: throw new Error('Unknown panel operation')
    }
  }
  let response
  try { response = pack({ ok: true, value: await execute() }) }
  catch (error) { response = pack({ ok: false, error: error instanceof Error ? error.message : 'Project request failed' }) }
  // Each record carries its sequence so a truncated terminal tail is detectable.
  const parts = response.match(/.{1,256}/g) ?? []
  for (const [i, part] of parts.entries()) console.log('AP1.' + token + '.' + i + '.' + part)
  console.log('AP1.' + token + '.end.' + parts.length)
}
