import { attemptCommand } from './attempt-console'
import type { OrcaClient } from './cli'
import type { PipelineRun, Workspace } from './types'

export async function openRunConsole(client: Pick<OrcaClient, 'call'>, workspace: Workspace, run: PipelineRun, dispatch?: string) {
  if (run.controller !== 'terminal' || run.workspaceId !== workspace.id || run.workspacePath !== workspace.path || !/^[\w-]{1,160}$/.test(run.id)) {
    throw new Error('Choose a terminal run from this workspace')
  }
  let command = 'pipeline attach --run ' + run.id
  let title = 'Pipeline · ' + run.scenario.name
  if (dispatch !== undefined) {
    const attempt = Object.values(run.tasks).flatMap(task => [...task.attempts, ...(task.history ?? []).flatMap(revision => revision.attempts)])
      .find(attempt => attempt.dispatchId === dispatch)
    if (!attempt || run.backend !== 'local') throw new Error('No recorded executor attempt in this run')
    command = attemptCommand(dispatch, attempt.status === 'running', attempt.agent === 'cline')
    title = attempt.agent + ' · ' + dispatch.slice(0, 8)
  }
  const host = workspace.hostId ?? 'local'
  if (host !== 'local' && !host.startsWith('runtime:')) throw new Error('Choose a local or paired runtime')
  const env = ['--environment', host === 'local' ? host : host.slice('runtime:'.length)]
  const { terminal } = await client.call(['terminal', 'create', ...env, '--worktree', 'path:' + workspace.path, '--title', title, '--command', command])
  const handle = (terminal as { handle?: string })?.handle
  if (!handle) throw new Error('Orca returned no terminal handle')
  try {
    const { focus } = await client.call(['terminal', 'switch', ...env, '--terminal', handle])
    if (!(focus as { navigated?: boolean })?.navigated) throw new Error('Orca could not display the terminal tab')
  } catch (error) {
    await client.call(['terminal', 'close', ...env, '--terminal', handle]).catch(() => undefined)
    throw error
  }
  return { opened: true as const }
}
