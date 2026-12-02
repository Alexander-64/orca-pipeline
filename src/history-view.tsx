import { atom, Badge, Box, Button, Callout, Input, List, ListItem, plugin, read, Row, Select, set, Stack, Text, update } from 'orca'
import { translate, type Language, type Message } from './i18n'
import type { PipelineRun, RunSummary, Workspace } from './types'

const expanded = atom(false)
const project = atom('')
const status = atom('')
const search = atom('')
const rows = atom<RunSummary[]>([])
const more = atom(false)
const loading = atom(false)
const error = atom('')
let revision = 0
const statuses = { running: 'Running', paused: 'Paused', done: 'Completed', failed: 'Error', cancelled: 'Cancelled' } as const

const legacy = atom<Record<string, RunSummary>>({})
const pending = atom<Record<string, boolean>>({})
const keyOf = (item: RunSummary) => item.workspaceId + '\n' + item.id

// A paired host may still run a CLI that returns only the original history fields.
export async function fillLegacyHistory(items: RunSummary[]) {
  const missing = items.filter(item => !item.progress && item.workspaceId.startsWith('runtime:'))
  async function next() {
    for (let item = missing.shift(); item; item = missing.shift()) {
      const key = keyOf(item)
      const cached = read(legacy)[key]
      if (read(pending)[key] || (cached?.status === item.status && ['done','cancelled'].includes(item.status))) continue
      update(pending, prev => ({ ...prev, [key]: true }))
      try {
        const summary = await plugin.request('history.summary', { workspaceId: item.workspaceId, id: item.id })
        if (keyOf(summary) === key) update(legacy, prev => ({ ...prev, [key]: summary }))
      } catch { /* The row remains selectable if this host is offline. */ }
      finally { update(pending, prev => { const flags = { ...prev }; delete flags[key]; return flags }) }
    }
  }
  await Promise.all([next(), next()])
}

type HistoryContext = {
  item: RunSummary; language: Language; workspaces: Workspace[]; hosts?: {id:string;name:string}[]; host?: string; live?: RunSummary
}

export function historyMetadata({ item, language, workspaces, hosts, host, live }: HistoryContext) {
  const t = (key: Message, ...args: unknown[]) => translate(language, key, ...args)
  const key = keyOf(item)
  let current = item.progress ? item : read(legacy)[key] ?? item
  if (live && keyOf(live) === key && (!current.updatedAt || (live.updatedAt ?? '') >= current.updatedAt)) current = live
  const workspace = workspaces.find(w => w.id === item.workspaceId)
  const hostId = (workspace?.hostId ?? item.workspaceId.match(/^runtime:([^/]+)\//)?.[1] ?? host ?? (workspace ? 'local' : '')).replace(/^runtime:/,'')
  const hostName = hostId === 'local' ? t('This machine') : hosts?.find(h => h.id === hostId)?.name ?? (hostId || t('Unknown host'))
  const progress = current.progress
  const waiting = current.status === 'running' && progress?.awaitingApproval
  const tone: 'warning' | 'success' | 'danger' | 'accent' | 'neutral' = waiting || current.status === 'paused' ? 'warning' : current.status === 'done' ? 'success'
    : current.status === 'failed' ? 'danger' : current.status === 'running' ? 'accent' : 'neutral'
  const status = waiting ? 'Awaiting approval' : current.status === 'done' ? 'Succeeded' : statuses[current.status]
  return {
    hostName, tone,
    status: t(status), shortStatus: waiting ? t('Approval') : current.status === 'done' ? '✓ OK' : t(status),
    count: progress ? `${progress.passed}/${progress.total}` : read(pending)[key] ? '…' : '—',
    countLabel: progress ? t('{0}/{1} steps passed', progress.passed, progress.total)
      : t(read(pending)[key] ? 'Loading step count…' : 'Step count unavailable')
  }
}

function HistoryLabels(context: HistoryContext) {
  const meta = historyMetadata(context)
  return <Row gap="xs" wrap>
    <Badge>{meta.hostName}</Badge><Badge tone={meta.tone}>{meta.status}</Badge><Badge>{meta.countLabel}</Badge>
  </Row>
}

export function HistoryOption({ name, item, meta }: { name: string; item: RunSummary; meta: ReturnType<typeof historyMetadata> }) {
  return <Row align="center" gap="xs" wrap={false}>
    <Box grow minWidth={0}><Text size="sm" truncate>{name}</Text></Box>
    <Text size="xs" muted>{item.id.slice(-6)}</Text>
    <Badge>{meta.hostName}</Badge><Badge tone={meta.tone}>{meta.shortStatus}</Badge><Badge>{meta.count}</Badge>
  </Row>
}

async function loadPage(scope?: {host:string;projectId:string}, append = false) {
  const request = ++revision
  const existing = append ? read(rows) : []
  const last = existing.at(-1)
  set(loading, true); set(error, ''); set(more, false)
  if (!append) set(rows, [])
  try {
    const result = await plugin.request('history.list', {
      ...(scope ?? (read(project) ? { workspaceId: read(project) } : {})),
      ...(read(status) ? { status: read(status) } : {}),
      ...(read(search).trim() ? { search: read(search).trim() } : {}),
      ...(last ? { before: { id: last.id, createdAt: last.createdAt } } : {})
    })
    if (request !== revision) return
    set(rows, [...existing, ...result.rows]); set(more, result.more); void fillLegacyHistory(result.rows)
  } catch (cause) {
    if (request === revision) { set(error, String(cause)); set(more, append) }
  } finally { if (request === revision) set(loading, false) }
}

export function HistoryBrowser({ language, workspaces, current, open, scope, projectLabel, hosts, live }: { hosts?: {id:string;name:string}[]; live?: RunSummary[]; scope?: {host:string;projectId:string}; projectLabel?:string; current?: string; language: Language; workspaces: Workspace[]; open: (run: PipelineRun) => void }) {
  const t = (key: Message) => translate(language, key)
  return <Stack gap="xs">
    <Button size="sm" variant="ghost" onPress={() => {
      set(expanded, !read(expanded))
      if (read(expanded)) {
        const selected = workspaces.find(w => w.id === current)
        if (selected?.hostId?.startsWith('runtime:')) set(project, selected.id)
        void loadPage(scope)
      }
      else { revision++; set(loading, false) }
    }}>{read(expanded) ? t('Close history') : t('Browse all runs')}</Button>
    {read(expanded) ? <Stack gap="sm">
      {scope ? <Text>{projectLabel}</Text> : <Select label={t('History project')} value={read(project) || 'all'} options={[
        { value: 'all', label: t('All projects') }, ...workspaces.map(w => ({ value: w.id, label: w.name }))
      ]} onChange={v => { set(project, v === 'all' ? '' : v); void loadPage(scope) }} />}
      <Select label={t('History status')} value={read(status) || 'all'} options={[
        { value: 'all', label: t('All statuses') }, ...Object.entries(statuses).map(([value, key]) => ({ value, label: t(key) }))
      ]} onChange={v => { set(status, v === 'all' ? '' : v); void loadPage(scope) }} />
      <Input label={t('Scenario name or run ID')} value={read(search)} onChange={v => { set(search, v); void loadPage(scope) }} />
      <List>{read(rows).map(item => <ListItem key={item.id} title={item.name + ' · ' + (scope ? projectLabel : workspaces.find(w => w.id === item.workspaceId)?.name ?? item.workspaceId) + ' · ' + item.id.slice(-6)}
        description={item.createdAt.slice(0, 16).replace('T',' ')} onPress={async () => {
        const request = ++revision
        try {
          const { run } = await plugin.request('history.open', { workspaceId: item.workspaceId, id: item.id })
          if (request === revision) { open(run); set(expanded, false); set(loading, false) }
        } catch (cause) { if (request === revision) { set(error, String(cause)); set(loading, false) } }
      }}><HistoryLabels item={item} language={language} workspaces={workspaces} hosts={hosts} host={scope?.host} live={live?.find(r => r.id === item.id)} /></ListItem>)}</List>
      {read(error) ? <Callout title={t('Action failed')} tone="danger"><Text>{read(error)}</Text></Callout> : null}
      {read(loading) ? <Text>{t('Working…')}</Text> : !read(rows).length && !read(error) ? <Text>{t('No matching runs')}</Text> : null}
      {read(more) ? <Row><Button onPress={() => loadPage(scope,true)}>{t('Load older runs')}</Button></Row> : null}
    </Stack> : null}
  </Stack>
}
