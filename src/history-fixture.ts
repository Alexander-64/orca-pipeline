export const runPickerQuery = { type: 'Collapsible' as const, label: /^(Run|Прогон) · / }

export async function pickHistoryRun(view: import('orca/testing').TestPanel, id: string) {
  if (!view.find(runPickerQuery)?.props.open) await view.toggle(runPickerQuery)
  const row = view.findAll({ type: 'ListItem' }).find(item => item.text.includes(id.slice(-6)))
  if (!row) throw new Error('Missing history row ' + id)
  await view.press(row)
}
