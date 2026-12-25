import assert from 'node:assert/strict'
import fs, { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

const epoch = Date.parse('2026-11-22T06:30:00Z')
const lines = (value) => JSON.stringify(value)

function v2Schema(db) {
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `)
}

function legacySchema(db) {
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `)
}

async function fixture(t, databaseName) {
  const { History } = await import('../worker/history.mjs')
  const root = await mkdtemp(join(tmpdir(), 'orca-opencode-test-'))
  const database = databaseName ? join(root, databaseName) : undefined
  const history = new History([{ agent: 'opencode', kind: 'opencode', path: root, database }])
  t.after(async () => { await history.close(); await rm(root, { recursive: true, force: true }) })
  return { root, history }
}

const snapshot = (history, options = {}, now = epoch) => history.snapshot({ period: '1h', ...options }, now)

test('opencode 2.x steps, split tool parts, compactions and filters are aggregated without leaking content', async t => {
  const { root, history } = await fixture(t)
  const db = new DatabaseSync(join(root, 'opencode.db'))
  v2Schema(db)
  db.prepare('INSERT INTO session_v2 VALUES (?, ?)').run('ses_1', '/work/demo')
  db.prepare('INSERT INTO session_v2 VALUES (?, ?)').run('ses_2', '/work/other')
  const message = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
  message.run('m1', 'ses_1', 'assistant', 1, epoch - 240000, epoch - 240000, lines({
    model: { id: 'gpt-test', providerID: 'openai' },
    tokens: { input: 40, output: 20, reasoning: 5, cache: { read: 50, write: 10 } },
    cost: 0.02, finish: 'tool-calls', time: { created: epoch - 240000, completed: epoch - 239000 },
    content: [
      { type: 'text', text: 'PRIVATE_ASSISTANT_TEXT' },
      { type: 'tool', id: 'call-1', name: 'read', state: { status: 'completed', input: { path: 'PRIVATE_INPUT' }, content: 'PRIVATE_OUTPUT' } },
      { type: 'tool', id: 'call-2', name: 'bash', state: { status: 'error', error: 'PRIVATE_ERROR' } },
      { type: 'tool', id: 'call-3', name: 'grep', state: { status: 'running' } },
    ],
  }))
  message.run('m2', 'ses_1', 'assistant', 2, epoch - 60000, epoch - 60000, lines({
    model: { id: 'judge', providerID: 'openai-codex' },
    tokens: { input: 8, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0.001, finish: 'stop', time: { created: epoch - 60000, completed: epoch - 55000 }, content: [],
  }))
  message.run('m3', 'ses_1', 'compaction', 3, epoch - 120000, epoch - 120000, lines({
    status: 'completed', model: { id: 'gpt-test', providerID: 'openai' }, cost: 0.002,
    tokens: { input: 4, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: epoch - 120000 },
  }))
  message.run('m4', 'ses_1', 'assistant', 4, epoch - 30000, epoch - 30000, lines({
    model: { id: 'gpt-test', providerID: 'openai' }, content: [], time: { created: epoch - 30000 },
  }))
  message.run('m5', 'ses_2', 'assistant', 5, epoch - 30000, epoch - 30000, lines({
    model: { id: 'claude', providerID: 'anthropic' },
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0, finish: 'stop', time: { created: epoch - 30000, completed: epoch - 25000 }, content: [],
  }))
  const part = db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  part.run('m2', 'ses_1', 0, 'tool', 'call-4', epoch - 60000, epoch - 58000, lines({
    type: 'tool', id: 'call-4', name: 'edit', state: { status: 'completed', input: { path: 'PRIVATE_FILE' }, content: 'PRIVATE_PART' },
  }))
  part.run('m2', 'ses_1', 1, 'tool', 'call-5', epoch - 60000, epoch - 57000, lines({
    type: 'tool', id: 'call-5', name: 'shell', state: { status: 'completed', content: 'PRIVATE_SHELL' },
  }))
  db.close()

  const data = await snapshot(history)
  assert.deepEqual(data.totals, { tokens: 155, cost: 0.023, measurements: 4, tokenSamples: 4, costSamples: 4,
    sessions: 2, tools: 5, success: 3, failed: 1, responses: 3, auxiliary: 1 })
  assert.equal(data.issues.journals, 2)
  assert.equal(data.issues.skipped, 0)
  assert.equal(data.issues.unavailable, 0)
  assert.equal(data.issues.orphanResults, 0)
  assert.deepEqual(data.filters.workspaces, ['/work/demo', '/work/other'])
  assert.deepEqual(data.filters.providers, ['anthropic', 'openai', 'openai-codex'])
  assert.equal(data.toolFrequency.find(series => series.label === 'edit').total, 1)
  assert.equal(data.toolFrequency.find(series => series.label === 'shell').total, 1)
  assert.equal((await snapshot(history, { model: 'openai-codex/judge' })).totals.tokens, 11)
  const filtered = await snapshot(history, { workspace: '/work/demo' })
  assert.equal(filtered.totals.sessions, 1)
  assert.equal(filtered.totals.tokens, 140)
  assert.equal((await snapshot(history, { provider: 'anthropic' })).totals.tokens, 15)
  const json = JSON.stringify(data)
  assert.equal(json.includes('PRIVATE'), false)
})

test('opencode 1.x message and tool tables are read with legacy usage fields', async t => {
  const { root, history } = await fixture(t)
  const db = new DatabaseSync(join(root, 'opencode.db'))
  legacySchema(db)
  db.prepare('INSERT INTO session VALUES (?, ?)').run('ses_l', '/legacy/work')
  db.prepare('INSERT INTO session VALUES (?, ?)').run('ses_cwd', null)
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('mu', 'ses_l', epoch - 300000, epoch - 300000,
    lines({ role: 'user', text: 'PRIVATE_PROMPT' }))
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('ma', 'ses_l', epoch - 200000, epoch - 200000, lines({
    role: 'assistant', providerID: 'openai', modelID: 'gpt-legacy', cost: 0.01,
    tokens: { input: 30, output: 10, reasoning: 2, cache: { read: 20, write: 5 } },
    finish: 'tool-calls', time: { created: epoch - 200000, completed: epoch - 190000 },
    path: { cwd: '/legacy/work' },
  }))
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('mb', 'ses_cwd', epoch - 100000, epoch - 100000, lines({
    role: 'assistant', providerID: 'openai-codex', modelID: 'gpt-cwd', cost: 0.005,
    tokens: { input: 4, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: 'stop', time: { created: epoch - 100000, completed: epoch - 95000 }, path: { cwd: 'D:/cwd/work' },
  }))
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run('prt1', 'ma', 'ses_l', epoch - 200000, epoch - 195000,
    lines({ type: 'tool', callID: 'c1', tool: 'bash', state: { status: 'completed', output: 'PRIVATE' } }))
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run('prt2', 'ma', 'ses_l', epoch - 200000, epoch - 194000,
    lines({ type: 'tool', callID: 'c2', tool: 'read', state: { status: 'error', error: 'PRIVATE' } }))
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run('prt3', 'ma', 'ses_l', epoch - 200000, epoch - 193000,
    lines({ type: 'text', text: 'PRIVATE_TEXT' }))
  db.close()

  const data = await snapshot(history)
  assert.deepEqual(data.totals, { tokens: 73, cost: 0.015, measurements: 2, tokenSamples: 2, costSamples: 2,
    sessions: 2, tools: 2, success: 1, failed: 1, responses: 2, auxiliary: 0 })
  assert.equal(data.issues.skipped, 0)
  assert.deepEqual(data.filters.workspaces, ['/legacy/work', 'D:/cwd/work'])
  assert.equal(JSON.stringify(data).includes('PRIVATE'), false)
})

test('opencode changes update incrementally, full refresh reconciles deletions and read failures keep last data', async t => {
  const { root, history } = await fixture(t)
  const path = join(root, 'opencode.db')
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;')
  v2Schema(db)
  db.prepare('INSERT INTO session_v2 VALUES (?, ?)').run('ses_w', '/work/wal')
  const message = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
  const reply = (id, at, input) => message.run(id, 'ses_w', 'assistant', 1, at, at, lines({
    model: { id: 'gpt', providerID: 'openai' },
    tokens: { input, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0.001, finish: 'stop', time: { created: at, completed: at + 1000 }, content: [],
  }))
  reply('m1', epoch - 200000, 10)
  assert.equal((await snapshot(history)).totals.tokens, 11)

  db.prepare("UPDATE session_message SET time_updated = ?, data = ? WHERE id = 'm1'")
    .run(epoch - 150000, lines({ model: { id: 'gpt', providerID: 'openai' }, tokens: { input: 20, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.002, finish: 'stop', time: { created: epoch - 200000, completed: epoch - 190000 }, content: [] }))
  reply('m2', epoch - 100000, 5)
  const updated = await snapshot(history)
  assert.equal(updated.totals.tokens, 27)
  assert.equal(updated.totals.cost, 0.003)
  assert.equal(updated.totals.responses, 2)

  db.prepare("DELETE FROM session_message WHERE id = 'm2'").run()
  const beforeRefresh = await snapshot(history)
  assert.equal(beforeRefresh.totals.tokens, 27)
  const refreshed = await snapshot(history, { refresh: true })
  assert.equal(refreshed.totals.tokens, 21)
  db.close()

  await writeFile(path, 'not a database')
  const broken = await snapshot(history)
  assert.equal(broken.totals.tokens, 21)
  assert.equal(broken.issues.unavailable, 1)

  await unlink(path)
  const gone = await snapshot(history)
  assert.equal(gone.totals.sessions, 0)
  assert.equal(gone.issues.unavailable, 0)
  assert.equal(gone.issues.journals, 0)
})

test('opencode reads messages and parts from one snapshot during a concurrent commit', async t => {
  const { root, history } = await fixture(t)
  const db = new DatabaseSync(join(root, 'opencode.db'))
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
    v2Schema(db)
    db.exec("INSERT INTO session_v2 VALUES ('s', '/race')")
    const message = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
    const part = db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    const reply = (id, at, input) => message.run(id, 's', 'assistant', 1, at, at, lines({
      finish: 'stop', tokens: { input, output: 1, cache: { read: 0, write: 0 } },
    }))
    reply('base', epoch - 4000, 10)
    assert.equal((await snapshot(history)).totals.tokens, 11)
    db.prepare("UPDATE session_message SET time_updated = ? WHERE id = 'base'").run(epoch - 3000)

    const prepare = DatabaseSync.prototype.prepare
    let committed = false
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (this !== db && !committed && sql.includes('FROM session_part p')) {
        db.exec('BEGIN')
        reply('concurrent', epoch - 2000, 20)
        part.run('base', 's', 0, 'tool', 'new-call', epoch - 1000, epoch - 1000,
          lines({ name: 'read', state: { status: 'completed' } }))
        db.exec('COMMIT')
        committed = true
      }
      return prepare.call(this, sql)
    })
    const during = await snapshot(history)
    assert.equal(committed, true)
    const after = await snapshot(history)
    assert.equal(after.totals.tokens, 32)
    assert.equal(after.totals.tools, 1)
    assert.equal(during.totals.tokens, 11)
    assert.equal(during.totals.tools, 0)
  } finally {
    db.close()
  }
})

test('legacy cwd stays available after an unrelated session advances the watermark', async t => {
  const { root, history } = await fixture(t)
  const db = new DatabaseSync(join(root, 'opencode.db'))
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
    legacySchema(db)
    db.exec("INSERT INTO session VALUES ('fallback', NULL), ('other', '/other')")
    const message = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
    const reply = (id, session, at, cwd) => message.run(id, session, at, at, lines({
      role: 'assistant', finish: 'stop', path: { cwd }, tokens: { input: 10, output: 1, cache: { read: 0, write: 0 } },
    }))
    reply('with-cwd', 'fallback', epoch - 4000, '/from-message')
    reply('without-cwd', 'fallback', epoch - 3500)
    reply('unrelated', 'other', epoch - 3000)
    assert.equal((await snapshot(history, { workspace: '/from-message' })).totals.tokens, 22)

    db.prepare("UPDATE message SET time_updated = ? WHERE id = 'unrelated'").run(epoch - 2000)
    assert.equal((await snapshot(history, { workspace: '/from-message' })).totals.tokens, 22)

    db.exec("UPDATE session SET directory = '/authoritative' WHERE id = 'fallback'")
    assert.deepEqual((await snapshot(history)).filters.workspaces, ['/authoritative', '/other'])
    db.exec("UPDATE session SET directory = NULL WHERE id = 'fallback'")
    assert.deepEqual((await snapshot(history)).filters.workspaces, ['/from-message', '/other'])

    db.exec("DELETE FROM message WHERE id = 'with-cwd'")
    const reconciled = await snapshot(history, { refresh: true })
    assert.deepEqual(reconciled.filters.workspaces, ['/other'])
    assert.equal(reconciled.totals.tokens, 22)
  } finally {
    db.close()
  }
})

test('a split tool changing call IDs replaces the previous call at that ordinal', async t => {
  const { root, history } = await fixture(t)
  const db = new DatabaseSync(join(root, 'opencode.db'))
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
    v2Schema(db)
    db.exec("INSERT INTO session_v2 VALUES ('s', '/tools')")
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('m', 's', 'assistant', 1,
      epoch - 4000, epoch - 4000, lines({ finish: 'tool-calls', content: [
        { type: 'tool', id: 'merged-call', name: 'inline-name', state: { status: 'completed' } },
      ] }))
    const part = db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    part.run('m', 's', 0, 'tool', 'old-call', epoch - 4000, epoch - 3000,
      lines({ name: 'old-name', state: { status: 'completed' } }))
    part.run('m', 's', 1, 'tool', 'merged-call', epoch - 4000, epoch - 3000,
      lines({ name: 'split-name', state: { status: 'running' } }))
    const before = await snapshot(history)
    assert.equal(before.totals.tools, 2)
    assert.equal(before.totals.success, 2)

    db.prepare("UPDATE session_part SET call_id = 'new-call', time_updated = ?, data = ? WHERE ordinal = 0")
      .run(epoch - 2000, lines({ name: 'new-name', state: { status: 'error' } }))
    const after = await snapshot(history)
    assert.equal(after.totals.tools, 2)
    assert.equal(after.totals.success, 1)
    assert.equal(after.totals.failed, 1)
    assert.deepEqual(after.toolFrequency.map(tool => tool.label).sort(), ['new-name', 'split-name'])
  } finally {
    db.close()
  }
})

for (const [method, databaseName] of [['readdir', undefined], ['stat', 'custom.db']]) {
  test(`opencode preserves cached data on ${method} errors but removes it on ENOENT`, async t => {
    const { root, history } = await fixture(t, databaseName)
    const path = join(root, databaseName ?? 'opencode.db')
    const db = new DatabaseSync(path)
    v2Schema(db)
    db.exec("INSERT INTO session_v2 VALUES ('s', '/cached')")
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('m', 's', 'assistant', 1,
      epoch - 4000, epoch - 4000, lines({ finish: 'stop', tokens: { input: 10, output: 1, cache: { read: 0, write: 0 } } }))
    db.close()
    assert.equal((await snapshot(history)).totals.tokens, 11)

    // Simulate platform-independent lookup failures only at this source boundary.
    const real = fs[method]
    const target = method === 'readdir' ? root : path
    let code = 'EACCES'
    t.mock.method(fs, method, async (name, ...args) => {
      if (name === target && code) throw Object.assign(new Error(code), { code })
      return real(name, ...args)
    })
    syncBuiltinESMExports()
    try {
      const unavailable = await snapshot(history)
      assert.equal(unavailable.issues.unavailable, 1)
      assert.equal(unavailable.totals.tokens, 11)
      code = null
      const recovered = await snapshot(history)
      assert.equal(recovered.issues.unavailable, 0)
      assert.equal(recovered.totals.tokens, 11)
      code = 'ENOENT'
      const missing = await snapshot(history)
      assert.equal(missing.issues.unavailable, 0)
      assert.equal(missing.totals.sessions, 0)
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    }
  })
}

test('a missing opencode folder is not an error and other roots still work', async t => {
  const base = await mkdtemp(join(tmpdir(), 'orca-opencode-missing-'))
  const { History } = await import('../worker/history.mjs')
  const history = new History([
    { agent: 'oc-missing', kind: 'opencode', path: join(base, 'does-not-exist') },
    { agent: 'oc-env', kind: 'opencode', path: join(base, 'also-missing'), database: join(base, 'custom.db') },
  ])
  t.after(async () => { await history.close(); await rm(base, { recursive: true, force: true }) })
  const data = await snapshot(history)
  assert.equal(data.issues.unavailable, 0)
  assert.equal(data.issues.journals, 0)
  assert.equal(data.totals.sessions, 0)
})
