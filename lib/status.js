// Read-only text report for the OpenCode Go account pool, used by the
// `/opencode-pool` human command. Contains account labels, credential refs and
// usage facts only — never a resolved secret.

const USAGE_ORDER = ['rolling', 'weekly', 'monthly']
const USAGE_LABELS = { rolling: '5h 滚动', weekly: '周', monthly: '月' }

function validTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function formatTime(ms, timeZone) {
  if (!validTime(ms)) return '—'
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms))
  } catch {
    return '—'
  }
}

function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000))
  if (total >= 86_400) {
    const days = Math.floor(total / 86_400)
    const hours = Math.floor((total % 86_400) / 3_600)
    return hours > 0 ? `${days}天${hours}小时` : `${days}天`
  }
  if (total >= 3_600) {
    const hours = Math.floor(total / 3_600)
    const minutes = Math.floor((total % 3_600) / 60)
    return minutes > 0 ? `${hours}小时${minutes}分` : `${hours}小时`
  }
  if (total >= 60) {
    const minutes = Math.floor(total / 60)
    const seconds = total % 60
    return seconds > 0 ? `${minutes}分${seconds}秒` : `${minutes}分`
  }
  return `${total}秒`
}

function strategyLabel(snapshot) {
  if (snapshot.strategy === 'fill-first') return 'fill-first（优先用满前一个账号）'
  if (snapshot.stickySessions === false) return 'round-robin（每次请求轮换）'
  return 'round-robin（会话粘性）'
}

function usageLine(account, snapshot, timeZone) {
  const probe = snapshot.usageProbe
  if (probe === undefined) return undefined
  const checkedAt = validTime(account.usageCheckedAt) ? account.usageCheckedAt : undefined
  const errorAt = validTime(account.usageErrorAt) ? account.usageErrorAt : undefined
  if (account.usage === undefined) {
    if (errorAt !== undefined) return `  用量：探测失败（${formatTime(errorAt, timeZone)}），暂无缓存`
    if (account.configured === false) return undefined
    return '  用量：尚未获取（/opencode-pool refresh）'
  }
  const parts = []
  for (const name of USAGE_ORDER) {
    const meter = account.usage[name]
    if (meter === undefined) continue
    const percent = Number.isFinite(meter.percent) ? `${meter.percent}%` : '—'
    const status = typeof meter.status === 'string' && meter.status !== '' && meter.status !== 'ok'
      ? `/${meter.status}`
      : ''
    const reset = validTime(meter.resetsAt) ? `，重置 ${formatTime(meter.resetsAt, timeZone)}` : ''
    parts.push(`${USAGE_LABELS[name]} ${percent}${status}${reset}`)
  }
  const stale = errorAt !== undefined && (checkedAt === undefined || errorAt > checkedAt)
    ? ` · 最近探测失败（${formatTime(errorAt, timeZone)}）`
    : ''
  return `  用量：${parts.length > 0 ? parts.join(' · ') : '无可读窗口'}${stale}`
}

/**
 * Format one pool snapshot as a compact maintenance report.
 *
 * @param {ReturnType<import('./pool.js').createOpenCodeGoPool> extends infer P ? P extends { snapshot(): infer S } ? S : never : never} snapshot
 * @param {{now?: number, timeZone?: string}} [options]
 */
export function formatPoolStatus(snapshot, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const timeZone = typeof options.timeZone === 'string' && options.timeZone.length > 0
    ? options.timeZone
    : 'Asia/Shanghai'
  const accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : []
  const probe = snapshot?.usageProbe
  const lines = [
    `OpenCode Go 账号池 · ${strategyLabel(snapshot)}`,
    probe === undefined
      ? '用量探测：未启用（/opencode-pool refresh 仅检查密钥）'
      : `用量探测：每 ${Math.round(probe.intervalMs / 1000)}s，阈值 ${probe.thresholdPercent}%（用量为已用百分比；/opencode-pool refresh 强制刷新）`,
  ]
  let available = 0
  let cooling = 0
  let missing = 0
  for (const account of accounts) {
    let state
    if (account.configured === false) {
      missing += 1
      state = '密钥未配置（跳过）'
    } else if (account.cooling === true) {
      cooling += 1
      const until = validTime(account.cooldownUntil)
        ? `至 ${formatTime(account.cooldownUntil, timeZone)}（剩余 ${formatRemaining(account.cooldownUntil - now)}）`
        : '冷却中'
      state = `冷却中：${account.cooldownCode ?? '未知'}，${until}`
    } else {
      available += 1
      state = '可用'
    }
    lines.push('', `${account.id} (${account.apiKeyEnv}) · ${state}`)
    const usage = usageLine(account, snapshot, timeZone)
    if (usage !== undefined) lines.push(usage)
    const attempts = Number.isFinite(account.attempts) ? account.attempts : 0
    const successes = Number.isFinite(account.successes) ? account.successes : 0
    const failures = Number.isFinite(account.failures) ? account.failures : 0
    if (attempts > 0 || successes > 0 || failures > 0) {
      const lastFailure = typeof account.lastFailureCode === 'string' && account.lastFailureCode.length > 0
        ? `（最近 ${account.lastFailureCode}）`
        : ''
      lines.push(`  请求 ${attempts} · 成功 ${successes} · 失败 ${failures}${lastFailure}`)
    }
  }
  if (accounts.length === 0) lines.push('', '未配置任何账号。')
  else lines.push('', `共 ${accounts.length} 个账号：${available} 可用 · ${cooling} 冷却中 · ${missing} 未配置`)
  return lines.join('\n')
}
