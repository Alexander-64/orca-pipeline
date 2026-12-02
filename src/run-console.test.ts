import { createInterface } from 'node:readline'
import { exec, spawn } from 'node:child_process'
import { appendFile, mkdtemp, mkdir, realpath, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assert, test } from 'orca/testing'
import { attemptCommand } from './attempt-console'
import { openRunConsole } from './run-console'
import { demoRun, demoDashboard } from './testData'

test('opens the selected paired run and historical attempt on the desktop without dispatching', async () => {
  const workspace = { ...demoDashboard.workspaces[0], hostId: 'runtime:build-host' }
  const run = { ...structuredClone(demoRun), controller: 'terminal' as const, backend: 'local' as const }
  run.tasks.build.history = [{ revision: 1, taskId: 'old', agent: 'cline', status: 'failed', attempts: [
    { dispatchId: 'old-attempt', agent: 'cline', status: 'failed', startedAt: run.createdAt }
  ] }]
  const calls: string[][] = []
  const client = { async call(args: string[]) {
    calls.push(args)
    return args[1] === 'create' ? { terminal: { handle: 'opened' } } : { focus: { navigated: true } }
  } }
  await openRunConsole(client, workspace, run)
  assert.ok(calls[0].includes('pipeline attach --run local-1'))
  assert.deepEqual(calls[1], ['terminal', 'switch', '--environment', 'build-host', '--terminal', 'opened'])
  await openRunConsole(client, workspace, run, 'old-attempt')
  assert.match(calls[2].at(-1)!, / old-attempt saved cline$/)
  await assert.rejects(() => openRunConsole(client, workspace, run, 'foreign'), /No recorded/)
  await assert.rejects(() => openRunConsole(client, { ...workspace, path: '/other' }, run), /workspace/)
  assert.equal(calls.length, 4)
})

test('attempt viewer limits output to its dispatch and the recorded Cline session', async () => {
  const project = await mkdtemp(join(tmpdir(), 'attempt-console-'))
  const session = '1796216608623_test'
  const id = 'attempt-1'
  const directory = join(project, '.agent-pipeline/runtime/attempts', id)
  const sessionDir = join(project, '.cline/data/sessions', session)
  try {
    await mkdir(directory, { recursive: true })
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(directory, 'events.jsonl'), [
      { id: 'foreign', kind: 'other.attempt' },
      { id, kind: 'worker.started' }, { id, kind: 'result', text: 'private report' },
      { id, kind: 'worker.finished', text: 'succeeded' }
    ].map(event => JSON.stringify(event)).join('\n') + '\n')
    await writeFile(join(directory, 'report.md'), 'Cline example/model-v2 · ' + session + '\nprivate report')
    await writeFile(join(sessionDir, session + '.json'), JSON.stringify({ cwd: await realpath(project) }))
    await writeFile(join(sessionDir, session + '.messages.json'), JSON.stringify({ messages: [{ content: [
      { type: 'text', text: 'private prompt' }, { type: 'tool_use', name: 'run_commands', arguments: 'private command' },
      { type: 'tool_result', name: 'run_commands', output: 'private value' }
    ] }] }))
    const { stdout } = await promisify(exec)(attemptCommand(id, false, true), { cwd: project, env: { ...process.env, HOME: project } })
    assert.match(stdout, /worker.finished succeeded/)
    assert.match(stdout, /Cline tool_use run_commands\n *Cline tool_result run_commands/)
    assert.ok(!/private|other\.attempt/.test(stdout))
  } finally { await rm(project, { recursive: true, force: true }) }
})

test('live Cline tools arrive before the result and a partial worker event is read once', async () => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'attempt-live-')))
  const id = 'live-attempt', marker = 'a'.repeat(32), session = Date.now() + '_test'
  const directory = join(project, '.agent-pipeline/runtime/attempts', id)
  const folder = join(project, '.cline/data/sessions', session)
  const events = join(directory, 'events.jsonl')
  const transcript = join(folder, session + '.messages.json')
  const record = (kind: string, text?: string) => JSON.stringify({ id, kind, text })
  try {
    await mkdir(directory, { recursive: true })
    await mkdir(folder, { recursive: true })
    await writeFile(join(directory, 'started.json'), JSON.stringify({ id, pid: process.pid }))
    await writeFile(join(folder, session + '.json'), JSON.stringify({ cwd: project, prompt: 'Attempt ' + marker + '. test' }))
    await writeFile(transcript, JSON.stringify({ messages: [] }))
    await writeFile(events, record('cline.session', JSON.stringify({ marker })) + '\n')
    const child = spawn('sh', ['-c', 'exec ' + attemptCommand(id, true, true)], {
      cwd: project, env: { ...process.env, HOME: project }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 9000
    })
    const seen: string[] = []
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        seen.push(line)
        if (line.includes('cline.session')) {
          await appendFile(events, record('worker.finished', 'succeeded'))
          await writeFile(transcript, JSON.stringify({ messages: [{ content: [{ type: 'tool_use', name: 'read_files' }] }] }))
        }
        if (line.includes('tool_use')) await appendFile(events, '\n')
      }
    } finally { child.kill() }
    const tool = seen.findIndex(line => line.includes('Cline tool_use read_files'))
    assert.ok(tool >= 0)
    assert.ok(seen.findIndex(line => line.includes('worker.finished succeeded')) > tool)
    assert.equal(seen.filter(line => line.includes('tool_use')).length, 1)
  } finally { await rm(project, { recursive: true, force: true }) }
})
