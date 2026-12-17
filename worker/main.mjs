import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { History } from './history.mjs'
import { readQuota } from './quota.mjs'

function opencodeSource(settings) {
  const configured = typeof settings.opencodeDirectory === 'string' && settings.opencodeDirectory.trim()
  if (configured) {
    if (!isAbsolute(configured)) throw Error('Session folders must use absolute paths.')
    return { agent: 'opencode', kind: 'opencode', path: resolve(configured) }
  }
  const data = resolve(process.env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share'), 'opencode')
  const database = process.env.OPENCODE_DB?.trim()
  if (database) {
    if (database === ':memory:') return null
    const path = isAbsolute(database) ? resolve(database) : resolve(data, database)
    return { agent: 'opencode', kind: 'opencode', path: dirname(path), database: path }
  }
  return { agent: 'opencode', kind: 'opencode', path: data }
}

let history
let subscription
let rootsKey
let update = Promise.resolve()

export default function activate(orca) {
  const changed = () => orca.panels.post('history.changed', {})
  const readSettings = () => orca.host.call('settings.get', {}).then(({ settings }) => settings)

  function configure(settings) {
    const roots = [['omp', settings.ompDirectory], ['pi', settings.piDirectory]].map(([agent, directory]) => {
      const path = typeof directory === 'string' && directory.trim() || join(homedir(), `.${agent}`, 'agent', 'sessions')
      if (!isAbsolute(path)) throw Error('Session folders must use absolute paths.')
      return { agent, path: resolve(path) }
    })
    if (roots[0].path.toLowerCase() === roots[1].path.toLowerCase()) throw Error('OMP and Pi session folders must be different.')
    const opencode = opencodeSource(settings)
    if (opencode) roots.push(opencode)
    const key = JSON.stringify(roots)
    const job = update.then(async () => {
      if (key !== rootsKey) {
        await history?.close()
        history = new History(roots)
        history.on('changed', changed)
        rootsKey = key
      }
      return history
    })
    update = job.then(() => {}, () => {})
    return job
  }

  orca.panels.handle('quota.snapshot', () => readQuota())

  orca.panels.handle('history.snapshot', async (input, { signal }) => {
    const settings = await readSettings()
    const source = await configure(settings)
    signal.throwIfAborted()
    const data = await source.snapshot({ ...input, anchor: settings.anchor })
    signal.throwIfAborted()
    return { ...data, language: settings.language === 'ru' ? 'ru' : 'en', anchor: settings.anchor === 'now' ? 'now' : 'activity' }
  })
  subscription = orca.settings.onDidChange(changed)
}

export async function deactivate() {
  subscription?.dispose()
  await update
  await history?.close()
  history = undefined
  rootsKey = undefined
}
