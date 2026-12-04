'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')

const DARWIN_BROWSERS = [
  { name: 'Google Chrome', app: 'Google Chrome.app', process: 'Google Chrome' },
  { name: 'Chromium', app: 'Chromium.app', process: 'Chromium' },
  { name: 'Microsoft Edge', app: 'Microsoft Edge.app', process: 'Microsoft Edge' },
]

const WIN32_BROWSERS = [
  { name: 'Google Chrome', process: 'chrome.exe', relative: ['Google', 'Chrome', 'Application', 'chrome.exe'] },
  { name: 'Chromium', process: 'chrome.exe', relative: ['Chromium', 'Application', 'chrome.exe'] },
  { name: 'Microsoft Edge', process: 'msedge.exe', relative: ['Microsoft', 'Edge', 'Application', 'msedge.exe'] },
]

const LINUX_BROWSERS = [
  { name: 'Google Chrome', commands: ['google-chrome', 'google-chrome-stable'], processes: ['chrome', 'google-chrome'] },
  { name: 'Chromium', commands: ['chromium', 'chromium-browser'], processes: ['chromium', 'chromium-browser'] },
  { name: 'Microsoft Edge', commands: ['microsoft-edge', 'microsoft-edge-stable'], processes: ['msedge', 'microsoft-edge'] },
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

function resolveBrowserCommand(options = {}) {
  const platform = options.platform || process.platform
  const env = options.env || process.env
  const home = options.homedir || os.homedir()
  const exists = options.existsSync || fs.existsSync
  const runSync = options.spawnSync || spawnSync

  if (platform === 'darwin') {
    const roots = ['/Applications', path.join(home, 'Applications')]
    for (const browser of DARWIN_BROWSERS) {
      for (const root of roots) {
        const appPath = path.join(root, browser.app)
        if (exists(appPath)) return { name: browser.name, command: 'open', args: ['-g', '-a', appPath] }
      }
    }
    return null
  }

  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean)
    for (const browser of WIN32_BROWSERS) {
      for (const root of roots) {
        const exePath = path.join(root, ...browser.relative)
        if (exists(exePath)) return { name: browser.name, command: exePath, args: [] }
      }
    }
    return null
  }

  if (platform === 'linux') {
    for (const browser of LINUX_BROWSERS) {
      for (const cmd of browser.commands) {
        try {
          const result = runSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
          const resolved = result.status === 0 ? String(result.stdout || '').trim() : ''
          if (resolved) return { name: browser.name, command: resolved, args: [] }
        } catch (_) {}
      }
    }
    return null
  }

  return null
}

function launchBrowser(options = {}) {
  const env = options.env || process.env
  if (env.XINZHAO_DISABLE_AUTO_LAUNCH === '1') return { launched: false, reason: 'disabled' }
  const target = resolveBrowserCommand(options)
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
  if (env.XINZHAO_DISABLE_AUTO_LAUNCH === '1') return { launched: false, reason: 'disabled' }
  // On macOS, closing all Chrome windows leaves the process alive with 0 windows and a stopped
  // extension service worker. `open -g -a` is a no-op if a window is already open, and reopens a
  // window (waking the extension) if Chrome is either not running or running with 0 windows.
  if (platform !== 'darwin' && isBrowserRunning(options)) return { launched: false, reason: 'already_running' }
  return launchBrowser(options)
}

module.exports = { isBrowserRunning, launchBrowser, ensureBrowserRunning }
