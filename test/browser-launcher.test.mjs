import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { isBrowserRunning, ensureBrowserRunning } = require('../browser-agent-gateway/browser-launcher.cjs')

test('reopens Google Chrome in background on macOS even when a 0-window process is still alive', () => {
  const calls = []
  const result = ensureBrowserRunning({
    platform: 'darwin',
    env: {},
    spawnSync: (cmd, args) => ({ status: cmd === 'pgrep' && args[1] === 'Google Chrome' ? 0 : 1 }),
    existsSync: path => path === '/Applications/Google Chrome.app',
    spawn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {}, on() {} } },
  })
  assert.deepEqual(result, { launched: true, browser: 'Google Chrome' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, 'open')
  assert.deepEqual(calls[0].args, ['-g', '-a', '/Applications/Google Chrome.app'])
})

test('launches Google Chrome in background on macOS when no browser is running', () => {
  const calls = []
  let unrefCalled = false
  const result = ensureBrowserRunning({
    platform: 'darwin',
    homedir: '/Users/tester',
    env: {},
    spawnSync: () => ({ status: 1 }),
    existsSync: path => path === '/Applications/Google Chrome.app',
    spawn: (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return { unref() { unrefCalled = true }, on() {} }
    },
  })
  assert.deepEqual(result, { launched: true, browser: 'Google Chrome' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, 'open')
  assert.deepEqual(calls[0].args, ['-g', '-a', '/Applications/Google Chrome.app'])
  assert.equal(calls[0].opts.detached, true)
  assert.equal(unrefCalled, true)
})

test('detects and launches Chrome on Windows when not running', () => {
  const calls = []
  const winEnv = { PROGRAMFILES: 'C:\\Program Files' }
  assert.equal(isBrowserRunning({
    platform: 'win32',
    spawnSync: () => ({ status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.' }),
  }), false)
  assert.equal(isBrowserRunning({
    platform: 'win32',
    spawnSync: () => ({ status: 0, stdout: 'chrome.exe                   12345 Console                    1    100,000 K' }),
  }), true)

  const result = ensureBrowserRunning({
    platform: 'win32',
    env: winEnv,
    spawnSync: () => ({ status: 0, stdout: 'INFO: No tasks are running' }),
    existsSync: path => path.includes('Google') && path.endsWith('chrome.exe'),
    spawn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {}, on() {} } },
  })
  assert.deepEqual(result, { launched: true, browser: 'Google Chrome' })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].cmd.endsWith('chrome.exe'))
})

test('respects XINZHAO_DISABLE_AUTO_LAUNCH and missing browsers cleanly', () => {
  assert.deepEqual(ensureBrowserRunning({
    platform: 'darwin',
    env: { XINZHAO_DISABLE_AUTO_LAUNCH: '1' },
    spawnSync: () => { throw new Error('should not check process when disabled') },
  }), { launched: false, reason: 'disabled' })

  assert.deepEqual(ensureBrowserRunning({
    platform: 'darwin',
    env: {},
    spawnSync: () => ({ status: 1 }),
    existsSync: () => false,
  }), { launched: false, reason: 'not_found' })
})

test('prefers Edge over Chrome when Xinzhao is installed in Edge on Windows', () => {
  const calls = []
  const winEnv = { PROGRAMFILES: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }
  const readFileSync = file => {
    if (file.includes('Edge') && file.endsWith('Preferences')) {
      return JSON.stringify({ extensions: { settings: { elbamdfkepfcainfggecfjhahpjjdmdg: { state: 1 } } } })
    }
    throw new Error('ENOENT')
  }
  // Chrome is running (no extension), Edge is NOT running (has extension) -> should launch Edge.
  const result = ensureBrowserRunning({
    platform: 'win32',
    env: winEnv,
    readFileSync,
    spawnSync: (_cmd, args) => ({
      status: 0,
      stdout: args[1].includes('chrome.exe') ? 'chrome.exe 123 Console' : 'INFO: No tasks are running',
    }),
    existsSync: file => file.endsWith('chrome.exe') || file.endsWith('msedge.exe'),
    spawn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {}, on() {} } },
  })
  assert.deepEqual(result, { launched: true, browser: 'Microsoft Edge' })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].cmd.endsWith('msedge.exe'))

  // When Edge is already running, do not launch another window.
  const already = ensureBrowserRunning({
    platform: 'win32',
    env: winEnv,
    readFileSync,
    spawnSync: () => ({ status: 0, stdout: 'msedge.exe 456 Console' }),
    existsSync: file => file.endsWith('msedge.exe'),
    spawn: () => { throw new Error('should not spawn when Edge is running') },
  })
  assert.deepEqual(already, { launched: false, reason: 'already_running' })
})
