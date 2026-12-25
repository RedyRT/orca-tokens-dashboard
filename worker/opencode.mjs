import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const databases = /^opencode(?:-[A-Za-z0-9_.-]+)?\.db$/i
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const money = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value) ? value : null
const pathText = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\u0000-\u001f]/.test(value) ? value : null
const time = value => {
  const timestamp = typeof value === 'string' ? Date.parse(value) : value
  return Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= 8.64e15 ? timestamp : null
}
const absent = error => ['ENOENT', 'ENOTDIR'].includes(error?.code)
const outcome = value => value === 'completed' ? 'success' : value === 'error' ? 'failed' : null

function fresh() {
  return {
    identity: '', schemaKey: '', signature: '', size: 0, legacyIncremental: true,
    v2Watermark: 0, legacyWatermark: 0,
    v2Sessions: new Map(), legacySessions: new Map(),
    v2Entries: new Map(), legacyEntries: new Map(),
    v2Groups: new Map(), legacyGroups: new Map(),
    v2Inline: new Map(), v2Parts: new Map(), legacyParts: new Map(),
    v2MessageSession: new Map(), legacyMessageSession: new Map(),
    badRows: new Map(), cache: new Map(), dirty: new Set(), emitted: new Set(),
  }
}

function inspect(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name))
  const columns = table => new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(row => row.name))
  const hasV2 = tables.has('session_v2') && tables.has('session_message')
  const hasLegacy = tables.has('session') && tables.has('message')
  const hasParts = hasV2 && tables.has('session_part')
  const hasLegacyParts = hasLegacy && tables.has('part')
  const msg = hasV2 ? columns('session_message') : new Set()
  const part = hasParts ? columns('session_part') : new Set()
  const session = hasLegacy ? columns('session') : new Set()
  const message = hasLegacy ? columns('message') : new Set()
  const legacyPart = hasLegacyParts ? columns('part') : new Set()
  const legacyIncremental = !hasLegacy || (message.has('time_updated') && (!hasLegacyParts || legacyPart.has('time_updated')))
  return {
    hasV2, hasLegacy, hasParts, hasLegacyParts, legacyIncremental,
    v2: hasV2 ? columns('session_v2') : new Set(), msg, part, session, message, legacyPart,
    schemaKey: `${hasV2}:${hasLegacy}:${hasParts}:${hasLegacyParts}:${legacyIncremental}:${msg.has('time_updated')}:${part.has('time_updated')}`,
  }
}

function queryDatabase(db, previous, full, schema) {
  const plan = { schema, v2Sessions: [], legacySessions: [], v2Rows: [], v2Inline: [], v2Parts: [], legacyRows: [], legacyParts: [],
    v2Watermark: 0, legacyWatermark: 0 }
  const track = (rows, field) => { for (const row of rows) { const at = Number(row[field]); if (Number.isFinite(at) && at > plan.v2Watermark) plan.v2Watermark = at } }
  if (schema.hasV2) {
    const directory = schema.v2.has('directory') ? 'directory' : 'NULL AS directory'
    plan.v2Sessions = db.prepare(`SELECT id, ${directory} FROM session_v2`).all()
    const updated = schema.msg.has('time_updated') ? 'm.time_updated' : 'm.time_created'
    const since = full ? 0 : previous.v2Watermark
    plan.v2Rows = db.prepare(`SELECT m.id AS id, m.session_id AS session_id, m.type AS type,
        COALESCE(${updated}, 0) AS time_updated, m.time_created AS time_created,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.status') END AS status,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.finish') END AS finish,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.time.created') END AS created,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.time.completed') END AS completed,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.model.providerID') END AS provider,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.model.id') END AS model_id,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.cost') END AS cost,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.input') END AS input,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.output') END AS output,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.reasoning') END AS reasoning,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.cache.read') END AS cache_read,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.cache.write') END AS cache_write
      FROM session_message m
      WHERE m.type IN ('assistant', 'compaction') AND json_valid(m.data) AND COALESCE(${updated}, 0) >= ?
      ORDER BY ${updated}, m.id`).all(since)
    track(plan.v2Rows, 'time_updated')
    plan.v2Inline = db.prepare(`SELECT m.id AS message_id,
        CASE WHEN json_valid(m.data) THEN json_extract(t.value, '$.id') END AS call_id,
        CAST(t.key AS INTEGER) AS idx,
        CASE WHEN json_valid(m.data) THEN json_extract(t.value, '$.name') END AS name,
        CASE WHEN json_valid(m.data) THEN json_extract(t.value, '$.state.status') END AS status
      FROM session_message m,
        json_each(CASE WHEN json_valid(m.data) THEN CASE WHEN json_type(m.data, '$.content') = 'array' THEN m.data ELSE '{}' END ELSE '{}' END, '$.content') t
      WHERE m.type = 'assistant' AND json_valid(m.data) AND COALESCE(${updated}, 0) >= ?
        AND json_extract(t.value, '$.type') = 'tool'`).all(since)
    if (schema.hasParts) {
      const partUpdated = schema.part.has('time_updated') ? 'p.time_updated' : 'p.time_created'
      const call = schema.part.has('call_id') ? 'p.call_id' : 'NULL'
      const filter = schema.part.has('type') ? "p.type = 'tool'" : "json_extract(p.data, '$.type') = 'tool'"
      plan.v2Parts = db.prepare(`SELECT p.message_id AS message_id,
          ${call} AS call_id, p.ordinal AS ordinal,
          CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.id') END AS block_id,
          CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.name') END AS name,
          CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.state.status') END AS status,
          COALESCE(${partUpdated}, 0) AS time_updated
        FROM session_part p
        WHERE ${filter} AND json_valid(p.data) AND COALESCE(${partUpdated}, 0) >= ?`).all(since)
      track(plan.v2Parts, 'time_updated')
    }
  }
  if (schema.hasLegacy) {
    const directory = schema.session.has('directory') ? 'directory' : 'NULL AS directory'
    plan.legacySessions = db.prepare(`SELECT id, ${directory} FROM session`).all()
    const updated = schema.message.has('time_updated') ? 'm.time_updated' : 'm.time_created'
    const since = full || !schema.legacyIncremental ? 0 : previous.legacyWatermark
    const migrated = schema.hasV2 ? `AND NOT EXISTS (SELECT 1 FROM session_message sm WHERE sm.session_id = m.session_id AND sm.type IN ('assistant', 'compaction'))` : ''
    plan.legacyRows = db.prepare(`SELECT m.id AS id, m.session_id AS session_id,
        COALESCE(${updated}, 0) AS time_updated, m.time_created AS time_created,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.time.created') END AS created,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.time.completed') END AS completed,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.finish') END AS finish,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.providerID') END AS provider,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.modelID') END AS model_id,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.path.cwd') END AS cwd,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.cost') END AS cost,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.input') END AS input,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.output') END AS output,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.reasoning') END AS reasoning,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.cache.read') END AS cache_read,
        CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.cache.write') END AS cache_write
      FROM message m
      WHERE json_valid(m.data) AND (CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') END) = 'assistant'
        AND COALESCE(${updated}, 0) >= ? ${migrated}
      ORDER BY ${updated}, m.id`).all(since)
    for (const row of plan.legacyRows) { const at = Number(row.time_updated); if (Number.isFinite(at) && at > plan.legacyWatermark) plan.legacyWatermark = at }
    if (schema.hasLegacyParts) {
      const partUpdated = schema.legacyPart.has('time_updated') ? 'p.time_updated' : 'p.time_created'
      plan.legacyParts = db.prepare(`SELECT p.id AS part_id, p.message_id AS message_id,
          CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.callID') END AS call_id,
          CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.tool') END AS name,
          CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.state.status') END AS status,
          COALESCE(${partUpdated}, 0) AS time_updated
        FROM part p
        WHERE json_valid(p.data) AND (CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') END) = 'tool'
          AND COALESCE(${partUpdated}, 0) >= ?`).all(since)
      for (const row of plan.legacyParts) { const at = Number(row.time_updated); if (Number.isFinite(at) && at > plan.legacyWatermark) plan.legacyWatermark = at }
    }
  }
  return plan
}

function setEntry(state, mapName, groupName, key, session, entry) {
  const map = state[mapName], groups = state[groupName]
  if (entry) {
    if (!map.has(key)) {
      let group = groups.get(session)
      if (!group) groups.set(session, group = new Set())
      group.add(key)
    }
    map.set(key, entry)
  } else if (map.delete(key)) {
    const group = groups.get(session)
    if (group) { group.delete(key); if (!group.size) groups.delete(session) }
  }
  state.dirty.add(session)
}

function badKey(prefix, row) {
  return `${prefix}:${row.id ?? ''}:${row.session_id ?? ''}:${row.time_updated ?? ''}:${row.time_created ?? ''}`
}

function ingestRow(state, row, auxiliary, legacy) {
  const prefix = legacy ? 'legacy' : 'v2'
  const mapName = legacy ? 'legacyEntries' : 'v2Entries'
  const groupName = legacy ? 'legacyGroups' : 'v2Groups'
  const id = text(row.id), session = text(row.session_id)
  const key = id && session ? `${session}:${id}` : null
  if (!key) { state.badRows.set(badKey(prefix, row), true); return }
  const entryKey = `${prefix}:${key}`
  if (auxiliary && row.status !== 'completed') {
    state.badRows.delete(entryKey)
    setEntry(state, mapName, groupName, key, session, null)
    return
  }
  const at = time(row.created) ?? time(row.time_created)
  if (at === null) {
    state.badRows.set(entryKey, true)
    setEntry(state, mapName, groupName, key, session, null)
    return
  }
  const input = count(row.input), output = count(row.output), reasoning = count(row.reasoning)
  const cacheRead = count(row.cache_read), cacheWrite = count(row.cache_write), cost = money(row.cost)
  const inclusive = input === null || cacheRead === null || cacheWrite === null ? null : count(input + cacheRead + cacheWrite)
  const totalOutput = output === null ? null : count(output + (reasoning ?? 0))
  const tokens = inclusive === null || totalOutput === null ? null : count(inclusive + totalOutput)
  const hasUsage = input !== null || output !== null || reasoning !== null || cacheRead !== null || cacheWrite !== null || cost !== null
  if (!auxiliary && !hasUsage && row.finish == null && row.completed == null) {
    // A step still streaming or reset by a retry has no settled usage yet.
    state.badRows.delete(entryKey)
    setEntry(state, mapName, groupName, key, session, null)
    return
  }
  state.badRows.delete(entryKey)
  const provider = text(row.provider), name = text(row.model_id)
  const model = provider && name ? `${provider}/${name}` : null
  const entry = {
    id, session, at, provider, model, auxiliary, input: inclusive, cached: cacheRead, output: totalOutput, tokens, cost,
  }
  if (legacy) entry.cwd = pathText(row.cwd)
  setEntry(state, mapName, groupName, key, session, entry)
}

function applyPlan(state, plan) {
  if (plan.schema.hasV2) {
    const oldDirectories = state.v2Sessions
    state.v2Sessions = new Map()
    for (const row of plan.v2Sessions) {
      const id = text(row.id)
      if (!id) continue
      const directory = pathText(row.directory)
      state.v2Sessions.set(id, directory)
      if (!oldDirectories.has(id) || oldDirectories.get(id) !== directory) state.dirty.add(id)
    }
    for (const id of oldDirectories.keys()) if (!state.v2Sessions.has(id)) state.dirty.add(id)
    const changed = new Set()
    for (const row of plan.v2Rows) {
      const id = text(row.id), session = text(row.session_id)
      if (id && session) state.v2MessageSession.set(id, session)
      if (row.type === 'assistant' && id) changed.add(id)
      ingestRow(state, row, row.type === 'compaction', false)
    }
    for (const id of changed) state.v2Inline.delete(id)
    for (const row of plan.v2Inline) {
      const key = `v2inline:${row.message_id ?? ''}:${row.idx ?? ''}`
      const messageId = text(row.message_id), name = text(row.name)
      const call = text(row.call_id) ?? (Number.isSafeInteger(row.idx) ? `inline:${messageId}:${row.idx}` : null)
      if (!messageId || !name || !call) { state.badRows.set(key, true); continue }
      state.badRows.delete(key)
      let map = state.v2Inline.get(messageId)
      if (!map) state.v2Inline.set(messageId, map = new Map())
      map.set(call, { name, status: outcome(row.status) })
      const session = state.v2MessageSession.get(messageId)
      if (session) state.dirty.add(session)
    }
    for (const row of plan.v2Parts) {
      const key = `v2part:${row.message_id ?? ''}:${row.ordinal ?? ''}`
      const messageId = text(row.message_id), name = text(row.name)
      const call = text(row.call_id) ?? text(row.block_id) ?? (row.ordinal != null ? `part:${messageId}:${row.ordinal}` : null)
      if (!messageId || !name || !call) { state.badRows.set(key, true); continue }
      state.badRows.delete(key)
      let map = state.v2Parts.get(messageId)
      if (!map) state.v2Parts.set(messageId, map = new Map())
      const position = row.ordinal ?? call
      // Replace the row at this position even if OpenCode changed its call ID.
      map.delete(position)
      map.set(position, { call, name, status: outcome(row.status) })
      const session = state.v2MessageSession.get(messageId)
      if (session) state.dirty.add(session)
    }
    state.v2Watermark = Math.max(state.v2Watermark, plan.v2Watermark)
  }
  if (plan.schema.hasLegacy) {
    const oldDirectories = state.legacySessions
    state.legacySessions = new Map()
    for (const row of plan.legacySessions) {
      const id = text(row.id)
      if (!id) continue
      const directory = pathText(row.directory)
      state.legacySessions.set(id, directory)
      if (!oldDirectories.has(id) || oldDirectories.get(id) !== directory) state.dirty.add(id)
    }
    for (const id of oldDirectories.keys()) if (!state.legacySessions.has(id)) state.dirty.add(id)
    for (const row of plan.legacyRows) {
      const id = text(row.id), session = text(row.session_id)
      if (id && session) state.legacyMessageSession.set(id, session)
      ingestRow(state, row, false, true)
    }
    for (const row of plan.legacyParts) {
      const key = `legacypart:${row.part_id ?? ''}:${row.message_id ?? ''}`
      const messageId = text(row.message_id), name = text(row.name)
      const call = text(row.call_id) ?? text(row.part_id) ?? null
      if (!messageId || !name || !call) { state.badRows.set(key, true); continue }
      state.badRows.delete(key)
      let map = state.legacyParts.get(messageId)
      if (!map) state.legacyParts.set(messageId, map = new Map())
      map.set(call, { name, status: outcome(row.status) })
      const session = state.legacyMessageSession.get(messageId)
      if (session) state.dirty.add(session)
    }
    state.legacyWatermark = Math.max(state.legacyWatermark, plan.legacyWatermark)
  }
}

function buildSession(state, session, workspace) {
  const v2Group = state.v2Groups.get(session)
  const useV2 = Boolean(v2Group?.size)
  const group = useV2 ? v2Group : state.legacyGroups.get(session)
  const entries = useV2 ? state.v2Entries : state.legacyEntries
  const usage = new Map(), results = new Map()
  for (const key of group ?? []) {
    const entry = entries.get(key)
    if (!entry) continue
    let calls
    if (useV2) {
      const inline = state.v2Inline.get(entry.id)
      const parts = state.v2Parts.get(entry.id)
      calls = inline
      if (parts) {
        calls = new Map(inline)
        for (const { call, name, status } of parts.values()) {
          calls.set(call, { name, status: status ?? inline?.get(call)?.status ?? null })
        }
      }
    } else {
      calls = state.legacyParts.get(entry.id)
    }
    const tools = []
    for (const [id, tool] of calls ?? []) {
      tools.push({ id, name: tool.name })
      if (tool.status) results.set(id, tool.status)
    }
    usage.set(entry.id, { at: entry.at, provider: entry.provider, model: entry.model, auxiliary: entry.auxiliary,
      input: entry.input, cached: entry.cached, output: entry.output, tokens: entry.tokens, cost: entry.cost, tools })
  }
  return { agent: 'opencode', session, workspace, usage, results, rows: usage.size, offset: 0, skipped: 0 }
}

function emit(source, path, state, previous) {
  if (previous && previous !== state) for (const key of previous.emitted) source.files.delete(key)
  const sessions = new Map()
  for (const [id, directory] of state.v2Sessions) sessions.set(id, directory)
  for (const [id, directory] of state.legacySessions) if (!sessions.has(id)) sessions.set(id, directory)
  for (const id of [...state.cache.keys()]) {
    if (sessions.has(id)) continue
    state.cache.delete(id)
    source.files.delete(`${path}#${id}`)
    state.dirty.delete(id)
  }
  for (const id of sessions.keys()) if (!state.cache.has(id)) state.dirty.add(id)
  for (const id of state.dirty) {
    if (!sessions.has(id)) continue
    let workspace = sessions.get(id)
    if (workspace === null && !state.v2Sessions.has(id)) {
      // Incremental reads omit older messages that may still supply the cwd.
      for (const key of state.legacyGroups.get(id) ?? []) {
        workspace = state.legacyEntries.get(key).cwd
        if (workspace !== null) break
      }
    }
    const file = buildSession(state, id, workspace)
    state.cache.set(id, file)
    source.files.set(`${path}#${id}`, file)
  }
  state.dirty.clear()
  const synthetic = `${path}#`
  if (state.badRows.size) {
    source.files.set(synthetic, { agent: 'opencode', session: null, workspace: null, usage: new Map(), results: new Map(),
      rows: 0, offset: 0, skipped: state.badRows.size })
  } else {
    source.files.delete(synthetic)
  }
  state.emitted = new Set([...state.cache.keys()].map(id => `${path}#${id}`))
  if (state.badRows.size) state.emitted.add(synthetic)
}

function clearDatabase(source, path) {
  const state = source.store.get(path)
  if (state) {
    for (const key of state.emitted) source.files.delete(key)
    source.store.delete(path)
  }
  source.errors.delete(path)
  source.files.delete(`${path}#`)
}

async function syncDatabase(source, path, force) {
  let info, wal
  try {
    info = await stat(path)
    if (!info.isFile()) { clearDatabase(source, path); return }
    wal = await stat(`${path}-wal`).catch(error => { if (absent(error)) return null; throw error })
  } catch (error) {
    if (absent(error)) { clearDatabase(source, path); return }
    source.errors.add(path)
    return
  }
  const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`
  const signature = `${info.size}:${info.mtimeMs}|${wal?.size ?? 0}:${wal?.mtimeMs ?? 0}`
  const previous = source.store.get(path)
  if (!force && previous && previous.identity === identity && previous.signature === signature) return
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 2000')
    // Schema and rows must share a snapshot before combining their watermarks.
    db.exec('BEGIN')
    const schema = inspect(db)
    const full = force || !previous || previous.identity !== identity || previous.schemaKey !== schema.schemaKey ||
      (previous.size > 0 && info.size < previous.size) || (schema.hasLegacy && !schema.legacyIncremental)
    const state = full ? fresh() : previous
    const plan = queryDatabase(db, state, full, schema)
    db.exec('COMMIT')
    state.identity = identity
    state.schemaKey = schema.schemaKey
    state.signature = signature
    state.size = info.size
    state.legacyIncremental = schema.legacyIncremental
    applyPlan(state, plan)
    emit(source, path, state, full ? previous : null)
    source.store.set(path, state)
    source.errors.delete(path)
  } catch {
    source.errors.add(path)
  } finally {
    try { db?.close() } catch {}
  }
}

export async function syncOpencode(source, force) {
  source.errors.clear()
  if (source.database) {
    await syncDatabase(source, source.database, force)
    return
  }
  let entries = []
  try { entries = await readdir(source.path, { withFileTypes: true }) }
  catch (error) {
    if (!absent(error)) { source.errors.add(source.path); return }
  }
  const paths = []
  for (const entry of entries) {
    if (entry.isFile() && databases.test(entry.name)) paths.push(join(source.path, entry.name))
  }
  paths.sort((a, b) => {
    const rank = value => value.toLowerCase().endsWith('opencode.db') ? 0 : 1
    return rank(a) - rank(b) || a.localeCompare(b)
  })
  const present = new Set(paths)
  for (const path of [...source.store.keys()]) if (!present.has(path)) clearDatabase(source, path)
  for (const path of paths) await syncDatabase(source, path, force)
}
