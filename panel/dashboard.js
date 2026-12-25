import { color, donut, element, timeChart } from './charts.js'
import { locale } from './locale.js'
import { mountQuota } from './quota.js'

const host = globalThis.orca
const $ = id => document.getElementById(id)
const status = $('status')
const charts = $('charts')
const modelDetails = $('model-details')
const chartGroups = [modelDetails, $('cost-details'), $('cache-details'), $('tool-details')]
const controls = { period: '24h', workspace: '', provider: '', model: '' }
const plotState = new Map()
const pendingCharts = new Map()
let snapshot, deadline, inFlight = false, pending = false, force = false, failed = false, closed = false
let l = locale('en')
let dragging = null, deferred = null
let quota

function endDrag(event) {
  if (dragging === null || (event.pointerId != null && event.pointerId !== dragging)) return
  dragging = null
  if (deferred && !failed && !closed) render(deferred)
  deferred = null
}

function chartState(id) {
  if (!plotState.has(id)) plotState.set(id, {})
  return plotState.get(id)
}

function setStatus(text, error = false) {
  status.textContent = text
  status.classList.toggle('error', error)
}

function filter(id, placeholder, values) {
  const select = $(id)
  const all = element('option', '', placeholder)
  all.value = ''
  const options = values.map(value => {
    const option = element('option', '', value)
    option.value = value
    return option
  })
  if (controls[id] && !values.includes(controls[id])) {
    const previous = element('option', '', controls[id])
    previous.value = controls[id]
    options.unshift(previous)
  }
  select.replaceChildren(all, ...options)
  select.value = controls[id]
  select.disabled = false
}

function renderGroup(group) {
  const build = pendingCharts.get(group)
  if (!group.open || !build) return
  group.querySelector('.detail-grid').replaceChildren(...build())
  pendingCharts.delete(group)
}

function render(data) {
  const { copy, integer, money, compact, full, percent } = l = locale(data.language)
  const languageChanged = document.documentElement.lang !== data.language
  document.documentElement.lang = data.language
  for (const node of document.querySelectorAll('[data-copy]')) node.textContent = copy[node.dataset.copy]
  document.querySelector('h1').textContent = copy.title
  if (languageChanged) quota?.render()
  $('periods').setAttribute('aria-label', copy.period)
  $('language').value = data.language
  filter('workspace', copy.allWorkspaces, data.filters.workspaces)
  filter('provider', copy.allProviders, data.filters.providers)
  filter('model', copy.allModels, data.filters.models)
  const scope = $('filter-scope')
  scope.textContent = [
    controls.workspace ? copy.workspaceScope(controls.workspace) : copy.allWorkspaces,
    controls.provider ? copy.providerScope(controls.provider) : copy.allProviders,
    controls.model ? copy.modelScope(controls.model) : copy.allModels,
  ].join(' · ')
  scope.hidden = false
  const { totals, issues, buckets, from, to, bucketMs } = data
  if (issues.unavailable || issues.watchers) setStatus(copy.incomplete, true)
  else setStatus(!issues.journals ? copy.empty : totals.sessions ? copy.active : `${copy.active} · ${copy.noEvents}`)
  const range = `${full(from)} — ${full(to)}`
  $('range').textContent = `${range} · ${copy.local} · ${copy[data.anchor]} · ${copy.minutes(integer(bucketMs / 60000))}`
  const coverage = $('coverage')
  coverage.hidden = false
  const notes = [copy.coverageSource, copy.coverageTimestamp, copy.coverageSessions, copy.calls(integer(totals.responses), integer(totals.auxiliary))]
  for (const [field, message] of [['unavailable', 'readIssues'], ['watchers', 'watcherIssues'], ['skipped', 'skipped'], ['orphanResults', 'unlinked']]) {
    if (issues[field]) notes.push(copy[message](integer(issues[field])))
  }
  coverage.querySelector('ul').replaceChildren(...notes.map(note => element('li', '', note)))
  const cards = []
  const measurementCount = integer(totals.measurements)
  for (const [title, value, hint] of [
    [copy.cost, totals.cost === null ? copy.noData : money(totals.cost), `${copy.reported} · ${copy.measurements(integer(totals.costSamples), measurementCount)}`],
    [copy.tokens, totals.tokens === null ? copy.noData : integer(totals.tokens), `${copy.tokenHint} · ${copy.measurements(integer(totals.tokenSamples), measurementCount)}`],
    [copy.sessions, integer(totals.sessions), copy.sessionHint],
    [copy.tools, integer(totals.tools), copy.toolsHint(integer(totals.success), integer(totals.failed))],
  ]) {
    const card = element('section', 'panel kpi')
    card.append(element('h2', '', title), element('strong', '', value), element('p', 'muted', hint))
    cards.push(card)
  }
  $('kpis').replaceChildren(...cards)
  const row = (label, total, index) => ({ label, total, color: color(index) })
  const categories = groups => groups.map((item, i) => ({ ...item, color: color(i), label: item.other ? copy.other : item.label ?? copy.unknown }))
  const metric = (name, field, index) => ({ label: copy[name], values: buckets.map(bucket => bucket[field]), color: color(index) })
  const draw = (id, title, series, style, format, axisFormat, ceiling) => timeChart({
    id, title: copy[title], series, style, format, axisFormat, ceiling, snapshot: data, locale: l, state: chartState(id),
  })
  const focused = document.activeElement?.dataset.focusKey
  const overview = draw('tokens', 'tokensTime', [metric('tokens', 'tokens', 0)], 'line', integer, compact)
  const heading = overview.querySelector('h2')
  const chartHeader = element('div', 'chart-header')
  const compare = element('button', '', copy.compareModels)
  compare.id = 'compare-models'
  compare.type = 'button'
  compare.dataset.focusKey = 'compare-models'
  compare.addEventListener('click', () => {
    modelDetails.open = true
    renderGroup(modelDetails)
    const summary = modelDetails.querySelector('summary')
    summary.focus({ preventScroll: true })
    summary.scrollIntoView({ block: 'start' })
  })
  heading.before(chartHeader)
  chartHeader.append(heading, compare)
  $('overview-chart').replaceChildren(overview)
  pendingCharts.set(modelDetails, () => [
    draw('token-model', 'tokensModel', categories(data.tokensByModel), 'bars', integer, compact),
    draw('types', 'tokenTypes', [metric('input', 'input', 4), metric('output', 'output', 2), metric('cached', 'cached', 5)], 'bars', integer, compact),
    donut('models', copy.models, categories(data.modelDistribution), l, chartState('models')),
  ])
  pendingCharts.set($('cost-details'), () => [
    draw('cost', 'costTime', [metric('cost', 'cost', 1)], 'line', money),
    draw('cost-model', 'costModel', categories(data.costByModel), 'bars', money),
  ])
  pendingCharts.set($('cache-details'), () => [
    draw('cache', 'cache', [metric('cacheRate', 'cacheRate', 5)], 'line', percent, percent, 100),
  ])
  pendingCharts.set($('tool-details'), () => [
    draw('tool-time', 'toolTime', categories(data.toolFrequency), 'bars', integer, compact),
    donut('tools', copy.usage, categories(data.toolFrequency), l, chartState('tools')),
    donut('outcomes', copy.outcomes, [row(copy.successes, totals.success, 2), row(copy.failed, totals.failed, 1), row(copy.unknown, totals.tools - totals.success - totals.failed, 6)], l, chartState('outcomes')),
  ])
  for (const group of chartGroups) {
    if (group.open) renderGroup(group)
    else group.querySelector('.detail-grid').replaceChildren()
  }
  $('chart-details').hidden = false
  if (focused) [...charts.querySelectorAll('[data-focus-key]')].find(node => node.dataset.focusKey === focused)?.focus({ preventScroll: true })
}

async function refresh(explicit = false) {
  if (closed) return
  pending = true
  force ||= explicit
  if (inFlight) return
  inFlight = true
  clearTimeout(deadline)
  try {
    while (pending && !closed) {
      pending = false
      const input = { ...controls, refresh: force }
      force = false
      try {
        const data = await host.plugin.request('history.snapshot', input, { timeoutMs: 120000 })
        if (closed) return
        if (input.period !== controls.period || input.workspace !== controls.workspace || input.provider !== controls.provider || input.model !== controls.model) continue
        snapshot = data
        failed = false
        if (dragging === null) render(data)
        else deferred = data
      } catch {
        failed = true
        setStatus(`${l.copy.error}${snapshot ? ` ${l.copy.stale}` : ''}`, true)
      } finally { $('language').disabled = !snapshot }
    }
  } finally { inFlight = false }
  if (!failed && snapshot?.nextAt !== null && snapshot?.nextAt !== undefined) {
    deadline = setTimeout(refresh, Math.max(1, Math.min(2_147_483_647, snapshot.nextAt - Date.now())))
  }
}

if (!host) {
  setStatus(l.copy.unavailable, true)
  $('refresh').disabled = true
} else {
  quota = mountQuota(host, $('quota'), () => l)
  const subscription = host.plugin.on('history.changed', () => void refresh())
  for (const group of chartGroups) group.addEventListener('toggle', () => renderGroup(group))
  for (const menu of [$('panel-settings'), $('filters')]) {
    menu.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented || !menu.open) return
      menu.open = false
      menu.querySelector('summary').focus()
    })
    document.addEventListener('click', event => {
      if (menu.open && !menu.contains(event.target)) menu.open = false
    })
  }
  charts.addEventListener('pointerdown', event => {
    if (event.target.matches('input[type="range"]')) dragging = event.pointerId
  })
  window.addEventListener('pointerup', endDrag)
  window.addEventListener('pointercancel', endDrag)
  window.addEventListener('blur', endDrag)
  $('refresh').addEventListener('click', () => { void refresh(true); void quota.refresh() })
  $('language').addEventListener('change', async event => {
    const select = event.currentTarget
    select.disabled = true
    try {
      await host.settings.set('language', select.value)
      await refresh()
    } catch {
      select.value = snapshot?.language ?? 'en'
      setStatus(l.copy.settingsError, true)
    } finally { select.disabled = !snapshot }
  })
  for (const id of ['workspace', 'provider', 'model']) {
    $(id).addEventListener('change', event => { controls[id] = event.currentTarget.value; void refresh() })
  }
  $('periods').addEventListener('click', event => {
    const button = event.target.closest('button[data-period]')
    if (!button || controls.period === button.dataset.period) return
    controls.period = button.dataset.period
    for (const option of $('periods').children) option.setAttribute('aria-pressed', String(option === button))
    void refresh()
  })
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refresh() })
  window.addEventListener('pagehide', () => { closed = true; clearTimeout(deadline); subscription.dispose() }, { once: true })
  void refresh()
}
