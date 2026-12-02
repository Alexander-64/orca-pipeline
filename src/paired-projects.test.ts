import { assert, test } from 'orca/testing'
import { PairedProjects } from './paired-projects'
import { pack, unpack, type PanelOperation } from '../packages/core/panel-wire'
import type { Workspace } from './types'

test('paired requests read correlated frames on the selected host and close just their terminal', async () => {
  const workspace: Workspace = { id: 'work', kind: 'folder', name: 'Work', path: '/work', branch: null, hostId: 'runtime:demo' }
  const calls: string[][] = []
  let token = ''
  const remote = new PairedProjects({ async call(args) {
    calls.push(args)
    assert.ok(args.includes('demo'))
    if (args[1] === 'create') {
      const command = args[args.indexOf('--command') + 1]
      const match = /^pipeline panel-request ([\da-f-]+) '([\w\s-]+)'$/.exec(command)!
      token = match[1]
      const input = unpack<{path:string;operation:PanelOperation}>(match[2].replace(/\s/g, ''))
      assert.deepEqual(input, {path:'/work',operation:{op:'files'}})
      return {terminal:{handle:'owned'}}
    }
    assert.ok(args.includes('owned'))
    if (args[1] === 'read') return { terminal: { nextCursor: 3, tail: [
      'AP1.other.0.noise', 'AP1.' + token + '.0.' + pack({ok:true,value:['build.yaml']}), 'AP1.' + token + '.end.1'
    ] } }
    return {}
  } })
  assert.deepEqual(await remote.call(workspace,{op:'files'}), ['build.yaml'])
  assert.deepEqual(calls.map(args => args[1]), ['create','read','close'])
})

test('a saved workspace selection survives a cold worker and an older host list', async () => {
  const calls: string[][] = []
  let current = 'first'
  const remote = new PairedProjects({ async call(args) {
    calls.push(args)
    if (args[0] === 'host') return { hosts: [{ kind: 'environment', id: 'alpha', name: 'Alpha' }] }
    assert.deepEqual(args, ['worktree', 'ps', '--environment', 'alpha'])
    return { worktrees: [{ worktreeId: current, repo: 'Project', path: '/project' }] }
  } })
  await remote.ensureWorkspace('local-worktree')
  assert.equal(calls.length, 0)
  await remote.ensureWorkspace('runtime:alpha/first')
  assert.equal(remote.projects.get('alpha')?.[0].id, 'runtime:alpha/first')
  await remote.ensureWorkspace('runtime:alpha/first')
  assert.equal(calls.length, 2)
  current = 'second'
  await remote.ensureWorkspace('runtime:alpha/second')
  assert.equal(remote.projects.get('alpha')?.[0].id, 'runtime:alpha/second')
  await remote.ensureWorkspace('runtime:alpha/removed')
  assert.deepEqual(remote.projects.get('alpha')?.map(w => w.id), ['runtime:alpha/second'])
})
