import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { BrowserClient, unwrapToolResult } from '../lib/lib/browser-client.js'

test('MCP and ensure start in Node mode even when the desktop host clears its environment flag', async t => {
  const root = await mkdtemp(join(tmpdir(), 'recruit-node-runtime-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const preload = join(root, 'desktop-host.cjs')
  await writeFile(preload, `
if (process.env.ELECTRON_RUN_AS_NODE !== '1') throw new Error('NODE_RUNTIME_MODE_REQUIRED')
if (process.env.XINZHAO_TEST_CUSTOM_ENV !== 'preserved') throw new Error('CUSTOM_ENV_LOST')
// Simulate the host's environment cleanup before the MCP spawns ensure.js.
delete process.env.ELECTRON_RUN_AS_NODE
// Isolate readiness reads; this test never connects to a real browser or gateway.
require(${JSON.stringify(resolve('browser-agent-gateway/gateway-process.cjs'))}).readStatus = async () => ({ ready: true })
`)
  const parentMode = process.env.ELECTRON_RUN_AS_NODE
  const browser = new BrowserClient({
    command: process.execPath,
    args: [resolve('browser-agent-gateway/mcp-server.js')],
    timeoutMs: 5000,
    env: {
      ELECTRON_RUN_AS_NODE: '0',
      NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
      XINZHAO_TEST_CUSTOM_ENV: 'preserved',
      XINZHAO_GATEWAY_CONFIG: join(root, 'absent.json'),
      BROWSER_AGENT_GATEWAY_PORT: '5030',
    },
  })
  t.after(() => browser.dispose())
  const initialized = await browser.initialize()
  assert.equal(initialized.serverInfo.name, 'xinzhao-browser-agent')
  const status = unwrapToolResult(await browser.call('browser_ensure', { timeoutSeconds: 1 }))
  assert.equal(status.ready, true)
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, parentMode, 'only child environments may change')
})
