import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store, hash } from '../lib/lib/store.js'
import { AgentBrowserTools } from '../lib/lib/agent-browser-tools.js'
import { verifySafeSyncDecision, assistSyncPageNavigation } from '../lib/lib/sync-page-assistant.js'
import { syncPlatformCommunication, assertCommunicationRead, extractNetworkCandidateObservations } from '../lib/lib/communication-sync.js'
import { syncLiepinResumes } from '../lib/lib/platforms/liepin/resume-sync.js'
import { liepinResumeResponses } from '../lib/lib/platforms/liepin/received-resumes.js'
import { candidateResumeReceipt, readCandidateContacts } from '../lib/lib/candidate-contact.js'

const signal = () => AbortSignal.timeout(15000)
const item = (ref, role, name, extra = {}) => ({ ref, role, name, states: [], ...extra })
const toolInfo = (name, readOnly, properties, required = []) => ({
  name, annotations: { readOnlyHint: readOnly }, _meta: { browserAgent: { available: true } },
  inputSchema: { type: 'object', properties: Object.fromEntries(properties.map(key => [key, { type: key === 'tabId' || key === 'deltaY' ? 'integer' : key === 'viewportOnly' ? 'boolean' : 'string' }])), required, additionalProperties: false },
})
const infos = [
  toolInfo('browser_list_tabs', true, []),
  toolInfo('browser_snapshot', true, ['tabId', 'format', 'viewportOnly'], ['tabId']),
  toolInfo('browser_inspect_element', true, ['tabId', 'snapshotId', 'ref']),
  toolInfo('browser_navigate', false, ['tabId', 'url'], ['tabId', 'url']),
  toolInfo('browser_click', false, ['tabId', 'snapshotId', 'ref']),
  toolInfo('browser_scroll', false, ['tabId', 'snapshotId', 'ref', 'deltaY']),
  toolInfo('browser_open_tab', false, ['url']),
  toolInfo('browser_close_tab', false, ['tabId']),
]

async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'sync-assist-'))
  try { const store = new Store(dir, 'company'); await store.init(); return await run(store) }
  finally { await rm(dir, { recursive: true, force: true }) }
}

test('verifySafeSyncDecision blocks purchase/message controls and permits safe dismiss/navigation controls', () => {
  const page = {
    dialogs: [{ ref: 'ad-modal', closeRef: 'ad-close', text: '升级AI-Pro会员 立即开通' }],
    items: [
      item('ad-close', 'button', '×', { dialogRef: 'ad-modal' }),
      item('ad-buy', 'button', '立即开通', { dialogRef: 'ad-modal' }),
      item('greet-btn', 'button', '立即打招呼'),
      item('filter-tab', 'div', '已收附件'),
      item('blocked-tab', 'div', '有简历', { states: ['blocked_by_dialog'] }),
    ],
  }
  assert.equal(verifySafeSyncDecision(page, { action: 'dismiss_popup', ref: 'ad-close', reason: '关闭广告', evidence: ['×'] }).ok, true)
  assert.equal(verifySafeSyncDecision(page, { action: 'dismiss_popup', ref: 'ad-buy', reason: '点广告', evidence: ['立即开通'] }).ok, false)
  assert.equal(verifySafeSyncDecision(page, { action: 'click_control', ref: 'greet-btn', reason: '打招呼', evidence: ['立即打招呼'] }).ok, false)
  assert.equal(verifySafeSyncDecision(page, { action: 'click_control', ref: 'blocked-tab', reason: '被挡住', evidence: ['有简历'] }).ok, false)
  assert.equal(verifySafeSyncDecision(page, { action: 'click_control', ref: 'filter-tab', reason: '切换筛选', evidence: ['已收附件'] }).ok, true)
})

test('assistSyncPageNavigation handles center ad modal dismissal and flexible renamed tab selection', async () => {
  let adOpen = true, activeTab = 'all'
  const clicked = []
  const snapshot = async () => ({
    snapshotId: randomUUID(),
    dialogs: adOpen ? [{ ref: 'promo', closeRef: 'promo-close', text: '限时特惠 升级权益' }] : [],
    items: [
      ...(adOpen ? [item('promo-close', 'button', '暂不需要', { dialogRef: 'promo' }), item('promo-buy', 'button', '立即购买', { dialogRef: 'promo' })] : []),
      item('tab-received', 'div', '已收附件', { states: adOpen ? ['blocked_by_dialog'] : activeTab === 'received' ? ['selected'] : [] }),
    ],
  })
  const assistant = async ({ page }) => {
    if (page.dialogs.length) return { action: 'dismiss_popup', ref: 'promo-close', reason: '关闭居中促销广告', evidence: ['暂不需要'] }
    if (activeTab !== 'received') return { action: 'click_control', ref: 'tab-received', reason: '点击改版后的已收附件标签', evidence: ['已收附件'] }
    return { action: 'ready', reason: '已进入已收简历视图', evidence: ['已收附件'] }
  }
  const result = await assistSyncPageNavigation({
    assistant, platformLabel: '前程无忧', goal: '进入已收简历视图', snapshot,
    click: async (_p, ref) => {
      clicked.push(ref)
      if (ref === 'promo-close') adOpen = false
      if (ref === 'tab-received') activeTab = 'received'
    },
    isReady: p => !p.dialogs.length && activeTab === 'received',
    signal: signal(),
  })
  assert.equal(result.status, 'ready')
  assert.deepEqual(clicked, ['promo-close', 'tab-received'])
})

test('communication sync uses AI assistant to close center ad modal and switch renamed filter on job51', async () => withStore(async store => {
  let path = '/Revision/talent/search-recommend', adOpen = true, deliveredSelected = false
  const clicks = []
  const tabs = [{ tabId: 11, url: 'https://ehire.51job.com/Revision/talent/search-recommend', active: true }]
  const snapshot = () => ({
    tabId: 11, snapshotId: randomUUID(), documentId: 'doc-51-ai', format: 'dom',
    url: `https://ehire.51job.com${path}`, title: '人才沟通', viewport: { height: 900 },
    dialogs: path === '/Revision/chat' && adOpen ? [{ ref: 'center-ad', closeRef: 'close-ad', text: '年中大促 立即充值' }] : [],
    items: [
      item('list', 'main', ''),
      ...(path === '/Revision/chat' && adOpen ? [item('close-ad', 'button', '×', { dialogRef: 'center-ad' }), item('buy-ad', 'button', '立即充值', { dialogRef: 'center-ad' })] : []),
      item('tab-all', 'div', '全部', { states: adOpen ? ['blocked_by_dialog'] : deliveredSelected ? [] : ['selected'] }),
      item('tab-new-delivered', 'div', '已收附件简历', { states: adOpen ? ['blocked_by_dialog'] : deliveredSelected ? ['selected'] : [] }),
      item('row-669471715', 'listitem', '辛女士 29岁', { parentRef: 'list', states: adOpen ? ['blocked_by_dialog'] : [] }),
      item('name-669471715', 'text', '辛女士', { parentRef: 'row-669471715', states: adOpen ? ['blocked_by_dialog'] : [] }),
    ],
    text: adOpen ? '年中大促 立即充值' : '全部 已收附件简历 辛女士 29岁',
  })
  const transport = async (name, args, toolSignal) => {
    toolSignal?.throwIfAborted()
    if (name === 'browser_list_tabs') return { tabs }
    if (name === 'browser_navigate') { path = new URL(args.url).pathname; return { tabId: 11, snapshot: snapshot() } }
    if (name === 'browser_snapshot') return snapshot()
    if (name === 'browser_inspect_element') {
      if (args.ref === 'row-669471715' || args.ref === 'name-669471715') {
        return { element: { tagName: 'li', attributes: { 'data-resume-id': '669471715' } } }
      }
      return { element: { tagName: 'div', attributes: { class: deliveredSelected ? 'active' : '' } } }
    }
    if (name === 'browser_click') {
      clicks.push(args.ref)
      if (args.ref === 'close-ad') adOpen = false
      if (args.ref === 'tab-new-delivered') deliveredSelected = true
      return { snapshot: snapshot() }
    }
    if (name === 'browser_scroll') return { snapshot: snapshot() }
    throw new Error(`Unexpected ${name}`)
  }
  const broker = new AgentBrowserTools(infos, transport, { origins: ['https://ehire.51job.com'], confirmationId: 'read-only', observationFormat: 'dom', signal: signal() })
  broker.setBeforeCall(async call => assertCommunicationRead(call, broker.currentPage()))
  const candidate = {
    key: hash(['job51', 'cand-ai']), platform: 'job51', name: '辛女士', profileUrl: '',
    sourceUrl: 'https://ehire.51job.com/Revision/talent/resume/detail?resumeId=669471715&fromModule=talentRecommend',
    collectedAt: '2026-12-10', scope: 'online', resumeText: '在线履历', fields: [], assessments: [], score: 90, coverage: 90,
  }
  const assist = async ({ page }) => {
    if (page.dialogs?.length) return { action: 'dismiss_popup', ref: 'close-ad', reason: '关闭居中充值广告', evidence: ['×'] }
    if (!deliveredSelected) return { action: 'click_control', ref: 'tab-new-delivered', reason: '平台改版，切换到「已收附件简历」', evidence: ['已收附件简历'] }
    return { action: 'ready', reason: '已切换到已收附件简历列表', evidence: ['已收附件简历'] }
  }
  const result = await syncPlatformCommunication(broker, 'job51', [candidate], store, signal(), assist)
  assert.equal(result.status, 'completed')
  assert.equal(result.matched, 1)
  assert.equal(result.updated, 1)
  assert.deepEqual(clicks, ['close-ad', 'tab-new-delivered'])
  assert.equal(candidateResumeReceipt(candidate, await readCandidateContacts(store)).resumeReceived, true)
}))

test('Liepin sync uses AI assistant to close center ad modal and switch renamed received-resume tab', async () => withStore(async store => {
  let current, guard, adOpen = true, tabSelected = false
  const clicks = [], bodies = new Map(), network = []
  const payload = JSON.stringify({ ext: { extType: 203, extBody: { bizType: '7', bizData: {
    onlineResume: { param: JSON.stringify({ encodeResId: 'resume_ai_1', userId: 'user_ai_1' }) },
  } } } })
  const contact = { oppositeUserId: 'user_ai_1', oppositeImId: 'chat_ai_1', imId: 'recruiter_1',
    oppositeImUserType: '0', name: '候选人AI', lastPayload: payload, latestMsgSendImId: 'chat_ai_1' }
  const observe = (ref, path, data) => {
    bodies.set(ref, data)
    network.push({ responseRef: ref, url: `https://api-lpt.liepin.com${path}`, method: 'POST', status: 200, finished: true, mimeType: 'application/json' })
  }
  const broker = {
    tools: [], currentPage: () => current, setBeforeCall: cb => { guard = cb }, inspectRefs: async () => {},
    getInspection: (_p, ref) => ref === 'person-0'
      ? { element: { attributes: { class: 'im-ui-contact-list-item' } } }
      : { element: { attributes: { class: tabSelected ? 'tab-active' : 'tab' } }, ancestors: [] },
  }
  const names = ['browser_list_tabs', 'browser_network_requests', 'browser_network_response', 'browser_navigate', 'browser_snapshot',
    'browser_inspect_element', 'browser_click', 'browser_scroll']
  broker.tools = names.map(name => ({ name, execute: async (args = {}) => {
    guard?.({ name, args, readOnly: ['browser_list_tabs', 'browser_network_requests', 'browser_network_response', 'browser_snapshot', 'browser_inspect_element'].includes(name) })
    if (name === 'browser_list_tabs') return { tabs: [{ tabId: 7, url: 'https://lpt.liepin.com/recommend', active: true }] }
    if (name === 'browser_navigate') return {}
    if (name === 'browser_scroll') return {}
    if (name === 'browser_network_requests') return { requests: network.filter(r => !args.urlPattern || r.url.includes(args.urlPattern)) }
    if (name === 'browser_network_response') return { data: bodies.get(args.responseRef) }
    if (name === 'browser_snapshot') {
      return current = {
        tabId: 7, url: 'https://lpt.liepin.com/chat/im', snapshotId: randomUUID(), viewport: { height: 700 },
        dialogs: adOpen ? [{ ref: 'ad', closeRef: 'ad-x', text: '升级猎聘AI会员 限时5折' }] : [],
        items: [
          ...(adOpen ? [item('ad-x', 'button', '×', { dialogRef: 'ad' })] : []),
          item('tab-renamed', 'div', '已收附件', { states: adOpen ? ['blocked_by_dialog'] : tabSelected ? ['selected'] : [] }),
          item('person-0', 'span', '候选人AI', { bounds: { x: 0, y: 50, width: 100, height: 20 }, states: adOpen ? ['blocked_by_dialog'] : [] }),
        ],
      }
    }
    if (name === 'browser_click') {
      clicks.push(args.ref)
      if (args.ref === 'ad-x') adOpen = false
      if (args.ref === 'tab-renamed') {
        tabSelected = true
        observe('contacts-ai', liepinResumeResponses.contacts, { flag: 1, data: { list: [contact], hasMore: false } })
      }
      if (args.ref === 'person-0') {
        observe('messages-ai', liepinResumeResponses.messages, { flag: 1, data: { list: [{ ...contact, msgSendImId: 'chat_ai_1', msgId: 'm1', payload, msgTime: 1792500000000, revokeFlag: false }], hasMore: false } })
      }
      return {}
    }
    throw new Error(`Unexpected ${name}`)
  } }))
  const person = {
    key: hash('resume_ai_1'), platform: 'liepin', name: '候选人AI',
    platformIdentity: { kind: 'resume', id: 'resume_ai_1', source: 'card_class' }, fields: [], score: 90,
  }
  const assist = async ({ page }) => {
    if (page.dialogs?.length) return { action: 'dismiss_popup', ref: 'ad-x', reason: '关闭居中会员广告弹窗', evidence: ['×'] }
    if (!tabSelected) return { action: 'click_control', ref: 'tab-renamed', reason: '点击改版后的「已收附件」视图', evidence: ['已收附件'] }
    return { action: 'ready', reason: '已进入已收简历列表', evidence: ['已收附件'] }
  }
  const result = await syncLiepinResumes(broker, [person], store, signal(), { assist })
  assert.equal(result.status, 'completed')
  assert.equal(result.matched, 1)
  assert.equal(result.updated, 1)
  assert.deepEqual(clicks, ['ad-x', 'tab-renamed', 'person-0'])
}))

test('extractNetworkCandidateObservations discovers candidate IDs from generic list JSON while ignoring top-level metadata', () => {
  const payload = {
    status: '1',
    userId: 'hr_999999',
    data: {
      hasMore: false,
      list: [
        { userid: '669471715', base_info: { resume_name: '辛女士', age: '29' }, deliverTime: '2026-12-10' },
        { resume_id: '778899001', candidateName: '王先生' },
      ],
    },
  }
  const { observations, hasMore } = extractNetworkCandidateObservations(payload, 'chat', 'resume_received')
  assert.equal(hasMore, false)
  assert.equal(observations.length, 2)
  assert.ok(observations.some(o => o.identityTokens.includes('resume:669471715') && o.resumeReceived))
  assert.ok(observations.some(o => o.identityTokens.includes('resume:778899001') && o.resumeReceived))
  assert.ok(!observations.some(o => o.identityTokens.includes('resume:hr_999999')))
})

test('job51 sync completes via generic network JSON discovery when DOM rows expose no data-resume-id', async () => withStore(async store => {
  let path = '/Revision/talent/search-recommend', expanded = false, selected = false
  const tabs = [{ tabId: 12, url: 'https://ehire.51job.com/Revision/talent/search-recommend', active: true }]
  const network = []
  const bodies = new Map()
  const netInfos = [
    ...infos,
    { name: 'browser_wait', annotations: { readOnlyHint: true }, _meta: { browserAgent: { available: true } },
      inputSchema: { type: 'object', properties: { tabId: { type: 'integer' }, condition: { type: 'object' }, timeoutMs: { type: 'integer' } }, required: ['tabId'], additionalProperties: false } },
    toolInfo('browser_network_requests', true, ['tabId', 'urlPattern'], ['tabId']),
    { name: 'browser_network_response', annotations: { readOnlyHint: true }, _meta: { browserAgent: { available: true } },
      inputSchema: { type: 'object', properties: { tabId: { type: 'integer' }, responseRef: { type: 'string' }, maxBytes: { type: 'integer' } }, required: ['tabId', 'responseRef'], additionalProperties: false } },
  ]
  const snapshot = () => ({
    tabId: 12, snapshotId: randomUUID(), documentId: 'doc-51-net', format: 'dom',
    url: `https://ehire.51job.com${path}`, title: '人才沟通', viewport: { height: 900 }, dialogs: [],
    items: [
      item('list', 'main', ''),
      item('filter-all', 'tab', '全部', { states: selected ? [] : ['selected'] }),
      item('filter-more', 'button', '更多', { states: [] }),
      ...(expanded ? [item('filter-delivered', 'button', '已投递', { states: selected ? ['selected'] : [] })] : []),
      item('row-1', 'listitem', '辛女士 29岁', { parentRef: 'list' }),
      item('row-2', 'listitem', '其他候选人 31岁', { parentRef: 'list' }),
    ],
    text: '全部 更多 辛女士 29岁 其他候选人 31岁',
  })
  const transport = async (name, args, toolSignal) => {
    toolSignal?.throwIfAborted()
    if (name === 'browser_list_tabs') return { tabs }
    if (name === 'browser_wait') return { conditionMet: true }
    if (name === 'browser_navigate') { path = new URL(args.url).pathname; return { tabId: 12, snapshot: snapshot() } }
    if (name === 'browser_snapshot') return snapshot()
    if (name === 'browser_inspect_element') {
      // Simulate 51job DOM: no data-resume-id on chat rows at all!
      if (args.ref === 'filter-delivered') return { element: { tagName: 'button', attributes: { class: selected ? 'active' : '' } } }
      return { element: { tagName: 'li', attributes: { class: 'chat-list-item' } } }
    }
    if (name === 'browser_click') {
      if (args.ref === 'filter-more') expanded = true
      if (args.ref === 'filter-delivered') {
        selected = true
        const ref = 'resp-delivered-1'
        network.push({ responseRef: ref, url: 'https://ehirej.51job.com/chat/v2/delivered_list', method: 'POST', status: 200, finished: true, mimeType: 'application/json' })
        bodies.set(ref, { data: { hasMore: false, list: [
          { userid: '669471715', name: '辛女士', delivered: true },
          { userid: '888777666', name: '其他候选人', delivered: true },
        ] } })
      }
      return { snapshot: snapshot() }
    }
    if (name === 'browser_network_requests') return { requests: network }
    if (name === 'browser_network_response') return { data: bodies.get(args.responseRef) }
    if (name === 'browser_scroll') return { snapshot: snapshot() }
    throw new Error(`Unexpected ${name}`)
  }
  const broker = new AgentBrowserTools(netInfos, transport, {
    origins: ['https://ehire.51job.com', 'https://ehirej.51job.com'],
    hostTools: ['browser_network_response'],
    confirmationId: 'read-only', observationFormat: 'dom', signal: signal(),
  })
  broker.setBeforeCall(async call => assertCommunicationRead(call, broker.currentPage()))
  const candidate = {
    key: hash(['job51', 'cand-net']), platform: 'job51', name: '辛女士', profileUrl: '',
    sourceUrl: 'https://ehire.51job.com/Revision/talent/resume/detail?resumeId=669471715&fromModule=talentRecommend',
    collectedAt: '2026-12-10', scope: 'online', resumeText: '在线履历', fields: [], assessments: [], score: 90, coverage: 90,
  }
  const result = await syncPlatformCommunication(broker, 'job51', [candidate], store, signal())
  assert.equal(result.status, 'completed')
  assert.equal(result.scanned, 2)
  assert.equal(result.matched, 1)
  assert.equal(result.updated, 1)
  assert.equal(candidateResumeReceipt(candidate, await readCandidateContacts(store)).resumeReceived, true)
}))

test('job51 sync completes via AI page-content matching when neither DOM nor HTTP JSON exposes resumeId', async () => withStore(async store => {
  let path = '/Revision/talent/search-recommend', expanded = false, selected = false
  const tabs = [{ tabId: 13, url: 'https://ehire.51job.com/Revision/talent/search-recommend', active: true }]
  const snapshot = () => ({
    tabId: 13, snapshotId: randomUUID(), documentId: 'doc-51-ws', format: 'dom',
    url: `https://ehire.51job.com${path}`, title: '人才沟通', viewport: { height: 900 }, dialogs: [],
    items: [
      item('list', 'main', ''),
      item('filter-all', 'tab', '全部', { states: selected ? [] : ['selected'] }),
      item('filter-more', 'button', '更多', { states: [] }),
      ...(expanded ? [item('filter-delivered', 'button', '已投递', { states: selected ? ['selected'] : [] })] : []),
      item('row-1', 'listitem', '辛女士 已投 SaaS实施顾问 29岁', { parentRef: 'list' }),
      item('row-2', 'listitem', '其他候选人 已投 Java开发 31岁', { parentRef: 'list' }),
    ],
    text: '全部 更多 辛女士 已投 SaaS实施顾问 29岁 其他候选人 已投 Java开发 31岁',
  })
  const transport = async (name, args, toolSignal) => {
    toolSignal?.throwIfAborted()
    if (name === 'browser_list_tabs') return { tabs }
    if (name === 'browser_navigate') { path = new URL(args.url).pathname; return { tabId: 13, snapshot: snapshot() } }
    if (name === 'browser_snapshot') return snapshot()
    if (name === 'browser_inspect_element') {
      if (args.ref === 'filter-delivered') return { element: { tagName: 'button', attributes: { class: selected ? 'active' : '' } } }
      return { element: { tagName: 'li', attributes: { class: 'chat-item' } } }
    }
    if (name === 'browser_click') {
      if (args.ref === 'filter-more') expanded = true
      if (args.ref === 'filter-delivered') selected = true
      return { snapshot: snapshot() }
    }
    if (name === 'browser_scroll') return { snapshot: snapshot() }
    throw new Error(`Unexpected ${name}`)
  }
  const broker = new AgentBrowserTools(infos, transport, { origins: ['https://ehire.51job.com'], confirmationId: 'read-only', observationFormat: 'dom', signal: signal() })
  broker.setBeforeCall(async call => assertCommunicationRead(call, broker.currentPage()))
  const candidate = {
    key: hash(['job51', 'cand-ws']), platform: 'job51', name: '辛女士', profileUrl: '',
    sourceUrl: 'https://ehire.51job.com/Revision/talent/resume/detail?resumeId=669471715&fromModule=talentRecommend',
    collectedAt: '2026-12-10', scope: 'online', resumeText: '在线履历', fields: [], assessments: [], score: 90, coverage: 90,
  }
  const assist = async () => ({ action: 'ready', reason: '已就绪', evidence: ['已投递'] })
  assist.matchCandidates = async ({ candidates }) => ({
    visibleCount: 2,
    matches: [{ candidateIndex: 0, evidence: '辛女士 已投 SaaS实施顾问 29岁', reason: `匹配 ${candidates[0].name}` }],
  })
  const result = await syncPlatformCommunication(broker, 'job51', [candidate], store, signal(), assist)
  assert.equal(result.status, 'completed')
  assert.equal(result.scanned, 2)
  assert.equal(result.matched, 1)
  assert.equal(result.updated, 1)
  assert.equal(candidateResumeReceipt(candidate, await readCandidateContacts(store)).resumeReceived, true)
}))

test('BOSS sync hands off to AI assistant when clicking 已获取简历 hits ELEMENT_OCCLUDED', async () => withStore(async store => {
  let path = '/web/chat/recommend', overlayOpen = true, receivedSelected = false
  const clicks = []
  const tabs = [{ tabId: 21, url: 'https://www.zhipin.com/web/chat/recommend', active: true }]
  const snapshot = () => ({
    tabId: 21, snapshotId: randomUUID(), documentId: 'doc-boss-occluded', format: 'dom',
    url: `https://www.zhipin.com${path}`, title: 'BOSS直聘-沟通', viewport: { height: 900 },
    dialogs: [],
    items: [
      item('list', 'main', ''),
      ...(path === '/web/chat/index' && overlayOpen ? [item('promo-close', 'button', '×')] : []),
      item('tab-all', 'div', '全部', { states: receivedSelected ? [] : ['selected'] }),
      item('tab-received', 'div', '已获取简历', { states: receivedSelected ? ['selected'] : [] }),
      item('row-88001', 'listitem', '王先生 15:20', { parentRef: 'list' }),
      item('ts-88001', 'span', '15:20', { parentRef: 'row-88001' }),
    ],
    text: '全部 已获取简历 王先生 15:20',
  })
  const transport = async (name, args, toolSignal) => {
    toolSignal?.throwIfAborted()
    if (name === 'browser_list_tabs') return { tabs }
    if (name === 'browser_navigate') { path = new URL(args.url).pathname; return { tabId: 21, snapshot: snapshot() } }
    if (name === 'browser_snapshot') return snapshot()
    if (name === 'browser_inspect_element') {
      if (args.ref === 'tab-received') return { element: { tagName: 'div', attributes: { class: receivedSelected ? 'active' : '' } } }
      return { element: { tagName: 'span', attributes: {} }, ancestors: [{ tagName: 'div', attributes: { class: 'geek-item', id: '_88001-0' } }] }
    }
    if (name === 'browser_click') {
      clicks.push(args.ref)
      if (args.ref === 'tab-received' && overlayOpen) throw new Error('ELEMENT_OCCLUDED')
      if (args.ref === 'promo-close') overlayOpen = false
      if (args.ref === 'tab-received') receivedSelected = true
      return { snapshot: snapshot() }
    }
    if (name === 'browser_scroll') return { snapshot: snapshot() }
    throw new Error(`Unexpected ${name}`)
  }
  const broker = new AgentBrowserTools(infos, transport, { origins: ['https://www.zhipin.com'], confirmationId: 'read-only', observationFormat: 'dom', signal: signal() })
  broker.setBeforeCall(async call => assertCommunicationRead(call, broker.currentPage()))
  const candidate = {
    key: hash(['boss', 'cand-occ']), platform: 'boss', name: '王先生', profileUrl: '',
    platformIdentity: { kind: 'geek', id: '88001' },
    collectedAt: '2026-12-19', scope: 'online', resumeText: '在线履历', fields: [], assessments: [], score: 90, coverage: 90,
  }
  const assist = async ({ page }) => {
    if (page.items.some(row => row.ref === 'promo-close')) {
      return { action: 'dismiss_popup', ref: 'promo-close', reason: '关闭遮挡浮窗', evidence: ['×'] }
    }
    if (!receivedSelected) {
      return { action: 'click_control', ref: 'tab-received', reason: '切换到已获取简历', evidence: ['已获取简历'] }
    }
    return { action: 'ready', reason: '已进入已获取简历视图', evidence: ['已获取简历'] }
  }
  const result = await syncPlatformCommunication(broker, 'boss', [candidate], store, signal(), assist)
  assert.equal(result.status, 'completed')
  assert.equal(result.matched, 1)
  assert.equal(result.updated, 1)
  assert.ok(clicks.includes('promo-close'))
  assert.equal(clicks.at(-1), 'tab-received')
  assert.equal(candidateResumeReceipt(candidate, await readCandidateContacts(store)).resumeReceived, true)
}))

test('assistSyncPageNavigation recovers when a click throws ELEMENT_OCCLUDED mid-navigation', async () => {
  let popupOpen = true, selected = false
  const histories = []
  const snapshot = async () => ({
    snapshotId: randomUUID(),
    dialogs: [],
    items: [
      ...(popupOpen ? [item('toast-close', 'button', '关闭')] : []),
      item('tab-received', 'div', '已获取简历', { states: selected ? ['selected'] : [] }),
    ],
  })
  const assistant = async ({ history }) => {
    histories.push([...(history ?? [])])
    if (history?.length === 0) return { action: 'click_control', ref: 'tab-received', reason: '尝试直接点筛选', evidence: ['已获取简历'] }
    if (popupOpen) return { action: 'dismiss_popup', ref: 'toast-close', reason: '检测到遮挡，先关闭浮窗', evidence: ['关闭'] }
    return { action: 'click_control', ref: 'tab-received', reason: '再次点击已获取简历', evidence: ['已获取简历'] }
  }
  const result = await assistSyncPageNavigation({
    assistant, platformLabel: 'BOSS 直聘', goal: '切换到已获取简历', snapshot,
    click: async (_p, ref) => {
      if (ref === 'tab-received' && popupOpen) throw new Error('ELEMENT_OCCLUDED')
      if (ref === 'toast-close') popupOpen = false
      if (ref === 'tab-received') selected = true
    },
    isReady: () => selected,
    signal: signal(),
  })
  assert.equal(result.status, 'ready')
  assert.equal(selected, true)
  assert.ok(histories[1]?.[0]?.includes('页面交互障碍'))
})
