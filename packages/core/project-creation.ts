import { execFile } from 'node:child_process'
import { mkdir, lstat, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

import { RunStore } from '../runtime/store'
import type { RunSummary } from './types'

type Template = { id: string; label: string; command: string[]; interactive?: boolean; project?: boolean }
export type ProjectCatalog = { directory: string; templates: { id: string; label: string; options?: ProjectOption[]; profile?: ProjectProfile }[] }
export type SddMode = 'flow' | 'fix' | 'cr'
export type ProjectTrack = { track: string; filename: string; source: string }
export type ProjectProfile = {
  tracks: Record<SddMode, ProjectTrack>
  repositories: { id: string; ref: string; role: string }[]
  recentRuns?: RunSummary[]
  historyPaths: string[]
}
export type SddTask = { title: string; description: string; url?: string }
export type SddInput = { mode: SddMode; task?: SddTask }
export type ProjectOption = { id: string; label: string; mode?: SddMode; issueKey?: string }
export type ProjectPreview = { revision: string; lines: string[]; scenario?: string }
export type NewProject = { name: string; template: string; requestId: string; choice?: string; revision?: string; sdd?: SddInput }
export type CreatedProject = { path: string; kind: 'git' | 'folder' }
const invoke = promisify(execFile)
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

async function configuration(home: string): Promise<{directory: string; templates: Template[]}> {
  const file = join(home, '.config', 'agent-pipeline', 'projects.json')
  const defaults = { directory: join(home, 'OrcaProjects'), templates: [] }
  let source: string
  try { source = await readFile(file, 'utf8') }
  catch (error) { if (missing(error)) return defaults; throw error }
  const config = { ...defaults, ...JSON.parse(source) }
  if (typeof config.directory !== 'string' || !isAbsolute(config.directory) || !Array.isArray(config.templates)) throw new Error('Invalid project catalog: ' + file)
  const ids = new Set(['blank'])
  for (const t of config.templates) {
    if (!t || typeof t.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(t.id) || ids.has(t.id) || typeof t.label !== 'string' || !t.label.trim()
      || !Array.isArray(t.command) || !t.command.length || !t.command.every((s: unknown) => typeof s === 'string') || !isAbsolute(t.command[0])) throw new Error('Invalid project template: ' + file)
    ids.add(t.id)
  }
  return config
}

export async function projectCatalog(home = homedir()): Promise<ProjectCatalog> {
  const { directory, templates } = await configuration(home)
  return { directory, templates: await Promise.all(templates.map(async template => {
    const {id, label} = template
    if (!template.interactive) return {id, label}
    const details = template.project ? await inspectTemplate(template, ['catalog']) : undefined
    const options = details ? details.options : await inspectTemplate(template, ['options'])
    let profile: ProjectProfile | undefined
    if (details) {
      const { tracks, repositories, legacyWorkspaces } = details
      if (!['flow','fix','cr'].every(mode => typeof tracks?.[mode]?.source === 'string'
        && typeof tracks[mode].track === 'string' && typeof tracks[mode].filename === 'string')
        || !Array.isArray(repositories) || !repositories.every(row => [row?.id,row?.ref,row?.role].every(v => typeof v === 'string'))
        || !Array.isArray(legacyWorkspaces) || !legacyWorkspaces.every(path => typeof path === 'string' && isAbsolute(path)))
        throw new Error('Invalid SDD project configuration')
      const receipts = join(directory, '.project-requests')
      const names = await readdir(receipts).catch(error => { if (missing(error)) return []; throw error })
      const paths = new Set<string>(legacyWorkspaces)
      for (const name of names.filter(name => name.endsWith('.json'))) {
        const receipt = JSON.parse(await readFile(join(receipts,name),'utf8'))
        if (receipt.template === id && typeof receipt.created?.path === 'string') paths.add(receipt.created.path)
      }
      const historyPaths: string[] = []
      const recentRuns: RunSummary[] = []
      for (const path of paths) {
        const database = join(path,'.agent-pipeline','runtime','state.sqlite')
        if (await lstat(database).then(stat => stat.isFile(), error => {
          if (missing(error)) return false
          throw error
        })) {
          historyPaths.push(path)
          const store = new RunStore(database,true)
          try {
            for (const row of store.runPage(path,{},25)) recentRuns.push({...row,workspaceId:path,controller:'terminal'})
          } finally { store.close() }
        }
      }
      recentRuns.sort((a,b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      profile = {tracks,repositories,historyPaths,recentRuns:recentRuns.slice(0,25)}
    }
    if (!Array.isArray(options) || options.length > 1000 || !options.every(option => typeof option?.id === 'string' && option.id.length > 0 && typeof option.label === 'string') || new Set(options.map(o => o.id)).size !== options.length) throw new Error('Invalid project template options')
    return {id, label, ...(profile && {profile}), options: options.map(({id,label,mode,issueKey}: ProjectOption) => ({
      id, label,
      ...(['flow','fix','cr'].includes(mode ?? '') && {mode}),
      ...(typeof issueKey === 'string' && /^[A-Z][A-Z0-9]+-\d+$/.test(issueKey) && {issueKey}),
    }))}
  })) }
}

async function inspectTemplate(template: Template, args: string[]) {
  const result = await invoke(template.command[0], [...template.command.slice(1), ...args], {timeout:30000, maxBuffer:250000})
  return JSON.parse(result.stdout)
}

function sddArgs(input?: SddInput): string[] {
  if (input === undefined) return []
  if (!input || !['flow','fix','cr'].includes(input.mode)) throw new Error('Choose a valid SDD scenario.')
  const task = input.task
  if (task !== undefined && (!task || typeof task.title !== 'string' || !task.title.trim() || task.title.length > 255
    || typeof task.description !== 'string' || task.description.length > 12_000
    || task.url !== undefined && (typeof task.url !== 'string' || task.url.length > 500))) throw new Error('Invalid SDD task.')
  return ['--sdd', JSON.stringify({mode:input.mode, ...(task && {task:{title:task.title,description:task.description,url:task.url}})})]
}

export async function projectPreview(id: string, choice: string, home = homedir(), sdd?: SddInput): Promise<ProjectPreview> {
  const template = (await configuration(home)).templates.find(template => template.id === id && template.interactive)
  if (!template || typeof choice !== 'string' || !choice || choice.length > 300) throw new Error('Select a template option')
  const {revision,lines,scenario} = await inspectTemplate(template,['preview',choice,...sddArgs(sdd)])
  if (typeof revision !== 'string' || !revision || revision.length > 256 || !Array.isArray(lines) || !lines.length || !lines.every(s => typeof s === 'string')) throw new Error('Invalid template preview')
  if (scenario !== undefined && (typeof scenario !== 'string' || !/^[a-z0-9][a-z0-9_.-]*\.ya?ml$/i.test(scenario))) throw new Error('Invalid template scenario filename')
  if (sdd && !scenario) throw new Error('This host must provide the SDD scenario filename.')
  return {revision,lines,...(scenario && {scenario})}
}

export async function createProject(input: NewProject, home = homedir()): Promise<CreatedProject> {
  const name = input.name.trim().normalize('NFC')
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(name) || name.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw new Error('Choose a project name of 1–80 letters, numbers, spaces, dots, dashes or underscores.')
  if (!/^[A-Za-z0-9_-]{12,80}$/.test(input.requestId)) throw new Error('Invalid project request ID')
  const config = await configuration(home)
  const template = config.templates.find(t => t.id === input.template)
  if (!template && input.template !== 'blank') throw new Error('Unknown project template')
  if (input.sdd && !template?.interactive) throw new Error('Choose an interactive SDD product.')
  const taskArgs = sddArgs(input.sdd)
  await mkdir(config.directory, { recursive: true, mode: 0o700 })
  const directory = await realpath(config.directory)
  const destination = join(directory, name)
  const receipts = join(directory, '.project-requests')
  await mkdir(receipts, { recursive: true, mode: 0o700 })
  const file = join(receipts, name + '.json')
  try { await writeFile(file, JSON.stringify(input), { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const saved = JSON.parse(await readFile(file, 'utf8'))
    if (saved.requestId === input.requestId && saved.template === input.template && saved.choice === input.choice
      && saved.revision === input.revision && JSON.stringify(saved.sdd) === JSON.stringify(input.sdd)
      && saved.created && (await lstat(destination)).isDirectory()) return saved.created
    throw new Error('This project name is already in use. Select the existing project or choose another name.')
  }
  try {
    if (await lstat(destination).then(() => true, error => { if (missing(error)) return false; throw error })) throw new Error('The destination already exists: ' + destination)
    if (template) {
      // Only the host configuration can supply the executable and its arguments.
      const args = template.command.slice(1)
      if (template.interactive) {
        if (!input.choice || !input.revision) throw new Error('Preview the project before creating it')
        const preview = await projectPreview(template.id,input.choice,home,input.sdd)
        if (preview.revision !== input.revision) throw new Error('Project inputs changed. Preview again.')
        args.push('create',input.choice,input.revision)
      }
      await invoke(template.command[0], [...args, destination, ...taskArgs], { cwd: directory, timeout: 80000 })
    } else {
      await mkdir(destination, { mode: 0o700 })
      await mkdir(join(destination, 'pipelines'))
    }
    if (!(await lstat(destination)).isDirectory()) throw new Error('The template did not create a project directory')
    const git = await lstat(join(destination, '.git')).then(() => true, error => { if (missing(error)) return false; throw error })
    const created: CreatedProject = { path: destination, kind: git ? 'git' : 'folder' }
    const temporary = file + '.' + input.requestId
    await writeFile(temporary, JSON.stringify({ ...input, created }), { flag: 'wx', mode: 0o600 })
    await rename(temporary, file)
    return created
  } catch (error) {
    // The directory is never deleted on failure. A retry cannot replace an existing project.
    await unlink(file)
    throw error
  }
}
