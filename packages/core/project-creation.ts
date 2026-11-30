import { execFile } from 'node:child_process'
import { mkdir, lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

type Template = { id: string; label: string; command: string[]; interactive?: boolean }
export type ProjectCatalog = { directory: string; templates: { id: string; label: string; options?: ProjectOption[] }[] }
export type ProjectOption = { id: string; label: string }
export type ProjectPreview = { revision: string; lines: string[] }
export type NewProject = { name: string; template: string; requestId: string; choice?: string; revision?: string }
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
    const options = await inspectTemplate(template, ['options'])
    if (!Array.isArray(options) || options.length > 1000 || !options.every(option => typeof option?.id === 'string' && option.id.length > 0 && typeof option.label === 'string') || new Set(options.map(o => o.id)).size !== options.length) throw new Error('Invalid project template options')
    return {id, label, options: options.map(({id,label}) => ({id,label}))}
  })) }
}

async function inspectTemplate(template: Template, args: string[]) {
  const result = await invoke(template.command[0], [...template.command.slice(1), ...args], {timeout:30000, maxBuffer:250000})
  return JSON.parse(result.stdout)
}

export async function projectPreview(id: string, choice: string, home = homedir()): Promise<ProjectPreview> {
  const template = (await configuration(home)).templates.find(template => template.id === id && template.interactive)
  if (!template || typeof choice !== 'string' || !choice || choice.length > 300) throw new Error('Select a template option')
  const {revision,lines} = await inspectTemplate(template,['preview',choice])
  if (typeof revision !== 'string' || !revision || revision.length > 256 || !Array.isArray(lines) || !lines.length || !lines.every(s => typeof s === 'string')) throw new Error('Invalid template preview')
  return {revision,lines}
}

export async function createProject(input: NewProject, home = homedir()): Promise<CreatedProject> {
  const name = input.name.trim().normalize('NFC')
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(name) || name.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw new Error('Choose a project name of 1–80 letters, numbers, spaces, dots, dashes or underscores.')
  if (!/^[A-Za-z0-9_-]{12,80}$/.test(input.requestId)) throw new Error('Invalid project request ID')
  const config = await configuration(home)
  const template = config.templates.find(t => t.id === input.template)
  if (!template && input.template !== 'blank') throw new Error('Unknown project template')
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
    if (saved.requestId === input.requestId && saved.template === input.template && saved.choice === input.choice && saved.revision === input.revision && saved.created && (await lstat(destination)).isDirectory()) return saved.created
    throw new Error('This project name is already in use. Select the existing project or choose another name.')
  }
  try {
    if (await lstat(destination).then(() => true, error => { if (missing(error)) return false; throw error })) throw new Error('The destination already exists: ' + destination)
    if (template) {
      // Only the host configuration can supply the executable and its arguments.
      const args = template.command.slice(1)
      if (template.interactive) {
        if (!input.choice || !input.revision) throw new Error('Preview the project before creating it')
        const preview = await projectPreview(template.id,input.choice,home)
        if (preview.revision !== input.revision) throw new Error('Project inputs changed. Preview again.')
        args.push('create',input.choice,input.revision)
      }
      await invoke(template.command[0], [...args, destination], { cwd: directory, timeout: 80000 })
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
