import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const validDate = n => Number.isFinite(n) && Math.abs(n) <= 8.64e15
const validProvider = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f]/.test(value)

export function parseQuota(stdout) {
  const { reports, accountsWithoutUsage } = JSON.parse(stdout)
  const partial = Boolean(accountsWithoutUsage?.length)
  if (!Array.isArray(reports) || (partial && !reports.length)) throw Error('Usage limits unavailable')
  const accounts = reports.map(({ provider, fetchedAt, limits, resetCredits }) => {
    if (!validProvider(provider) || !validDate(fetchedAt) || !Array.isArray(limits) || !limits.length) throw Error('Invalid usage report')
    // Orca's plugin bridge rejects undefined, even inside otherwise plain objects.
    const account = {
      provider,
      fetchedAt,
      limits: limits.map(({ label, window, amount }) => {
        const remaining = amount?.remainingFraction
        if (remaining != null && (!Number.isFinite(remaining) || remaining < 0 || remaining > 1)) throw Error('Invalid usage window')
        const durationMs = window?.durationMs
        return {
          label: typeof label === 'string' ? label : null,
          durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null,
          resetsAt: validDate(window?.resetsAt) ? window.resetsAt : null,
          remaining: remaining ?? null
        }
      })
    }
    if (resetCredits) {
      account.credits = {
        count: Number.isSafeInteger(resetCredits.availableCount) && resetCredits.availableCount >= 0 ? resetCredits.availableCount : 0,
        expirations: (Array.isArray(resetCredits.credits) ? resetCredits.credits : [])
          .filter(credit => !credit.status || credit.status === 'available')
          .map(credit => Date.parse(credit.expiresAt)).filter(Number.isFinite).sort((a, b) => a - b)
      }
    }
    return account
  })
  return { accounts, partial }
}

let pending
export function readQuota() {
  return pending ??= exec('omp', ['usage', '--json', '--no-extensions'], {
    timeout: 15_000, maxBuffer: 512 * 1024, windowsHide: true
  }).then(({ stdout }) => parseQuota(stdout)).catch(() => {
    // Child errors can include unfiltered account data in stdout/stderr.
    throw Error('Usage limits unavailable')
  }).finally(() => { pending = undefined })
}
