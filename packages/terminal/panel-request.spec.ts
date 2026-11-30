import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { pack, unpack, type PanelOperation } from '../core/panel-wire'

test('paired project requests bind to the terminal cwd and retain repository file guards', async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'pipeline-project-')))
  t.after(() => rm(path, {recursive:true, force:true}))
  const token = randomUUID()
  async function call(operation: PanelOperation, expected = path) {
    const {stdout} = await promisify(execFile)(process.execPath, [
      'bin/pipeline.mjs', 'panel-request', token, pack({path:expected, operation}), '-C', path
    ])
    const rows = stdout.trim().split('\n')
    const end = rows.pop()
    assert.equal(end, 'AP1.' + token + '.end.' + rows.length)
    const parts = rows.map((row, index) => {
      const prefix = 'AP1.' + token + '.' + index + '.'
      assert.ok(row.startsWith(prefix))
      return row.slice(prefix.length)
    })
    return unpack<{ok:boolean; value?:unknown; error?:string}>(parts.join(''))
  }
  await mkdir(join(path, 'pipelines'))
  await writeFile(join(path, 'pipelines', 'review.yaml'), '# hello\n')
  assert.deepEqual(await call({op:'files'}), {ok:true,value:['review.yaml']})
  assert.deepEqual(await call({op:'open',name:'review.yaml'}), {ok:true,value:'# hello\n'})
  assert.equal((await call({op:'open',name:'../private'})).ok, false)
  const scenario = 'name: review\nobjective: test\nsteps:\n  - id: check\n    title: Check\n    agent: pi\n    spec: Check repository\n    acceptance: [pwd]\n'
  const saves = await Promise.all(['first', 'second'].map(label => call({
    op:'save', name:'review.yaml', source:scenario + '# ' + label + '\n', previous:'# hello\n'
  })))
  assert.equal(saves.filter(result => result.ok).length, 1, JSON.stringify(saves))
  assert.equal((await call({op:'files'}, path + '-other')).ok, false)
  assert.equal((await call({op:'request',message:{id:token,command:'serve'}})).ok, false)
})
