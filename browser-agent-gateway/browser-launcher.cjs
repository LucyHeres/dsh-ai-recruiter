'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')

const EXTENSION_ID = 'elbamdfkepfcainfggecfjhahpjjdmdg'

const DARWIN_BROWSERS = [
  { name: 'Google Chrome', app: 'Google Chrome.app', process: 'Google Chrome', dataDir: ['Library', 'Application Support', 'Google', 'Chrome'] },
  { name: 'Chromium', app: 'Chromium.app', process: 'Chromium', dataDir: ['Library', 'Application Support', 'Chromium'] },
  { name: 'Microsoft Edge', app: 'Microsoft Edge.app', process: 'Microsoft Edge', dataDir: ['Library', 'Application Support', 'Microsoft Edge'] },
]

const WIN32_BROWSERS = [
  { name: 'Google Chrome', process: 'chrome.exe', relative: ['Google', 'Chrome', 'Application', 'chrome.exe'], dataDir: ['Google', 'Chrome', 'User Data'] },
  { name: 'Chromium', process: 'chrome.exe', relative: ['Chromium', 'Application', 'chrome.exe'], dataDir: ['Chromium', 'User Data'] },
  { name: 'Microsoft Edge', process: 'msedge.exe', relative: ['Microsoft', 'Edge', 'Application', 'msedge.exe'], dataDir: ['Microsoft', 'Edge', 'User Data'] },
]

const LINUX_BROWSERS = [
  { name: 'Google Chrome', commands: ['google-chrome', 'google-chrome-stable'], processes: ['chrome', 'google-chrome'], dataDir: ['google-chrome'] },
  { name: 'Chromium', commands: ['chromium', 'chromium-browser'], processes: ['chromium', 'chromium-browser'], dataDir: ['chromium'] },
  { name: 'Microsoft Edge', commands: ['microsoft-edge', 'microsoft-edge-stable'], processes: ['msedge', 'microsoft-edge'], dataDir: ['microsoft-edge'] },
]

function isProcessRunning(name, platform, runSync) {
  try {
    if (platform === 'win32') {
      const result = runSync('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/NH'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      return result.status === 0 && typeof result.stdout === 'string' && result.stdout.toLowerCase().includes(name.toLowerCase())
    }
    const result = runSync('pgrep', ['-x', name], { stdio: 'ignore' })
    return result.status === 0
  } catch (_) {
    return false
  }
}

function isBrowserEntryRunning(entry, platform, runSync) {
  if (!entry) return false
  if (platform === 'linux') return entry.processes.some(name => isProcessRunning(name, platform, runSync))
  return isProcessRunning(entry.process, platform, runSync)
}

function isBrowserRunning(options = {}) {
  const platform = options.platform || process.platform
  const runSync = options.spawnSync || spawnSync
  if (platform === 'darwin') {
    return DARWIN_BROWSERS.some(entry => isProcessRunning(entry.process, platform, runSync))
  }
  if (platform === 'win32') {
    const names = [...new Set(WIN32_BROWSERS.map(entry => entry.process))]
    return names.some(name => isProcessRunning(name, platform, runSync))
  }
  if (platform === 'linux') {
    const names = [...new Set(LINUX_BROWSERS.flatMap(entry => entry.processes))]
    return names.some(name => isProcessRunning(name, platform, runSync))
  }
  return false
}

function readJsonSync(file, readFile) {
  try { return JSON.parse(readFile(file, 'utf8')) } catch (_) { return null }
}

function isDisabledExtension(entry) {
  if (entry.state === 0) return true
  const reasons = entry.disable_reasons
  if (Array.isArray(reasons)) return reasons.length > 0
  if (typeof reasons === 'number') return reasons !== 0
  return false
}

function userDataPath(browser, platform, home, env) {
  if (platform === 'darwin') return path.join(home, ...browser.dataDir)
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), ...browser.dataDir)
  if (platform === 'linux') return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), ...browser.dataDir)
  return null
}

/** Check whether a browser's profile has the Xinzhao extension installed and enabled. */
function hasEnabledExtension(browser, options = {}) {
  const platform = options.platform || process.platform
  const home = options.homedir || os.homedir()
  const env = options.env || process.env
  const readFile = options.readFileSync || fs.readFileSync
  const dir = userDataPath(browser, platform, home, env)
  if (!dir) return false
  const local = readJsonSync(path.join(dir, 'Local State'), readFile)
  const profiles = local?.profile
  const names = [...new Set([
    profiles?.last_used,
    ...(Array.isArray(profiles?.last_active_profiles) ? profiles.last_active_profiles : []),
    ...Object.keys(profiles?.info_cache || {}),
  ].filter(name => typeof name === 'string' && name.length > 0 && name.length <= 80 && !/[/\\:\0]/.test(name)))]
  if (!names.length) names.push('Default')
  for (const name of names.slice(0, 10)) {
    for (const file of ['Secure Preferences', 'Preferences']) {
      const data = readJsonSync(path.join(dir, name, file), readFile)
      const entry = data?.extensions?.settings?.[EXTENSION_ID]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Object.keys(entry).length) continue
      if (!isDisabledExtension(entry)) return true
    }
  }
  return false
}

function browserListFor(platform) {
  if (platform === 'darwin') return DARWIN_BROWSERS
  if (platform === 'win32') return WIN32_BROWSERS
  if (platform === 'linux') return LINUX_BROWSERS
  return []
}

function resolveCommandForEntry(browser, options = {}) {
  const platform = options.platform || process.platform
  const env = options.env || process.env
  const home = options.homedir || os.homedir()
  const exists = options.existsSync || fs.existsSync
  const runSync = options.spawnSync || spawnSync

  if (platform === 'darwin') {
    for (const root of ['/Applications', path.join(home, 'Applications')]) {
      const appPath = path.join(root, browser.app)
      if (exists(appPath)) return { name: browser.name, entry: browser, command: 'open', args: ['-g', '-a', appPath] }
    }
    return null
  }

  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean)
    for (const root of roots) {
      const exePath = path.join(root, ...browser.relative)
      if (exists(exePath)) return { name: browser.name, entry: browser, command: exePath, args: [] }
    }
    return null
  }

  if (platform === 'linux') {
    for (const cmd of browser.commands) {
      try {
        const result = runSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        const resolved = result.status === 0 ? String(result.stdout || '').trim() : ''
        if (resolved) return { name: browser.name, entry: browser, command: resolved, args: [] }
      } catch (_) {}
    }
    return null
  }

  return null
}

function resolveBrowserCommand(options = {}) {
  const platform = options.platform || process.platform
  const candidates = browserListFor(platform)
  // Prefer the browser where Xinzhao is actually installed and enabled (e.g. Edge when Chrome has no extension).
  for (const browser of candidates) {
    if (!hasEnabledExtension(browser, options)) continue
    const target = resolveCommandForEntry(browser, options)
    if (target) return target
  }
  for (const browser of candidates) {
    const target = resolveCommandForEntry(browser, options)
    if (target) return target
  }
  return null
}

function launchBrowser(options = {}) {
  const env = options.env || process.env
  if (env.XINZHAO_DISABLE_AUTO_LAUNCH === '1') return { launched: false, reason: 'disabled' }
  const target = options.target || resolveBrowserCommand(options)
  if (!target) return { launched: false, reason: 'not_found' }
  const spawnFn = options.spawn || spawn
  try {
    const child = spawnFn(target.command, target.args, { detached: true, stdio: 'ignore' })
    child?.on?.('error', () => {})
    child?.unref?.()
    return { launched: true, browser: target.name }
  } catch (error) {
    return { launched: false, reason: error?.message || 'spawn_failed' }
  }
}

function ensureBrowserRunning(options = {}) {
  const env = options.env || process.env
  const platform = options.platform || process.platform
  const runSync = options.spawnSync || spawnSync
  if (env.XINZHAO_DISABLE_AUTO_LAUNCH === '1') return { launched: false, reason: 'disabled' }
  const target = resolveBrowserCommand(options)
  if (!target) return { launched: false, reason: 'not_found' }
  // On macOS, closing all windows leaves the process alive with 0 windows and a stopped extension
  // service worker. `open -g -a` is a no-op if a window is open, and wakes the browser otherwise.
  if (platform !== 'darwin' && isBrowserEntryRunning(target.entry, platform, runSync)) {
    return { launched: false, reason: 'already_running' }
  }
  return launchBrowser({ ...options, target })
}

module.exports = { isBrowserRunning, launchBrowser, ensureBrowserRunning }
