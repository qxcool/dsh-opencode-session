// Browser half of dsh-opencode-session.
//
// Registers a management page on the plugin's own detail page in Plugins
// (slot `plugins.bundle.config`, keyed by the package name). The page talks to
// the loopback-fenced Host API in lib/admin.js and never receives key values
// back from it. Plain lazy-CJS factory, no build step and no DSH Client
// package import: only the `react` module table entry plus host slots/locale.

window.__ModuleLoader__.load({
  id: 'dsh-opencode-session',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useId, useMemo, useRef, useState } = React

    const NS = 'opencodePool'
    const API_PREFIX = '/api/dsh-opencode-session'

    const zh = {
      sectionTitle: '账号池配置与维护',
      sectionSubtitle: '在这里维护 OpenCode Go 的 API Key、调度策略与官方配额用量。密钥只写入本机 DSH 凭据库，不会写入插件配置，也不会回显。',
      loading: '正在读取账号池状态…',
      loadFailed: '读取账号池状态失败：{message}',
      retry: '重试',
      refreshing: '刷新中…',
      refreshUsage: '刷新用量',
      save: '保存',
      saving: '保存中…',
      cancel: '取消',
      usageRefreshed: '已向 OpenCode 重新查询每个账号的用量。',
      refreshFailed: '刷新用量失败：{message}',
      updatedAt: '读取于 {time}',
      poolActiveBadge: '运行中',
      poolOffBadge: '已停用',
      poolNoAccountsBadge: '无可用账号',
      summaryAvailable: '可用账号',
      summaryCooling: '冷却中',
      summaryMissing: '缺少密钥',
      summaryRequests: '请求总数',
      accountsHeading: '账号与密钥',
      accountCount: '共 {count} 个账号',
      noAccounts: '还没有配置账号。在下方添加第一个账号后，账号池才会开始工作。',
      statusAvailable: '可用',
      statusCooling: '冷却中',
      statusUnconfigured: '未配置密钥',
      coolingDetail: '冷却原因 {code}，至 {time}（剩余 {remaining}）',
      coolingUnknown: '原因未知',
      keyStoredMasked: '密钥已保存：{masked}',
      keyStored: '密钥已保存在凭据库',
      keyFromSource: '密钥来自{source}',
      sourceEnv: '启动环境变量',
      sourceProjectEnv: '项目 .env',
      sourceHomeEnv: 'DSH 主目录 .env',
      sourceStore: 'DSH 凭据库',
      keyMissing: '未配置密钥，该账号会被跳过',
      keyStatusError: '无法读取密钥状态：{message}',
      keyFromEnvHint: '该密钥来自环境变量。可点击下方「更新密钥」保存新密钥覆盖它，或修改启动环境。',
      actionSetKey: '设置密钥',
      actionUpdateKey: '更新密钥',
      actionClearKey: '清除密钥',
      actionRemove: '移除账号',
      keyInputLabel: '新的 API Key（{ref}）',
      keyInputPlaceholder: '粘贴 API Key，保存后不回显',
      keyInputHint: '密钥只写入本机 DSH 凭据库，不写入插件配置；保存后下一次请求立即生效，轮换密钥会自动重置该账号的冷却状态。',
      keyEmptyError: '请输入 API Key。',
      keyInvalid: 'API Key 为空，或包含无法放入 HTTP 请求头的字符。',
      keySaveFailed: '保存密钥失败：{message}',
      keySaved: '密钥已保存，下一次请求生效。',
      keyCleared: '已清除保存在凭据库中的密钥。',
      credentialStoreBusy: '凭据库正被其他写入占用，暂时无法保存或清除。请稍后重试；如果持续失败，可能是上次异常退出遗留了凭据写入锁。',
      clearFailed: '清除密钥失败：{message}',
      clearConfirm: '清除 {ref} 保存在凭据库中的密钥？如果还有环境变量提供同一个引用，会继续使用环境变量的值。',
      confirmClear: '确认清除',
      removeConfirm: '从账号池配置中移除账号 {id}？',
      removeClearCheckbox: '同时清除该账号保存在凭据库中的密钥（{ref}）',
      confirmRemove: '确认移除',
      removeFailed: '移除账号失败：{message}',
      removeWarning: '账号已移除，但清除凭据失败：{message}',
      accountRemoved: '账号 {id} 已移除。',
      accountAdded: '账号 {id} 已添加。现在可以为它设置密钥。',
      accountAddedWithKey: '账号 {id} 已添加并保存密钥。',
      accountAddedKeyFailed: '账号 {id} 已添加，但保存密钥失败：{message}。请在账号行中重新设置密钥。',
      addAccount: '添加账号',
      addFormTitle: '添加账号',
      addIdLabel: '账号标识',
      addIdPlaceholder: '例如 backup',
      addIdHint: '用于在报告和页面中区分账号，只能用字母、数字、点、下划线和连字符。',
      addIdRequired: '请输入账号标识。',
      addIdInvalid: '账号标识需为 1–32 个字母、数字、点、下划线或连字符，且以字母或数字开头。',
      addIdExists: '这个账号标识已经存在。',
      addRefLabel: '凭据引用（环境变量名）',
      addRefPlaceholder: '例如 OPENCODE_GO_API_KEY_2',
      addRefHint: '只保存引用名称，不保存密钥值。它同时也是环境变量回退名。',
      addRefRequired: '请输入凭据引用。',
      addRefInvalid: '凭据引用必须是合法的环境变量名（字母、数字、下划线，且不能以数字开头）。',
      addRefExists: '这个凭据引用已经分配给其他账号。',
      addKeyLabel: 'API Key（可选，现在保存）',
      addKeyPlaceholder: '可以留空，稍后在账号行中设置',
      addKeyUnavailable: '当前 profile 不支持在页面内写入密钥，可以只添加账号配置。',
      addSubmit: '添加',
      addFailed: '添加账号失败：{message}',
      usageHeading: '官方配额用量',
      meterRolling: '5 小时滚动',
      meterWeekly: '每周',
      meterMonthly: '每月',
      meterRateLimited: '已限流',
      meterReset: '重置 {time}',
      usageNever: '尚未获取用量。',
      usageProbeDisabled: '未启用主动用量探测。启用后可在这里查看每个账号的滚动、每周和每月配额用量。',
      usageInactive: '账号池当前未运行，启用并保存设置后采集用量。',
      usageProbeError: '用量探测失败（{time}），暂无缓存。',
      usageErrorStale: '最近探测失败（{time}）',
      usageUpdated: '采集于 {time}',
      usageProbeHintRefresh: '点击「刷新用量」可立即探测。',
      usageNoMeters: '官方响应中没有可读的配额窗口。',
      statsRequests: '请求',
      statsSuccess: '成功',
      statsFailed: '失败',
      statsNever: '还没有请求记录。',
      statsLastUsed: '最近使用 {time}',
      statsLastFailure: '最近失败 {code}',
      statsNote: '请求计数保存在当前进程内，重启后清零。配额用量来自 OpenCode 官方用量接口，已用百分比越高表示剩余越少。',
      settingsHeading: '账号池设置',
      settingsDesc: '保存后插件会重载配置并立即应用。账号列表会保留，不受设置保存影响。',
      settingEnabled: '启用账号池',
      settingEnabledHint: '关闭后账号仍会保留，但已列入 providers 的路由不再轮换密钥，页面里的用量探测也会停止。',
      settingStrategy: '调度策略',
      strategyRoundRobin: 'round-robin（轮询）',
      strategyFillFirst: 'fill-first（优先用满前一个账号）',
      settingSticky: '会话粘性',
      settingStickyHint: '仅 round-robin 生效：同一会话固定使用一个账号以保留提示缓存；关闭后每次请求都轮换。',
      settingProbeEnabled: '主动用量探测',
      settingProbeEnabledHint: '调用 OpenCode 官方用量接口；达到阈值或被上游限流时提前冷却账号，失败不会阻断请求。',
      settingProbeThreshold: '冷却阈值（%）',
      settingProbeInterval: '探测间隔（秒）',
      settingProbeTimeout: '探测超时（秒）',
      settingCooldownLimit: '429 限流冷却（分钟）',
      settingCooldownQuota: '402 额度冷却（分钟）',
      settingCooldownAuth: '401/403 鉴权冷却（小时）',
      fieldRange: '请输入 {min}–{max} 的整数。',
      probeSection: '用量探测',
      cooldownSection: '失败冷却',
      saveSettings: '保存设置',
      resetSettings: '还原',
      settingsSaved: '设置已保存，插件已重载。',
      settingsSaveFailed: '保存设置失败：{message}',
      settingsNoChanges: '没有未保存的更改。',
      settingsReloadTimeout: '保存已提交，但等待插件重载超时。请稍后刷新页面查看。',
      configReadOnly: '当前配置层无法在页面内保存，请编辑 profile 的 cordis.patch.yml。',
      credentialsNotWritable: '当前 profile 的凭据服务不支持在页面内写入或清除密钥。',
      errorPoolInactive: '账号池当前未启用。',
      errorUnknown: '未知错误',
      dismiss: '关闭提示',
      refreshStale: '后台刷新失败，显示的是上一次读取的状态：{message}',
      remainingDaysHours: '{d} 天 {h} 小时',
      remainingDays: '{d} 天',
      remainingHoursMinutes: '{h} 小时 {m} 分',
      remainingHours: '{h} 小时',
      remainingMinutesSeconds: '{m} 分 {s} 秒',
      remainingMinutes: '{m} 分',
      remainingSeconds: '{s} 秒',
      remainingSoon: '即将恢复',
    }

    const en = {
      sectionTitle: 'Account pool settings & maintenance',
      sectionSubtitle: 'Maintain OpenCode Go API keys, rotation policy and official quota usage here. Keys are written only to the local DSH credential store, never to plugin config, and are never shown again.',
      loading: 'Reading account pool status…',
      loadFailed: 'Could not read account pool status: {message}',
      retry: 'Retry',
      refreshing: 'Refreshing…',
      refreshUsage: 'Refresh usage',
      save: 'Save',
      saving: 'Saving…',
      cancel: 'Cancel',
      usageRefreshed: 'Queried OpenCode again for every account balance.',
      refreshFailed: 'Could not refresh usage: {message}',
      updatedAt: 'Read at {time}',
      poolActiveBadge: 'Running',
      poolOffBadge: 'Disabled',
      poolNoAccountsBadge: 'No active accounts',
      summaryAvailable: 'Available',
      summaryCooling: 'Cooling down',
      summaryMissing: 'Missing key',
      summaryRequests: 'Total requests',
      accountsHeading: 'Accounts & keys',
      accountCount: '{count} accounts',
      noAccounts: 'No accounts configured yet. Add the first account below to start the pool.',
      statusAvailable: 'Available',
      statusCooling: 'Cooling down',
      statusUnconfigured: 'Key not configured',
      coolingDetail: 'Cooling: {code}, until {time} ({remaining} left)',
      coolingUnknown: 'unknown reason',
      keyStoredMasked: 'Key stored: {masked}',
      keyStored: 'Key stored in the credential store',
      keyFromSource: 'Key from {source}',
      sourceEnv: 'the launch environment',
      sourceProjectEnv: 'the project .env',
      sourceHomeEnv: 'the DSH home .env',
      sourceStore: 'the DSH credential store',
      keyMissing: 'No key configured; this account is skipped',
      keyStatusError: 'Could not read key status: {message}',
      keyFromEnvHint: 'This key comes from the environment. Use Update key below to save a new key that overrides it, or change the launch environment.',
      actionSetKey: 'Set key',
      actionUpdateKey: 'Update key',
      actionClearKey: 'Clear key',
      actionRemove: 'Remove account',
      keyInputLabel: 'New API key ({ref})',
      keyInputPlaceholder: 'Paste the API key; it will not be shown again',
      keyInputHint: 'The key is stored only in the local DSH credential store, not in plugin config. It applies to the next request, and rotating it resets that account cooldown immediately.',
      keyEmptyError: 'Enter an API key.',
      keyInvalid: 'The API key is empty or contains characters that cannot be sent in an HTTP header.',
      keySaveFailed: 'Could not save the key: {message}',
      keySaved: 'Key saved; it takes effect on the next request.',
      keyCleared: 'The stored key was cleared.',
      credentialStoreBusy: 'The DSH credential store is locked by another writer. Retry shortly; if it keeps failing, a leftover credential lock from an interrupted process may need to be removed.',
      clearFailed: 'Could not clear the key: {message}',
      clearConfirm: 'Clear the key for {ref} stored in the credential store? If an environment variable supplies the same reference, that fallback keeps applying.',
      confirmClear: 'Clear key',
      removeConfirm: 'Remove account {id} from the account pool configuration?',
      removeClearCheckbox: 'Also delete this account stored credential ({ref})',
      confirmRemove: 'Remove account',
      removeFailed: 'Could not remove the account: {message}',
      removeWarning: 'The account was removed, but clearing its credential failed: {message}',
      accountRemoved: 'Account {id} removed.',
      accountAdded: 'Account {id} added. You can set its key now.',
      accountAddedWithKey: 'Account {id} added and its key saved.',
      accountAddedKeyFailed: 'Account {id} was added, but saving its key failed: {message}. Use Set key on its row to retry.',
      addAccount: 'Add account',
      addFormTitle: 'Add an account',
      addIdLabel: 'Account id',
      addIdPlaceholder: 'for example backup',
      addIdHint: 'Distinguishes the account in reports and on this page. Use letters, digits, dots, underscores and hyphens.',
      addIdRequired: 'Enter an account id.',
      addIdInvalid: 'Account id must be 1–32 letters, digits, dots, underscores or hyphens, starting with a letter or digit.',
      addIdExists: 'That account id already exists.',
      addRefLabel: 'Credential reference (environment variable name)',
      addRefPlaceholder: 'for example OPENCODE_GO_API_KEY_2',
      addRefHint: 'Only the reference name is stored, never the key value. It is also the environment fallback name.',
      addRefRequired: 'Enter a credential reference.',
      addRefInvalid: 'Credential reference must be a valid environment variable name: letters, digits and underscores, not starting with a digit.',
      addRefExists: 'That credential reference is already assigned to another account.',
      addKeyLabel: 'API key (optional, save now)',
      addKeyPlaceholder: 'Leave empty to set it later on the account row',
      addKeyUnavailable: 'This profile cannot write keys from the page; you can still add the account configuration.',
      addSubmit: 'Add',
      addFailed: 'Could not add the account: {message}',
      usageHeading: 'Official quota usage',
      meterRolling: '5-hour rolling',
      meterWeekly: 'Weekly',
      meterMonthly: 'Monthly',
      meterRateLimited: 'Rate limited',
      meterReset: 'Resets {time}',
      usageNever: 'Usage has not been read yet.',
      usageProbeDisabled: 'Proactive usage probing is off. Enable it to see each account rolling, weekly and monthly quota usage here.',
      usageInactive: 'The pool is not running. Enable and save settings to collect usage.',
      usageProbeError: 'Usage probe failed at {time}; no cached reading.',
      usageErrorStale: 'Last probe failed at {time}',
      usageUpdated: 'Checked {time}',
      usageProbeHintRefresh: 'Choose Refresh usage to probe now.',
      usageNoMeters: 'The official response contained no readable quota window.',
      statsRequests: 'Requests',
      statsSuccess: 'Succeeded',
      statsFailed: 'Failed',
      statsNever: 'No requests recorded yet.',
      statsLastUsed: 'Last used {time}',
      statsLastFailure: 'Last failure {code}',
      statsNote: 'Request counters live in this process and reset on restart. Quota usage comes from the official OpenCode usage endpoint; higher used percentages mean less headroom.',
      settingsHeading: 'Pool settings',
      settingsDesc: 'Saving reloads the plugin configuration and applies it immediately. The account list is kept.',
      settingEnabled: 'Enable account pool',
      settingEnabledHint: 'When off, accounts stay listed, but routes in providers stop rotating keys and usage probing stops.',
      settingStrategy: 'Strategy',
      strategyRoundRobin: 'round-robin',
      strategyFillFirst: 'fill-first (exhaust the earliest account first)',
      settingSticky: 'Sticky sessions',
      settingStickyHint: 'Round-robin only: keep one conversation on one account to preserve prompt cache; off rotates every request.',
      settingProbeEnabled: 'Proactive usage probing',
      settingProbeEnabledHint: 'Reads the official OpenCode usage endpoint and cools accounts at the threshold or when upstream rate-limits them. Probe failures never block requests.',
      settingProbeThreshold: 'Cooldown threshold (%)',
      settingProbeInterval: 'Probe interval (seconds)',
      settingProbeTimeout: 'Probe timeout (seconds)',
      settingCooldownLimit: '429 rate-limit cooldown (minutes)',
      settingCooldownQuota: '402 quota cooldown (minutes)',
      settingCooldownAuth: '401/403 auth cooldown (hours)',
      fieldRange: 'Enter a whole number from {min} to {max}.',
      probeSection: 'Usage probing',
      cooldownSection: 'Failure cooldowns',
      saveSettings: 'Save settings',
      resetSettings: 'Reset',
      settingsSaved: 'Settings saved and plugin reloaded.',
      settingsSaveFailed: 'Could not save settings: {message}',
      settingsNoChanges: 'No unsaved changes.',
      settingsReloadTimeout: 'The save was submitted, but the plugin did not reload in time. Refresh the page shortly.',
      configReadOnly: 'This configuration layer cannot be saved here; edit the profile cordis.patch.yml.',
      credentialsNotWritable: 'The credential service in this profile cannot write or clear keys from the page.',
      errorPoolInactive: 'The account pool is not active.',
      errorUnknown: 'Unknown error',
      dismiss: 'Dismiss notice',
      refreshStale: 'Background refresh failed; showing the last reading: {message}',
      remainingDaysHours: '{d}d {h}h',
      remainingDays: '{d}d',
      remainingHoursMinutes: '{h}h {m}m',
      remainingHours: '{h}h',
      remainingMinutesSeconds: '{m}m {s}s',
      remainingMinutes: '{m}m',
      remainingSeconds: '{s}s',
      remainingSoon: 'about to recover',
    }

    const SOURCE_KEYS = {
      env: 'sourceEnv',
      'project-env': 'sourceProjectEnv',
      'home-env': 'sourceHomeEnv',
      file: 'sourceStore',
      stored: 'sourceStore',
    }

    const ERROR_KEYS = {
      POOL_INACTIVE: 'errorPoolInactive',
      INVALID_CREDENTIAL_VALUE: 'keyInvalid',
      INVALID_ACCOUNT_ID: 'addIdInvalid',
      INVALID_CREDENTIAL_REF: 'addRefInvalid',
      ACCOUNT_ID_EXISTS: 'addIdExists',
      CREDENTIAL_REF_EXISTS: 'addRefExists',
      CONFIG_UNAVAILABLE: 'configReadOnly',
      CREDENTIALS_UNAVAILABLE: 'credentialsNotWritable',
      CREDENTIAL_STORE_BUSY: 'credentialStoreBusy',
      RELOAD_TIMEOUT: 'settingsReloadTimeout',
    }

    function errorMessage(t, error) {
      const key = error && error.code ? ERROR_KEYS[error.code] : undefined
      if (key !== undefined) return t(key)
      const message = error && typeof error.message === 'string' && error.message.length > 0 ? error.message : undefined
      return message !== undefined ? message : t('errorUnknown')
    }

    async function api(path, options = {}) {
      const init = { credentials: 'same-origin', cache: 'no-store', ...options, headers: { accept: 'application/json', ...(options.headers || {}) } }
      if (options.body !== undefined) init.headers['content-type'] = 'application/json'
      let response
      try {
        response = await fetch(API_PREFIX + path, init)
      } catch (error) {
        const failure = new Error(error && error.message ? error.message : 'network error')
        failure.network = true
        throw failure
      }
      let payload
      try {
        payload = await response.json()
      } catch {
        payload = undefined
      }
      if (!response.ok || payload === undefined || payload.ok === false) {
        const failure = new Error(payload && typeof payload.message === 'string' ? payload.message : `HTTP ${response.status}`)
        if (payload && typeof payload.code === 'string') failure.code = payload.code
        failure.status = response.status
        throw failure
      }
      return payload
    }

    function formatClock(timestamp) {
      if (!Number.isFinite(timestamp)) return '—'
      try {
        return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(timestamp))
      } catch {
        return new Date(timestamp).toLocaleTimeString()
      }
    }

    function formatDateTime(timestamp) {
      if (!Number.isFinite(timestamp) || timestamp <= 0) return '—'
      try {
        return new Intl.DateTimeFormat(undefined, {
          year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
        }).format(new Date(timestamp))
      } catch {
        return new Date(timestamp).toLocaleString()
      }
    }

    function formatRemaining(t, milliseconds) {
      const total = Math.max(0, Math.ceil(milliseconds / 1000))
      if (total >= 86400) {
        const days = Math.floor(total / 86400)
        const hours = Math.floor((total % 86400) / 3600)
        return hours > 0 ? t('remainingDaysHours', { d: days, h: hours }) : t('remainingDays', { d: days })
      }
      if (total >= 3600) {
        const hours = Math.floor(total / 3600)
        const minutes = Math.floor((total % 3600) / 60)
        return minutes > 0 ? t('remainingHoursMinutes', { h: hours, m: minutes }) : t('remainingHours', { h: hours })
      }
      if (total >= 60) {
        const minutes = Math.floor(total / 60)
        const seconds = total % 60
        return seconds > 0 ? t('remainingMinutesSeconds', { m: minutes, s: seconds }) : t('remainingMinutes', { m: minutes })
      }
      if (total > 0) return t('remainingSeconds', { s: total })
      return t('remainingSoon')
    }

    function displayPercent(value) {
      if (!Number.isFinite(value)) return '—'
      return Number.isInteger(value) ? `${value}%` : `${Math.round(value * 10) / 10}%`
    }

    function formatNumber(value) {
      if (!Number.isFinite(value)) return ''
      return String(Math.round(value * 100) / 100)
    }

    function suggestAccount(accounts) {
      const ids = new Set(accounts.map((account) => account.id))
      const refs = new Set(accounts.map((account) => account.apiKeyEnv))
      let index = accounts.length + 1
      let id = `account-${index}`
      while (ids.has(id)) {
        index += 1
        id = `account-${index}`
      }
      let apiKeyEnv = 'OPENCODE_GO_API_KEY'
      if (refs.has(apiKeyEnv)) {
        let suffix = 2
        while (refs.has(`OPENCODE_GO_API_KEY_${suffix}`)) suffix += 1
        apiKeyEnv = `OPENCODE_GO_API_KEY_${suffix}`
      }
      return { id, apiKeyEnv }
    }

    function settingsKey(settings) {
      return JSON.stringify(settings)
    }

    const CSS = `
.ocp-root{display:flex;flex-direction:column;gap:14px;width:100%;min-width:0;margin:6px 0 2px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;box-sizing:border-box}
.ocp-root *,.ocp-root *::before,.ocp-root *::after{box-sizing:border-box}
.ocp-card{min-width:0;display:flex;flex-direction:column;gap:12px;padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.ocp-head{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:10px 12px}
.ocp-head-copy{flex:1 1 260px;min-width:0}
.ocp-title{margin:0;font-size:15px;font-weight:600;line-height:1.4;letter-spacing:normal}
.ocp-subtitle{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.55;overflow-wrap:anywhere}
.ocp-head-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.ocp-meta{display:flex;flex-wrap:wrap;gap:2px 12px;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.ocp-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer}
.ocp-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l2)}
.ocp-btn:disabled{opacity:.5;cursor:not-allowed}
.ocp-btn-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.ocp-btn-primary:hover:not(:disabled){background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);opacity:.9}
.ocp-btn-danger{color:var(--dsw-alias-state-error-primary)}
.ocp-btn-danger:hover:not(:disabled){border-color:var(--dsw-alias-state-error-primary)}
.ocp-btn:focus-visible,.ocp-input:focus-visible,.ocp-select:focus-visible,.ocp-checkbox:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.ocp-badge{display:inline-flex;align-items:center;height:22px;padding:0 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600;line-height:1;white-space:nowrap}
.ocp-badge-success{color:var(--dsw-alias-state-success-primary)}
.ocp-badge-warn{color:var(--dsw-alias-state-warn-primary)}
.ocp-badge-error{color:var(--dsw-alias-state-error-primary)}
.ocp-badge-brand{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.ocp-badge-idle{color:var(--dsw-alias-label-secondary)}
.ocp-notices{position:sticky;top:8px;z-index:5;display:flex;flex-direction:column;gap:8px;min-width:0}
.ocp-notice{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);font-size:12px;line-height:1.5}
.ocp-notice-success{color:var(--dsw-alias-state-success-primary)}
.ocp-notice-error{color:var(--dsw-alias-state-error-primary)}
.ocp-notice-warn{color:var(--dsw-alias-state-warn-primary)}
.ocp-notice-text{flex:1;min-width:0;overflow-wrap:anywhere}
.ocp-notice-close{appearance:none;flex:none;padding:0 2px;border:none;border-radius:4px;background:transparent;color:inherit;font:inherit;font-size:16px;line-height:1.2;cursor:pointer}
.ocp-notice-close:focus-visible{outline:2px solid currentColor;outline-offset:2px}
.ocp-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.ocp-summary-item{display:flex;flex-direction:column;gap:2px;min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.ocp-summary-value{font-size:18px;font-weight:600;line-height:1.25;font-variant-numeric:tabular-nums}
.ocp-summary-label{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.ocp-tone-success{color:var(--dsw-alias-state-success-primary)}
.ocp-tone-warn{color:var(--dsw-alias-state-warn-primary)}
.ocp-tone-error{color:var(--dsw-alias-state-error-primary)}
.ocp-tone-brand{color:var(--dsw-alias-brand-primary)}
.ocp-section-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:4px 10px;min-width:0}
.ocp-section-title{margin:0;font-size:13px;font-weight:600;line-height:1.45}
.ocp-section-count{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.5}
.ocp-empty,.ocp-hint,.ocp-status-text{margin:0;font-size:11px;line-height:1.55;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.ocp-error-text{color:var(--dsw-alias-state-error-primary)}
.ocp-accounts{display:flex;flex-direction:column;gap:10px;min-width:0}
.ocp-account{display:flex;flex-direction:column;gap:10px;min-width:0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.ocp-account-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;min-width:0}
.ocp-account-id{font-size:14px;font-weight:600;line-height:1.4;overflow-wrap:anywhere}
.ocp-ref{display:inline-block;max-width:100%;padding:1px 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.5;overflow-wrap:anywhere}
.ocp-account-head .ocp-badge{margin-left:auto}
.ocp-key-line{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;min-width:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.ocp-key-text{min-width:0;overflow-wrap:anywhere}
.ocp-key-text-stored{color:var(--dsw-alias-label-primary)}
.ocp-actions{display:flex;flex-wrap:wrap;gap:8px}
.ocp-key-form,.ocp-confirm{display:flex;flex-direction:column;gap:8px;min-width:0;padding:10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);font-size:12px}
.ocp-confirm p{margin:0;line-height:1.55;overflow-wrap:anywhere}
.ocp-form-label{font-size:12px;font-weight:500;line-height:1.45}
.ocp-inline{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.ocp-inline .ocp-input{flex:1 1 200px}
.ocp-input,.ocp-select{width:100%;min-width:0;height:30px;padding:0 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1.4}
.ocp-input::placeholder{color:var(--dsw-alias-label-secondary);opacity:.8}
.ocp-input:disabled,.ocp-select:disabled{opacity:.55;cursor:not-allowed}
.ocp-input.ocp-invalid{border-color:var(--dsw-alias-state-error-primary)}
.ocp-check-line{display:flex;align-items:flex-start;gap:8px;min-width:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary);cursor:pointer}
.ocp-checkbox{flex:none;width:16px;height:16px;margin:2px 0 0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.ocp-checkbox:disabled{cursor:not-allowed}
.ocp-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
.ocp-stat{display:flex;flex-direction:column;gap:1px;min-width:0;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
.ocp-stat-label{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-secondary)}
.ocp-stat-value{font-size:13px;font-weight:600;line-height:1.35;font-variant-numeric:tabular-nums}
.ocp-stat-meta{display:flex;flex-wrap:wrap;gap:2px 10px;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.ocp-usage{display:flex;flex-direction:column;gap:8px;min-width:0}
.ocp-usage-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:2px 10px}
.ocp-usage-title{font-size:12px;font-weight:600;line-height:1.4}
.ocp-usage-checked{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-secondary)}
.ocp-meters{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.ocp-meter{display:flex;flex-direction:column;gap:4px;min-width:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
.ocp-meter-top{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:2px 6px}
.ocp-meter-name{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-secondary)}
.ocp-meter-value{font-size:14px;font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums}
.ocp-meter-track{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.ocp-meter-fill{height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary)}
.ocp-meter-fill.ocp-tone-warn{background:var(--dsw-alias-state-warn-primary)}
.ocp-meter-fill.ocp-tone-error{background:var(--dsw-alias-state-error-primary)}
.ocp-meter-foot{display:flex;flex-wrap:wrap;justify-content:space-between;gap:2px 6px;min-height:16px;font-size:11px;line-height:1.45;color:var(--dsw-alias-label-secondary)}
.ocp-meter-status-error{color:var(--dsw-alias-state-error-primary)}
.ocp-add{margin-top:2px}
.ocp-add-form{display:flex;flex-direction:column;gap:10px;padding:12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.ocp-form-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px 12px}
.ocp-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.ocp-field>label{font-size:11px;font-weight:500;line-height:1.4;color:var(--dsw-alias-label-secondary)}
.ocp-field-error{margin:0;font-size:11px;line-height:1.4;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}
.ocp-subhead{margin:2px 0 0;font-size:12px;font-weight:600;line-height:1.4}
.ocp-divider{height:1px;margin:0;border:none;background:var(--dsw-alias-border-l1)}
.ocp-settings{display:flex;flex-direction:column;gap:12px;min-width:0}
.ocp-toggle-group{display:flex;flex-direction:column;gap:10px}
.ocp-toggle-row{display:flex;align-items:flex-start;gap:9px;min-width:0}
.ocp-toggle-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.ocp-toggle-label{font-size:12px;font-weight:600;line-height:1.45;cursor:pointer;overflow-wrap:anywhere}
.ocp-settings-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.ocp-settings-status{margin:0;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
@media (max-width:520px){.ocp-summary{grid-template-columns:repeat(2,minmax(0,1fr))}.ocp-meters{grid-template-columns:1fr}.ocp-form-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:380px){.ocp-form-grid{grid-template-columns:1fr}.ocp-stats{grid-template-columns:repeat(3,minmax(0,1fr))}}
`

    function StatusBadge({ tone, children }) {
      return h('span', { className: `ocp-badge ocp-badge-${tone}` }, children)
    }

    function Notice({ t, kind, text, onDismiss }) {
      const role = kind === 'error' ? 'alert' : 'status'
      return h('div', { className: `ocp-notice ocp-notice-${kind}`, role },
        h('span', { className: 'ocp-notice-text' }, text),
        typeof onDismiss === 'function'
          ? h('button', { type: 'button', className: 'ocp-notice-close', 'aria-label': t('dismiss'), onClick: onDismiss }, '×')
          : null,
      )
    }

    function Toggle(props) {
      const { id, label, checked, onChange, disabled, hint } = props
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { className: 'ocp-toggle-row' },
        h('input', {
          id, type: 'checkbox', role: 'switch', className: 'ocp-checkbox',
          'aria-checked': checked ? 'true' : 'false',
          'aria-describedby': hintId,
          checked, disabled: disabled === true,
          onChange: (event) => onChange(event.target.checked),
        }),
        h('div', { className: 'ocp-toggle-copy' },
          h('label', { htmlFor: id, className: 'ocp-toggle-label' }, label),
          hint ? h('p', { className: 'ocp-hint', id: hintId }, hint) : null,
        ),
      )
    }

    function NumberField(props) {
      const { id, label, value, onChange, min, max, step, disabled, error, hint } = props
      const hintId = hint ? `${id}-hint` : undefined
      const errorId = error ? `${id}-error` : undefined
      const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined
      return h('div', { className: 'ocp-field' },
        h('label', { htmlFor: id }, label),
        h('input', {
          id, type: 'number', className: error ? 'ocp-input ocp-invalid' : 'ocp-input',
          inputMode: 'numeric', min, max, step: step === undefined ? 1 : step,
          value, disabled: disabled === true,
          'aria-invalid': error ? 'true' : undefined,
          'aria-describedby': describedBy,
          'aria-errormessage': errorId,
          onChange: (event) => onChange(event.target.value),
        }),
        hint ? h('p', { className: 'ocp-hint', id: hintId }, hint) : null,
        error ? h('p', { className: 'ocp-field-error', id: errorId, role: 'alert' }, error) : null,
      )
    }

    function AccountCard(props) {
      const {
        t, account, poolActive, probeEnabled, thresholdPercent, timeOffset, capabilities, now,
        busy, keyOpen, keyDraft, keyError, keySaving, confirm, onOpenKey, onCancelKey, onKeyDraft,
        onSaveKey, onAskClear, onAskRemove, onCancelConfirm, onToggleClearCredential, onClearKey,
        onRemoveAccount,
      } = props
      const keyInputId = useId()
      const keyHintId = `${keyInputId}-hint`
      const updateButtonRef = useRef(null)
      const clearButtonRef = useRef(null)
      const removeButtonRef = useRef(null)
      const clearCancelRef = useRef(null)
      const removeCancelRef = useRef(null)
      const confirmReturnRef = useRef(null)
      const wasKeyOpen = useRef(false)
      const hadConfirm = useRef(false)
      const credential = account.credential || {}
      const storedKey = credential.source === 'file'
      const statusTone = !account.configured ? 'idle' : account.cooling ? 'warn' : 'success'
      const statusText = !account.configured ? t('statusUnconfigured') : account.cooling ? t('statusCooling') : t('statusAvailable')
      const sourceKey = credential.source ? SOURCE_KEYS[credential.source] : undefined
      let keyText
      let keyStored = false
      if (credential.error) {
        keyText = t('keyStatusError', { message: credential.error })
      } else if (!account.configured) {
        keyText = t('keyMissing')
      } else if (storedKey) {
        keyStored = true
        keyText = typeof credential.masked === 'string' && credential.masked.length > 0
          ? t('keyStoredMasked', { masked: credential.masked })
          : t('keyStored')
      } else if (sourceKey !== undefined) {
        keyText = t('keyFromSource', { source: t(sourceKey) })
      } else if (credential.source) {
        keyText = t('keyFromSource', { source: credential.source })
      } else {
        keyText = t('keyStored')
      }
      const remaining = account.cooling && Number.isFinite(account.cooldownUntil)
        ? formatRemaining(t, account.cooldownUntil - now)
        : undefined
      const actionBusy = busy !== null
      const hasRequests = account.attempts > 0 || account.successes > 0 || account.failures > 0
      const usage = account.usage
      const checkedAt = account.usageCheckedAt
      const errorAt = account.usageErrorAt
      const staleError = usage !== undefined && errorAt !== undefined && Number.isFinite(errorAt)
        && (!Number.isFinite(checkedAt) || errorAt > checkedAt)

      const meters = []
      if (usage !== undefined && usage !== null) {
        const definitions = [
          ['rolling', 'meterRolling'],
          ['weekly', 'meterWeekly'],
          ['monthly', 'meterMonthly'],
        ]
        for (const [name, labelKey] of definitions) {
          const meter = usage[name]
          if (meter === undefined || meter === null) continue
          const percent = Number(meter.percent)
          const clamped = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0
          const limited = meter.status === 'rate-limited'
          const tone = limited || (Number.isFinite(percent) && percent >= thresholdPercent) ? 'error'
            : (Number.isFinite(percent) && percent >= thresholdPercent - 10) ? 'warn' : 'brand'
          const resetText = Number.isFinite(meter.resetsAt) && meter.resetsAt > 0
            ? t('meterReset', { time: formatDateTime(meter.resetsAt) })
            : ''
          let statusLabel = ''
          if (limited) statusLabel = t('meterRateLimited')
          else if (typeof meter.status === 'string' && meter.status.length > 0 && meter.status !== 'ok') statusLabel = meter.status
          meters.push(h('div', { className: 'ocp-meter', key: name },
            h('div', { className: 'ocp-meter-top' },
              h('span', { className: 'ocp-meter-name' }, t(labelKey)),
              h('span', { className: `ocp-meter-value ocp-tone-${tone}` }, displayPercent(Number.isFinite(percent) ? percent : undefined)),
            ),
            h('div', {
              className: 'ocp-meter-track', role: 'progressbar',
              'aria-label': t(labelKey), 'aria-valuemin': 0, 'aria-valuemax': 100,
              'aria-valuenow': clamped,
            }, h('div', { className: `ocp-meter-fill ocp-tone-${tone}`, style: { width: `${clamped}%` } })),
            h('div', { className: 'ocp-meter-foot' },
              h('span', null, resetText),
              statusLabel ? h('span', { className: 'ocp-meter-status-error' }, statusLabel) : null,
            ),
          ))
        }
      }

      let usageBody
      if (!account.configured) {
        usageBody = null
      } else if (!poolActive) {
        usageBody = h('p', { className: 'ocp-hint' }, t('usageInactive'))
      } else if (!probeEnabled) {
        usageBody = h('p', { className: 'ocp-hint' }, t('usageProbeDisabled'))
      } else if (usage === undefined || usage === null) {
        usageBody = h('p', { className: errorAt ? 'ocp-hint ocp-error-text' : 'ocp-hint' },
          errorAt ? t('usageProbeError', { time: formatDateTime(errorAt) }) : `${t('usageNever')} ${t('usageProbeHintRefresh')}`)
      } else {
        usageBody = h(React.Fragment, null,
          meters.length > 0
            ? h('div', { className: 'ocp-meters' }, meters)
            : h('p', { className: 'ocp-hint' }, t('usageNoMeters')),
          staleError ? h('p', { className: 'ocp-hint ocp-error-text' }, t('usageErrorStale', { time: formatDateTime(errorAt) })) : null,
        )
      }

      const showUsageTitle = account.configured && poolActive && probeEnabled
      const removeConfirm = confirm && confirm.kind === 'remove' && confirm.id === account.id
      const clearConfirm = confirm && confirm.kind === 'clear' && confirm.ref === account.apiKeyEnv
      const confirmOpen = clearConfirm || removeConfirm

      // Return keyboard focus to the control that opened an inline editor or
      // confirmation; when a saved key hides its Clear button, fall back to
      // the account's Set/Update key button.
      useEffect(() => {
        if (keyOpen) {
          wasKeyOpen.current = true
          return
        }
        if (!wasKeyOpen.current) return
        wasKeyOpen.current = false
        const target = updateButtonRef.current
        if (target && !target.disabled) target.focus()
      }, [keyOpen])

      useEffect(() => {
        if (confirmOpen) {
          hadConfirm.current = true
          const target = clearConfirm ? clearCancelRef.current : removeCancelRef.current
          if (target && !target.disabled) target.focus()
          return
        }
        if (!hadConfirm.current) return
        hadConfirm.current = false
        const returnTarget = confirmReturnRef.current
        if (returnTarget && returnTarget.isConnected && !returnTarget.disabled) {
          returnTarget.focus()
        } else {
          const fallback = updateButtonRef.current
          if (fallback && !fallback.disabled) fallback.focus()
        }
      }, [confirmOpen, clearConfirm, removeConfirm])

      return h('article', { className: 'ocp-account', 'aria-label': account.id },
        h('div', { className: 'ocp-account-head' },
          h('span', { className: 'ocp-account-id' }, account.id),
          h('code', { className: 'ocp-ref' }, account.apiKeyEnv),
          h(StatusBadge, { tone: statusTone }, statusText),
        ),
        account.cooling
          ? h('p', { className: 'ocp-status-text ocp-tone-warn' },
            t('coolingDetail', { code: account.cooldownCode || t('coolingUnknown'), time: formatDateTime(account.cooldownUntil), remaining: remaining || t('remainingSoon') }))
          : null,
        h('div', { className: 'ocp-key-line' },
          h('span', { className: keyStored ? 'ocp-key-text ocp-key-text-stored' : 'ocp-key-text' }, keyText),
          account.configured && !storedKey && credential.source && credential.source !== 'file'
            ? h('span', { className: 'ocp-hint' }, t('keyFromEnvHint'))
            : null,
        ),
        h('div', { className: 'ocp-actions' },
          capabilities.canManageCredentials && !keyOpen
            ? h('button', {
              type: 'button', className: 'ocp-btn', ref: updateButtonRef, disabled: actionBusy,
              onClick: () => onOpenKey(account),
            }, account.configured ? t('actionUpdateKey') : t('actionSetKey'))
            : null,
          capabilities.canManageCredentials && storedKey && !keyOpen
            ? h('button', {
              type: 'button', className: 'ocp-btn ocp-btn-danger', ref: clearButtonRef, disabled: actionBusy,
              onClick: () => { confirmReturnRef.current = clearButtonRef.current; onAskClear(account) },
            }, t('actionClearKey'))
            : null,
          capabilities.canEditConfig && !keyOpen
            ? h('button', {
              type: 'button', className: 'ocp-btn ocp-btn-danger', ref: removeButtonRef, disabled: actionBusy,
              onClick: () => { confirmReturnRef.current = removeButtonRef.current; onAskRemove(account) },
            }, t('actionRemove'))
            : null,
        ),
        keyOpen
          ? h('form', {
            className: 'ocp-key-form', noValidate: true,
            onSubmit: (event) => { event.preventDefault(); onSaveKey(account) },
            onKeyDown: (event) => {
              if (event.key === 'Escape' && !keySaving) {
                event.preventDefault()
                event.stopPropagation()
                onCancelKey()
              }
            },
          },
          h('label', { className: 'ocp-form-label', htmlFor: keyInputId }, t('keyInputLabel', { ref: account.apiKeyEnv })),
          h('div', { className: 'ocp-inline' },
            h('input', {
              id: keyInputId, type: 'password', className: 'ocp-input',
              value: keyDraft, placeholder: t('keyInputPlaceholder'),
              autoComplete: 'off', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false,
              disabled: keySaving || actionBusy, autoFocus: true,
              'aria-describedby': keyHintId,
              onChange: (event) => onKeyDraft(event.target.value),
            }),
            h('button', { type: 'submit', className: 'ocp-btn ocp-btn-primary', disabled: keySaving || actionBusy || keyDraft.trim().length === 0 },
              keySaving ? t('saving') : t('save')),
            h('button', { type: 'button', className: 'ocp-btn', disabled: keySaving, onClick: onCancelKey }, t('cancel')),
          ),
          h('p', { className: 'ocp-hint', id: keyHintId }, t('keyInputHint')),
          keyError ? h('p', { className: 'ocp-error-text ocp-hint', role: 'alert' }, keyError) : null,
        )
          : null,
        clearConfirm
          ? h('div', {
            className: 'ocp-confirm', role: 'group', 'aria-label': t('actionClearKey'),
            onKeyDown: (event) => {
              if (event.key === 'Escape' && !actionBusy) {
                event.preventDefault()
                event.stopPropagation()
                onCancelConfirm()
              }
            },
          },
            h('p', null, t('clearConfirm', { ref: account.apiKeyEnv })),
            h('div', { className: 'ocp-inline' },
              h('button', { type: 'button', className: 'ocp-btn ocp-btn-danger', disabled: actionBusy, onClick: () => onClearKey(account) }, t('confirmClear')),
              h('button', { type: 'button', className: 'ocp-btn', ref: clearCancelRef, disabled: actionBusy, onClick: onCancelConfirm }, t('cancel')),
            ),
          )
          : null,
        removeConfirm
          ? h('div', {
            className: 'ocp-confirm', role: 'group', 'aria-label': t('actionRemove'),
            onKeyDown: (event) => {
              if (event.key === 'Escape' && !actionBusy) {
                event.preventDefault()
                event.stopPropagation()
                onCancelConfirm()
              }
            },
          },
            h('p', null, t('removeConfirm', { id: account.id })),
            storedKey
              ? h('label', { className: 'ocp-check-line' },
                h('input', {
                  type: 'checkbox', className: 'ocp-checkbox',
                  checked: confirm.clearCredential === true,
                  onChange: (event) => onToggleClearCredential(event.target.checked),
                }),
                h('span', null, t('removeClearCheckbox', { ref: account.apiKeyEnv })),
              )
              : null,
            h('div', { className: 'ocp-inline' },
              h('button', { type: 'button', className: 'ocp-btn ocp-btn-danger', disabled: actionBusy, onClick: () => onRemoveAccount(account) }, t('confirmRemove')),
              h('button', { type: 'button', className: 'ocp-btn', ref: removeCancelRef, disabled: actionBusy, onClick: onCancelConfirm }, t('cancel')),
            ),
          )
          : null,
        account.configured && poolActive
          ? h('div', { className: 'ocp-stats' },
            h('div', { className: 'ocp-stat' }, h('span', { className: 'ocp-stat-label' }, t('statsRequests')), h('span', { className: 'ocp-stat-value' }, String(account.attempts))),
            h('div', { className: 'ocp-stat' }, h('span', { className: 'ocp-stat-label' }, t('statsSuccess')), h('span', { className: 'ocp-stat-value ocp-tone-success' }, String(account.successes))),
            h('div', { className: 'ocp-stat' }, h('span', { className: 'ocp-stat-label' }, t('statsFailed')), h('span', { className: account.failures > 0 ? 'ocp-stat-value ocp-tone-error' : 'ocp-stat-value' }, String(account.failures))),
          )
          : null,
        account.configured && poolActive && (hasRequests || account.lastUsedAt || account.lastFailureCode)
          ? h('div', { className: 'ocp-stat-meta' },
            account.lastUsedAt ? h('span', null, t('statsLastUsed', { time: formatDateTime(account.lastUsedAt) })) : null,
            account.lastFailureCode ? h('span', { className: 'ocp-error-text' }, t('statsLastFailure', { code: account.lastFailureCode })) : null,
          )
          : null,
        account.configured && poolActive && !hasRequests && !account.lastUsedAt
          ? h('p', { className: 'ocp-hint' }, t('statsNever'))
          : null,
        showUsageTitle || usageBody
          ? h('div', { className: 'ocp-usage' },
            showUsageTitle
              ? h('div', { className: 'ocp-usage-head' },
                h('span', { className: 'ocp-usage-title' }, t('usageHeading')),
                Number.isFinite(checkedAt) && checkedAt > 0
                  ? h('span', { className: 'ocp-usage-checked' }, t('usageUpdated', { time: formatClock(checkedAt) }))
                  : null,
              )
              : null,
            usageBody,
          )
          : null,
      )
    }

    function AddAccountForm(props) {
      const { t, accounts, canManageCredentials, mutateConfig, applyData, onNotice, blocked } = props
      const unavailable = blocked === true
      const [open, setOpen] = useState(false)
      const [id, setId] = useState('')
      const [ref, setRef] = useState('')
      const [keyValue, setKeyValue] = useState('')
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const idInput = useId()
      const refInput = useId()
      const keyInput = useId()
      const errorId = `${idInput}-add-error`
      const idHintId = `${idInput}-hint`
      const refHintId = `${refInput}-hint`
      const keyHintId = `${keyInput}-hint`
      const triggerRef = useRef(null)
      const wasOpen = useRef(false)

      useEffect(() => {
        if (open) {
          wasOpen.current = true
          return
        }
        if (!wasOpen.current) return
        wasOpen.current = false
        const target = triggerRef.current
        if (target && !target.disabled) target.focus()
      }, [open, unavailable])

      function openForm() {
        if (unavailable) return
        const suggestion = suggestAccount(accounts)
        setId(suggestion.id)
        setRef(suggestion.apiKeyEnv)
        setKeyValue('')
        setError(null)
        setOpen(true)
      }

      function closeForm() {
        if (busy || unavailable) return
        setOpen(false)
        setKeyValue('')
        setError(null)
      }

      async function submit(event) {
        event.preventDefault()
        if (busy || unavailable) return
        const idValue = id.trim()
        const refValue = ref.trim()
        if (idValue.length === 0) { setError(t('addIdRequired')); return }
        if (refValue.length === 0) { setError(t('addRefRequired')); return }
        const secret = canManageCredentials ? keyValue : ''
        setBusy(true)
        setError(null)
        try {
          await mutateConfig(
            { action: 'add-account', id: idValue, apiKeyEnv: refValue },
            (payload) => Array.isArray(payload.accounts) && payload.accounts.some((account) => account.id === idValue),
          )
          if (secret.trim().length > 0) {
            try {
              const payload = await api('/credential', {
                method: 'POST',
                body: JSON.stringify({ action: 'set', apiKeyEnv: refValue, value: secret }),
              })
              applyData(payload)
            } catch (keyFailure) {
              setBusy(false)
              setOpen(false)
              setKeyValue('')
              onNotice({ kind: 'error', text: t('accountAddedKeyFailed', { id: idValue, message: errorMessage(t, keyFailure) }) })
              return
            }
          }
          setBusy(false)
          setOpen(false)
          setKeyValue('')
          setId('')
          setRef('')
          onNotice({
            kind: 'success',
            text: secret.trim().length > 0 ? t('accountAddedWithKey', { id: idValue }) : t('accountAdded', { id: idValue }),
          })
        } catch (failure) {
          setBusy(false)
          setError(t('addFailed', { message: errorMessage(t, failure) }))
        }
      }

      if (!open) {
        return h('div', { className: 'ocp-add' },
          h('button', {
            type: 'button', className: 'ocp-btn', ref: triggerRef,
            'aria-expanded': 'false', disabled: unavailable, onClick: openForm,
          }, t('addAccount')),
        )
      }

      return h('form', { className: 'ocp-add-form', noValidate: true, onSubmit: submit },
        h('h5', { className: 'ocp-subhead', style: { margin: 0 } }, t('addFormTitle')),
        h('div', { className: 'ocp-form-grid' },
          h('div', { className: 'ocp-field' },
            h('label', { htmlFor: idInput }, t('addIdLabel')),
            h('input', {
              id: idInput, type: 'text', className: 'ocp-input', value: id,
              placeholder: t('addIdPlaceholder'), autoComplete: 'off', disabled: busy || unavailable,
              autoFocus: true,
              'aria-describedby': error ? `${idHintId} ${errorId}` : idHintId,
              onChange: (event) => { setId(event.target.value); setError(null) },
            }),
            h('p', { className: 'ocp-hint', id: idHintId }, t('addIdHint')),
          ),
          h('div', { className: 'ocp-field' },
            h('label', { htmlFor: refInput }, t('addRefLabel')),
            h('input', {
              id: refInput, type: 'text', className: 'ocp-input', value: ref,
              placeholder: t('addRefPlaceholder'), autoComplete: 'off', autoCapitalize: 'characters', spellCheck: false,
              disabled: busy || unavailable,
              'aria-describedby': error ? `${refHintId} ${errorId}` : refHintId,
              onChange: (event) => { setRef(event.target.value); setError(null) },
            }),
            h('p', { className: 'ocp-hint', id: refHintId }, t('addRefHint')),
          ),
          h('div', { className: 'ocp-field' },
            h('label', { htmlFor: keyInput }, t('addKeyLabel')),
            h('input', {
              id: keyInput, type: 'password', className: 'ocp-input', value: keyValue,
              placeholder: canManageCredentials ? t('addKeyPlaceholder') : t('addKeyUnavailable'),
              autoComplete: 'off', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false,
              disabled: busy || unavailable || !canManageCredentials,
              'aria-describedby': canManageCredentials ? undefined : keyHintId,
              onChange: (event) => { setKeyValue(event.target.value); setError(null) },
            }),
            !canManageCredentials ? h('p', { className: 'ocp-hint', id: keyHintId }, t('addKeyUnavailable')) : null,
          ),
        ),
        error ? h('p', { className: 'ocp-error-text ocp-hint', id: errorId, role: 'alert' }, error) : null,
        h('div', { className: 'ocp-inline' },
          h('button', { type: 'submit', className: 'ocp-btn ocp-btn-primary', disabled: busy || unavailable },
            busy ? t('saving') : t('addSubmit')),
          h('button', { type: 'button', className: 'ocp-btn', disabled: busy || unavailable, onClick: closeForm }, t('cancel')),
        ),
      )
    }

    function toDraft(settings) {
      const probe = settings.usageProbe || {}
      const cooldowns = settings.cooldowns || {}
      return {
        poolEnabled: settings.poolEnabled === true,
        strategy: settings.strategy === 'fill-first' ? 'fill-first' : 'round-robin',
        stickySessions: settings.stickySessions !== false,
        probeEnabled: probe.enabled === true,
        probeThreshold: String(probe.thresholdPercent === undefined ? 95 : probe.thresholdPercent),
        probeIntervalSec: formatNumber((probe.intervalMs === undefined ? 60000 : probe.intervalMs) / 1000),
        probeTimeoutSec: formatNumber((probe.timeoutMs === undefined ? 5000 : probe.timeoutMs) / 1000),
        coolLimitMin: formatNumber((cooldowns.rateLimitCooldownMs === undefined ? 600000 : cooldowns.rateLimitCooldownMs) / 60000),
        coolQuotaMin: formatNumber((cooldowns.quotaCooldownMs === undefined ? 1800000 : cooldowns.quotaCooldownMs) / 60000),
        coolAuthHours: formatNumber((cooldowns.authCooldownMs === undefined ? 86400000 : cooldowns.authCooldownMs) / 3600000),
      }
    }

    function parseWhole(text, min, max) {
      const value = Number(text)
      return Number.isInteger(value) && value >= min && value <= max ? value : undefined
    }

    function validateDraft(t, draft) {
      const errors = {}
      const threshold = parseWhole(draft.probeThreshold, 1, 100)
      if (threshold === undefined) errors.probeThreshold = t('fieldRange', { min: 1, max: 100 })
      const intervalSec = parseWhole(draft.probeIntervalSec, 5, 86400)
      if (intervalSec === undefined) errors.probeIntervalSec = t('fieldRange', { min: 5, max: 86400 })
      const timeoutSec = parseWhole(draft.probeTimeoutSec, 1, 60)
      if (timeoutSec === undefined) errors.probeTimeoutSec = t('fieldRange', { min: 1, max: 60 })
      const limitMin = parseWhole(draft.coolLimitMin, 1, 1440)
      if (limitMin === undefined) errors.coolLimitMin = t('fieldRange', { min: 1, max: 1440 })
      const quotaMin = parseWhole(draft.coolQuotaMin, 1, 1440)
      if (quotaMin === undefined) errors.coolQuotaMin = t('fieldRange', { min: 1, max: 1440 })
      const authHours = parseWhole(draft.coolAuthHours, 1, 24)
      if (authHours === undefined) errors.coolAuthHours = t('fieldRange', { min: 1, max: 24 })
      if (Object.keys(errors).length > 0) return { payload: null, errors }
      return {
        errors,
        payload: {
          poolEnabled: draft.poolEnabled,
          strategy: draft.strategy,
          stickySessions: draft.stickySessions,
          usageProbe: {
            enabled: draft.probeEnabled,
            intervalMs: intervalSec * 1000,
            thresholdPercent: threshold,
            timeoutMs: timeoutSec * 1000,
          },
          cooldowns: {
            rateLimitCooldownMs: limitMin * 60000,
            quotaCooldownMs: quotaMin * 60000,
            authCooldownMs: authHours * 3600000,
          },
        },
      }
    }

    function settingsMatch(saved, payload) {
      if (!saved || !payload) return false
      return saved.poolEnabled === payload.poolEnabled
        && saved.strategy === payload.strategy
        && saved.stickySessions === payload.stickySessions
        && saved.usageProbe != null
        && saved.usageProbe.enabled === payload.usageProbe.enabled
        && saved.usageProbe.intervalMs === payload.usageProbe.intervalMs
        && saved.usageProbe.thresholdPercent === payload.usageProbe.thresholdPercent
        && saved.usageProbe.timeoutMs === payload.usageProbe.timeoutMs
        && saved.cooldowns != null
        && saved.cooldowns.rateLimitCooldownMs === payload.cooldowns.rateLimitCooldownMs
        && saved.cooldowns.quotaCooldownMs === payload.cooldowns.quotaCooldownMs
        && saved.cooldowns.authCooldownMs === payload.cooldowns.authCooldownMs
    }

    function SettingsForm(props) {
      const { t, settings, canEdit, onSave, blocked } = props
      const initial = useMemo(() => toDraft(settings), [settings])
      const [draft, setDraft] = useState(() => toDraft(settings))
      const [errors, setErrors] = useState({})
      const [formError, setFormError] = useState(null)
      const [saving, setSaving] = useState(false)
      const [saved, setSaved] = useState(false)
      const key = settingsKey(settings)
      const firstRender = useRef(true)
      useEffect(() => {
        if (firstRender.current) { firstRender.current = false; return }
        setDraft(toDraft(settings))
        setErrors({})
        setFormError(null)
        // Reset the draft only when the saved settings themselves change.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [key])
      const enabledId = useId()
      const strategyId = useId()
      const stickyId = useId()
      const probeId = useId()
      const thresholdId = useId()
      const intervalId = useId()
      const timeoutId = useId()
      const limitId = useId()
      const quotaId = useId()
      const authId = useId()
      const dirty = settingsKey(draft) !== settingsKey(initial)
      const disabled = saving || !canEdit || blocked === true
      const inputsDisabled = disabled

      function update(field, value) {
        setDraft((current) => ({ ...current, [field]: value }))
        if (errors[field]) setErrors((current) => ({ ...current, [field]: undefined }))
        setFormError(null)
        setSaved(false)
      }

      function reset() {
        setDraft(toDraft(settings))
        setErrors({})
        setFormError(null)
        setSaved(false)
      }

      async function submit(event) {
        event.preventDefault()
        if (saving || !canEdit) return
        const result = validateDraft(t, draft)
        setErrors(result.errors)
        if (result.payload === null) return
        setSaving(true)
        setFormError(null)
        setSaved(false)
        try {
          await onSave(result.payload)
          setSaved(true)
        } catch (failure) {
          setFormError(t('settingsSaveFailed', { message: errorMessage(t, failure) }))
        } finally {
          setSaving(false)
        }
      }

      return h('form', { className: 'ocp-settings', noValidate: true, onSubmit: submit },
        !canEdit ? h('p', { className: 'ocp-hint' }, t('configReadOnly')) : null,
        h('div', { className: 'ocp-toggle-group' },
          h(Toggle, {
            id: enabledId, label: t('settingEnabled'), checked: draft.poolEnabled,
            disabled: disabled, hint: t('settingEnabledHint'),
            onChange: (value) => update('poolEnabled', value),
          }),
          h(Toggle, {
            id: probeId, label: t('settingProbeEnabled'), checked: draft.probeEnabled,
            disabled: disabled, hint: t('settingProbeEnabledHint'),
            onChange: (value) => update('probeEnabled', value),
          }),
        ),
        h('hr', { className: 'ocp-divider' }),
        h('div', { className: 'ocp-form-grid' },
          h('div', { className: 'ocp-field' },
            h('label', { htmlFor: strategyId }, t('settingStrategy')),
            h('select', {
              id: strategyId, className: 'ocp-select', value: draft.strategy, disabled: inputsDisabled,
              onChange: (event) => update('strategy', event.target.value),
            },
            h('option', { value: 'round-robin' }, t('strategyRoundRobin')),
            h('option', { value: 'fill-first' }, t('strategyFillFirst')),
            ),
          ),
          h('div', { className: 'ocp-field', style: { gridColumn: '1 / -1' } },
            h(Toggle, {
              id: stickyId, label: t('settingSticky'), checked: draft.stickySessions,
              disabled: inputsDisabled, hint: t('settingStickyHint'),
              onChange: (value) => update('stickySessions', value),
            }),
          ),
        ),
        h('h5', { className: 'ocp-subhead' }, t('probeSection')),
        h('div', { className: 'ocp-form-grid' },
          h(NumberField, {
            id: thresholdId, label: t('settingProbeThreshold'), value: draft.probeThreshold,
            min: 1, max: 100, disabled: inputsDisabled, error: errors.probeThreshold,
            onChange: (value) => update('probeThreshold', value),
          }),
          h(NumberField, {
            id: intervalId, label: t('settingProbeInterval'), value: draft.probeIntervalSec,
            min: 5, max: 86400, disabled: inputsDisabled, error: errors.probeIntervalSec,
            onChange: (value) => update('probeIntervalSec', value),
          }),
          h(NumberField, {
            id: timeoutId, label: t('settingProbeTimeout'), value: draft.probeTimeoutSec,
            min: 1, max: 60, disabled: inputsDisabled, error: errors.probeTimeoutSec,
            onChange: (value) => update('probeTimeoutSec', value),
          }),
        ),
        h('h5', { className: 'ocp-subhead' }, t('cooldownSection')),
        h('div', { className: 'ocp-form-grid' },
          h(NumberField, {
            id: limitId, label: t('settingCooldownLimit'), value: draft.coolLimitMin,
            min: 1, max: 1440, disabled: inputsDisabled, error: errors.coolLimitMin,
            onChange: (value) => update('coolLimitMin', value),
          }),
          h(NumberField, {
            id: quotaId, label: t('settingCooldownQuota'), value: draft.coolQuotaMin,
            min: 1, max: 1440, disabled: inputsDisabled, error: errors.coolQuotaMin,
            onChange: (value) => update('coolQuotaMin', value),
          }),
          h(NumberField, {
            id: authId, label: t('settingCooldownAuth'), value: draft.coolAuthHours,
            min: 1, max: 24, disabled: inputsDisabled, error: errors.coolAuthHours,
            onChange: (value) => update('coolAuthHours', value),
          }),
        ),
        h('div', { className: 'ocp-settings-actions' },
          h('button', { type: 'submit', className: 'ocp-btn ocp-btn-primary', disabled: disabled || !dirty },
            saving ? t('saving') : t('saveSettings')),
          h('button', { type: 'button', className: 'ocp-btn', disabled: disabled || !dirty, onClick: reset }, t('resetSettings')),
          saved ? h('span', { className: 'ocp-settings-status ocp-tone-success', role: 'status' }, t('settingsSaved')) : null,
          !dirty && canEdit && !saving && !blocked && !saved
            ? h('span', { className: 'ocp-settings-status' }, t('settingsNoChanges'))
            : null,
        ),
        formError ? h('p', { className: 'ocp-error-text ocp-hint', role: 'alert' }, formError) : null,
      )
    }

    function PoolPanel({ t }) {
      const [data, setData] = useState(null)
      const [fetchedAt, setFetchedAt] = useState(0)
      const [loadError, setLoadError] = useState(null)
      const [busy, setBusy] = useState(null)
      const [notice, setNotice] = useState(null)
      const [keyEditor, setKeyEditor] = useState(null)
      const [keyDraft, setKeyDraft] = useState('')
      const [keyError, setKeyError] = useState(null)
      const [keySaving, setKeySaving] = useState(false)
      const [confirm, setConfirm] = useState(null)
      const mountedRef = useRef(true)
      const sequenceRef = useRef(0)

      const applyData = useCallback((payload) => {
        if (!mountedRef.current) return
        sequenceRef.current += 1
        setData(payload)
        setFetchedAt(Date.now())
        setLoadError(null)
      }, [])

      const load = useCallback(async (silent) => {
        const sequence = ++sequenceRef.current
        try {
          const payload = await api('/overview', { method: 'GET' })
          if (!mountedRef.current || sequence !== sequenceRef.current) return
          setData(payload)
          setFetchedAt(Date.now())
          setLoadError(null)
        } catch (failure) {
          if (!mountedRef.current || sequence !== sequenceRef.current) return
          if (!silent) setLoadError(failure)
        }
      }, [])

      useEffect(() => {
        mountedRef.current = true
        load(false)
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          load(true)
        }, 20000)
        const onVisibility = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') load(true)
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        return () => {
          mountedRef.current = false
          clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [load])

      const waitForReload = useCallback(async (predicate) => {
        const deadline = Date.now() + 15000
        await new Promise((resolve) => setTimeout(resolve, 250))
        let lastError
        while (Date.now() < deadline) {
          try {
            const payload = await api('/overview', { method: 'GET' })
            if (predicate(payload)) {
              applyData(payload)
              return payload
            }
          } catch (failure) {
            lastError = failure
          }
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
        const timeout = new Error('The plugin did not reload in time.')
        timeout.code = 'RELOAD_TIMEOUT'
        if (lastError) timeout.cause = lastError
        throw timeout
      }, [applyData])

      const mutateConfig = useCallback(async (body, predicate) => {
        let response
        let requestError
        try {
          response = await api('/config', { method: 'POST', body: JSON.stringify(body) })
        } catch (failure) {
          requestError = failure
          if (failure && failure.code) throw failure
        }
        try {
          await waitForReload(predicate)
          return { response }
        } catch (failure) {
          if (requestError) throw requestError
          throw failure
        }
      }, [waitForReload])

      async function refreshUsage() {
        if (busy) return
        setBusy('refresh')
        setNotice(null)
        try {
          const payload = await api('/refresh', { method: 'POST', body: '{}' })
          applyData(payload)
          if (mountedRef.current) setNotice({ kind: 'success', text: t('usageRefreshed') })
        } catch (failure) {
          if (mountedRef.current) setNotice({ kind: 'error', text: t('refreshFailed', { message: errorMessage(t, failure) }) })
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      function openKey(account) {
        setConfirm(null)
        setKeyError(null)
        setKeyDraft('')
        setKeyEditor(account.apiKeyEnv)
      }

      function cancelKey() {
        if (keySaving) return
        setKeyEditor(null)
        setKeyDraft('')
        setKeyError(null)
      }

      async function saveKey(account) {
        if (keySaving || busy !== null) return
        const value = keyDraft
        if (value.trim().length === 0) {
          setKeyError(t('keyEmptyError'))
          return
        }
        setKeySaving(true)
        setKeyError(null)
        try {
          const payload = await api('/credential', {
            method: 'POST',
            body: JSON.stringify({ action: 'set', apiKeyEnv: account.apiKeyEnv, value }),
          })
          applyData(payload)
          if (mountedRef.current) {
            setKeyEditor(null)
            setKeyDraft('')
            setNotice({ kind: 'success', text: t('keySaved') })
          }
        } catch (failure) {
          if (mountedRef.current) setKeyError(t('keySaveFailed', { message: errorMessage(t, failure) }))
        } finally {
          if (mountedRef.current) setKeySaving(false)
        }
      }

      async function clearKey(account) {
        if (busy) return
        setBusy(`clear:${account.apiKeyEnv}`)
        setNotice(null)
        try {
          const payload = await api('/credential', {
            method: 'POST',
            body: JSON.stringify({ action: 'unset', apiKeyEnv: account.apiKeyEnv }),
          })
          applyData(payload)
          if (mountedRef.current) {
            setConfirm(null)
            setKeyEditor(null)
            setNotice({ kind: 'success', text: t('keyCleared') })
          }
        } catch (failure) {
          if (mountedRef.current) {
            setConfirm(null)
            setNotice({ kind: 'error', text: t('clearFailed', { message: errorMessage(t, failure) }) })
          }
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      async function removeAccount(account) {
        if (busy) return
        const clearCredential = confirm && confirm.kind === 'remove' && confirm.id === account.id && confirm.clearCredential === true
        setBusy(`remove:${account.id}`)
        setNotice(null)
        try {
          const result = await mutateConfig(
            { action: 'remove-account', id: account.id, clearCredential },
            (payload) => Array.isArray(payload.accounts) && !payload.accounts.some((item) => item.id === account.id),
          )
          if (!mountedRef.current) return
          setConfirm(null)
          setKeyEditor(null)
          if (result.response && result.response.warning) {
            const warningMessage = result.response.warning.code === 'CREDENTIAL_STORE_BUSY'
              ? t('credentialStoreBusy')
              : result.response.warning.message
            setNotice({ kind: 'warn', text: t('removeWarning', { message: warningMessage }) })
          } else {
            setNotice({ kind: 'success', text: t('accountRemoved', { id: account.id }) })
          }
        } catch (failure) {
          if (mountedRef.current) {
            setConfirm(null)
            setNotice({ kind: 'error', text: t('removeFailed', { message: errorMessage(t, failure) }) })
          }
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      const saveSettings = useCallback(async (payload) => {
        await mutateConfig(
          { action: 'save-settings', settings: payload },
          (overview) => settingsMatch(overview.settings, payload),
        )
      }, [mutateConfig])

      if (data === null && loadError === null) {
        return h('section', { className: 'ocp-root', 'aria-busy': 'true' },
          h('style', null, CSS),
          h('div', { className: 'ocp-card' },
            h('p', { className: 'ocp-status-text', role: 'status' }, t('loading')),
          ),
        )
      }

      if (data === null) {
        return h('section', { className: 'ocp-root' },
          h('style', null, CSS),
          h('div', { className: 'ocp-card' },
            h('p', { className: 'ocp-error-text ocp-hint', role: 'alert' }, t('loadFailed', { message: errorMessage(t, loadError) })),
            h('div', null, h('button', { type: 'button', className: 'ocp-btn', onClick: () => { setLoadError(null); load(false) } }, t('retry'))),
          ),
        )
      }

      const accounts = Array.isArray(data.accounts) ? data.accounts : []
      const settings = data.settings || {}
      const probe = settings.usageProbe || {}
      const capabilities = data.capabilities || {}
      const poolActive = data.pool && data.pool.active === true
      const availableCount = accounts.filter((account) => account.configured && !account.cooling).length
      const coolingCount = accounts.filter((account) => account.configured && account.cooling).length
      const missingCount = accounts.filter((account) => !account.configured).length
      const totalRequests = accounts.reduce((sum, account) => sum + (Number.isFinite(account.attempts) ? account.attempts : 0), 0)
      const timeOffset = Number.isFinite(data.now) && fetchedAt > 0 ? data.now - fetchedAt : 0
      const now = Date.now() + timeOffset
      const poolBadge = !poolActive
        ? h(StatusBadge, { tone: 'idle' }, settings.poolEnabled ? t('poolNoAccountsBadge') : t('poolOffBadge'))
        : h(StatusBadge, { tone: 'success' }, t('poolActiveBadge'))
      const probeEnabled = probe.enabled === true
      const thresholdPercent = Number.isFinite(probe.thresholdPercent) ? probe.thresholdPercent : 95
      const stickyNotices = []
      if (loadError !== null) {
        stickyNotices.push(h(Notice, {
          key: 'stale',
          t, kind: 'warn', text: t('refreshStale', { message: errorMessage(t, loadError) }),
        }))
      }
      if (notice !== null) {
        stickyNotices.push(h(Notice, {
          key: 'notice',
          t, kind: notice.kind, text: notice.text, onDismiss: () => setNotice(null),
        }))
      }

      return h('section', { className: 'ocp-root' },
        h('style', null, CSS),
        stickyNotices.length > 0 ? h('div', { className: 'ocp-notices' }, stickyNotices) : null,
        h('div', { className: 'ocp-card' },
          h('div', { className: 'ocp-head' },
            h('div', { className: 'ocp-head-copy' },
              h('h3', { className: 'ocp-title' }, t('sectionTitle')),
              h('p', { className: 'ocp-subtitle' }, t('sectionSubtitle')),
            ),
            h('div', { className: 'ocp-head-actions' },
              poolBadge,
              h('button', {
                type: 'button', className: 'ocp-btn ocp-btn-primary',
                disabled: !poolActive || busy !== null,
                onClick: refreshUsage,
              }, busy === 'refresh' ? t('refreshing') : t('refreshUsage')),
            ),
          ),
          h('div', { className: 'ocp-meta' }, h('span', null, t('updatedAt', { time: formatClock(fetchedAt) }))),
          h('div', { className: 'ocp-summary' },
            h('div', { className: 'ocp-summary-item' },
              h('span', { className: 'ocp-summary-value ocp-tone-success' }, String(availableCount)),
              h('span', { className: 'ocp-summary-label' }, t('summaryAvailable')),
            ),
            h('div', { className: 'ocp-summary-item' },
              h('span', { className: coolingCount > 0 ? 'ocp-summary-value ocp-tone-warn' : 'ocp-summary-value' }, String(coolingCount)),
              h('span', { className: 'ocp-summary-label' }, t('summaryCooling')),
            ),
            h('div', { className: 'ocp-summary-item' },
              h('span', { className: missingCount > 0 ? 'ocp-summary-value ocp-tone-error' : 'ocp-summary-value' }, String(missingCount)),
              h('span', { className: 'ocp-summary-label' }, t('summaryMissing')),
            ),
            h('div', { className: 'ocp-summary-item' },
              h('span', { className: 'ocp-summary-value' }, String(totalRequests)),
              h('span', { className: 'ocp-summary-label' }, t('summaryRequests')),
            ),
          ),
        ),
        h('div', { className: 'ocp-card' },
          h('div', { className: 'ocp-section-head' },
            h('h4', { className: 'ocp-section-title' }, t('accountsHeading')),
            h('span', { className: 'ocp-section-count' }, t('accountCount', { count: accounts.length })),
          ),
          accounts.length === 0
            ? h('p', { className: 'ocp-empty' }, t('noAccounts'))
            : h('div', { className: 'ocp-accounts' }, accounts.map((account) => h(AccountCard, {
              key: account.id,
              t, account, poolActive, probeEnabled, thresholdPercent, now,
              timeOffset, capabilities, busy,
              keyOpen: keyEditor === account.apiKeyEnv,
              keyDraft: keyEditor === account.apiKeyEnv ? keyDraft : '',
              keyError: keyEditor === account.apiKeyEnv ? keyError : null,
              keySaving,
              confirm,
              onOpenKey: openKey,
              onCancelKey: cancelKey,
              onKeyDraft: (value) => { setKeyDraft(value); setKeyError(null) },
              onSaveKey: saveKey,
              onAskClear: (item) => { setKeyEditor(null); setKeyError(null); setNotice(null); setConfirm({ kind: 'clear', ref: item.apiKeyEnv }) },
              onAskRemove: (item) => {
                setKeyEditor(null)
                setKeyError(null)
                setNotice(null)
                setConfirm({ kind: 'remove', id: item.id, clearCredential: false })
              },
              onCancelConfirm: () => setConfirm(null),
              onToggleClearCredential: (value) => setConfirm((current) => current && current.kind === 'remove' ? { ...current, clearCredential: value } : current),
              onClearKey: clearKey,
              onRemoveAccount: removeAccount,
            }))),
          capabilities.canEditConfig === true
            ? h(AddAccountForm, {
              t, accounts, canManageCredentials: capabilities.canManageCredentials === true,
              mutateConfig, applyData, onNotice: setNotice, blocked: busy !== null,
            })
            : null,
          capabilities.canManageCredentials !== true ? h('p', { className: 'ocp-hint' }, t('credentialsNotWritable')) : null,
        ),
        h('div', { className: 'ocp-card' },
          h('div', { className: 'ocp-section-head' }, h('h4', { className: 'ocp-section-title' }, t('settingsHeading'))),
          h('p', { className: 'ocp-hint' }, t('settingsDesc')),
          h(SettingsForm, {
            t, settings: data.settings || {}, canEdit: capabilities.canEditConfig === true,
            onSave: saveSettings, blocked: busy !== null,
          }),
        ),
        h('p', { className: 'ocp-hint' }, t('statsNote')),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'opencode-pool: dictionaries')
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-opencode-session',
          locale: NS,
        }, PoolPanel))
      },
    }
  },
})
