import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject, projectCatalog, projectPreview } from './project-creation'

test('creates one folder across duplicate submissions and rejects a different owner or traversal', async t => {
  const home = await mkdtemp(join(tmpdir(), 'create-project-'))
  t.after(() => rm(home, {recursive:true, force:true}))
  const input = {name:'Проект 1', template:'blank', requestId:'project_attempt_123'}
  const attempts = await Promise.allSettled([createProject(input,home),createProject(input,home)])
  assert.ok(attempts.some(result => result.status === 'fulfilled'))
  const folder = await createProject(input,home)
  assert.equal(folder.kind,'folder')
  assert.ok((await lstat(join(folder.path,'pipelines'))).isDirectory())
  await assert.rejects(createProject({...input,requestId:'project_attempt_987'},home), /already in use/)
  await assert.rejects(createProject({...input,name:'../escape'},home), /project name/)
  await mkdir(join(home,'OrcaProjects','Existing'))
  await assert.rejects(createProject({...input,name:'Existing'},home), /already exists/)
})

test('prepares from a host template and keeps its command out of the panel catalog', async t => {
  const home = await mkdtemp(join(tmpdir(), 'template-project-'))
  t.after(() => rm(home, {recursive:true, force:true}))
  const config = join(home,'.config','agent-pipeline')
  await mkdir(config,{recursive:true})
  await writeFile(join(config,'projects.json'),JSON.stringify({templates:[{id:'example',label:'Example',command:[process.execPath,'-e',"require('fs').mkdirSync(process.argv[1]);require('fs').writeFileSync(process.argv[1]+'/result','prepared')"]}]}))
  assert.deepEqual((await projectCatalog(home)).templates,[{id:'example',label:'Example'}])
  const result = await createProject({name:'Example',template:'example',requestId:'project_template_123'},home)
  assert.equal(await readFile(join(result.path,'result'),'utf8'),'prepared')
})

test('pins a host preview and rejects stale or conflicting submissions', async t => {
  const home = await mkdtemp(join(tmpdir(), 'project-preview-'))
  t.after(() => rm(home, {recursive: true, force: true}))
  const config = join(home, '.config', 'agent-pipeline')
  await mkdir(config, {recursive: true})
  const factory = join(config, 'factory.cjs')
  await writeFile(factory, `
    const fs = require('node:fs');
    const [action, choice, revision, dest] = process.argv.slice(2);
    if (action === 'options') console.log(JSON.stringify([{id: 'first', label: 'First'}]));
    if (action === 'preview') console.log(JSON.stringify({revision: 'r1', lines: [choice]}));
    if (action === 'create') { fs.mkdirSync(dest); fs.writeFileSync(dest + '/choice', choice); }
  `)
  await writeFile(join(config, 'projects.json'), JSON.stringify({
    templates: [{id: 'sample', label: 'Sample', interactive: true, command: [process.execPath, factory]}],
  }))
  assert.deepEqual((await projectCatalog(home)).templates[0].options, [{id: 'first', label: 'First'}])
  const preview = await projectPreview('sample', 'first', home)
  assert.deepEqual(preview, {revision: 'r1', lines: ['first']})
  const request = {name: 'Example', template: 'sample', requestId: 'example-project-123', choice: 'first'}
  await assert.rejects(createProject(request, home), /Preview the project/)
  await assert.rejects(createProject({...request, revision: 'stale'}, home), /changed/)
  const created = await createProject({...request, revision: preview.revision}, home)
  assert.equal(await readFile(join(created.path, 'choice'), 'utf8'), 'first')
  assert.deepEqual(await createProject({...request, revision: preview.revision}, home), created)
  await assert.rejects(createProject({...request, choice: 'second', revision: preview.revision}, home), /already in use/)
})
