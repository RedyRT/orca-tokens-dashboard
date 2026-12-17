import test from 'node:test'
import assert from 'node:assert/strict'
import { parseQuota } from '../worker/quota.mjs'

test('exhausted windows remain visible without exposing account identifiers', () => {
  const report = { provider: 'openai-codex', fetchedAt: 1_800_000_000_000, metadata: { email: 'private@example.org' }, limits: [{ label: '7 days', window: { durationMs: 604800000, resetsAt: 1_800_000_003_000 }, amount: { remainingFraction: 0 } }], resetCredits: { availableCount: 1, credits: [{ status: 'available', expiresAt: '2027-08-01T00:00:00Z' }] } }
  const [account] = parseQuota(JSON.stringify({ reports: [report] })).accounts
  assert.equal(account.provider, 'openai-codex')
  assert.equal(account.limits[0].remaining, 0)
  assert.equal(account.limits[0].resetsAt, 1_800_000_003_000)
  assert.equal(account.credits.count, 1)
  assert.deepEqual(account.credits.expirations, [Date.parse('2027-08-01T00:00:00Z')])
  assert.doesNotMatch(JSON.stringify(account), /private@example.org/)
})

test('malformed or failed reports do not clear the last known quotas as if no accounts exist', () => {
  for (const input of ['{}', '{"reports":[{}]}', '{"reports":[],"accountsWithoutUsage":[{}]}']) assert.throws(() => parseQuota(input))
  assert.deepEqual(parseQuota('{"reports":[]}'), { accounts: [], partial: false })
})

test('a partial result retains healthy accounts, unknown windows and reset expirations', () => {
  const expiresAt = '2027-08-01T00:00:00Z'
  const report = { provider: 'openai-codex', fetchedAt: 1_800_000_000_000, limits: [{ label: '5 hours (Spark)', window: { durationMs: 18000000 } }],
    resetCredits: { availableCount: 1, credits: [{ expiresAt }] } }
  const result = parseQuota(JSON.stringify({ reports: [report], accountsWithoutUsage: [{}] }))
  assert.equal(result.partial, true)
  assert.equal(result.accounts[0].limits[0].remaining, null)
  assert.equal(result.accounts[0].limits[0].label, '5 hours (Spark)')
  assert.deepEqual(result.accounts[0].credits.expirations, [Date.parse(expiresAt)])
  assert.throws(() => parseQuota(JSON.stringify({ reports: [{ ...report, fetchedAt: 9e15 }] })))
})

test('reports from every provider are kept in order, including OpenCode Go windows without durations', () => {
  const reports = [
    { provider: 'openai-codex', fetchedAt: 1_800_000_000_000, metadata: { email: 'private@example.org' },
      limits: [{ label: '30 days', window: { durationMs: 2592000000, resetsAt: 1_800_000_001_000 }, amount: { remainingFraction: 0.98 } }],
      resetCredits: { availableCount: 1, credits: [{ status: 'available', expiresAt: '2027-08-01T00:00:00Z' }] } },
    { provider: 'opencode-go', fetchedAt: 1_800_000_000_500, metadata: { endpoint: 'https://private.example', credentialId: 12 },
      limits: [
        { label: '5 Hour limit', window: { durationMs: 18000000, resetsAt: 1_800_000_002_000 }, amount: { remainingFraction: 0.82 } },
        { label: 'Weekly limit', window: { durationMs: 604800000 }, amount: { remainingFraction: 0.93 } },
        { label: 'Monthly limit', window: { resetsAt: 1_800_000_004_000 }, amount: { remainingFraction: 0.97 } },
      ] },
  ]
  const result = parseQuota(JSON.stringify({ reports, accountsWithoutUsage: [] }))
  assert.equal(result.partial, false)
  assert.deepEqual(result.accounts.map(account => account.provider), ['openai-codex', 'opencode-go'])
  assert.deepEqual(result.accounts[1].limits.map(limit => limit.remaining), [0.82, 0.93, 0.97])
  assert.deepEqual(result.accounts[1].limits.map(limit => limit.durationMs), [18000000, 604800000, null])
  assert.equal(result.accounts[1].limits[2].resetsAt, 1_800_000_004_000)
  assert.equal(result.accounts[1].credits, undefined)
  assert.equal(Object.hasOwn(result.accounts[1], 'credits'), false)
  assert.doesNotMatch(JSON.stringify(result), /private@example\.org|private\.example/)
  // Orca rejects handler results containing undefined values, so JSON round-tripping must be lossless.
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
})

test('a report without a provider is rejected instead of being rendered unlabelled', () => {
  const report = { fetchedAt: 1_800_000_000_000, limits: [{ label: '30 days', window: {} }] }
  assert.throws(() => parseQuota(JSON.stringify({ reports: [report] })))
  assert.throws(() => parseQuota(JSON.stringify({ reports: [{ ...report, provider: '' }] })))
})
