import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourcingSession } from '../lib/lib/sourcing/session.js'
import { Store, hash } from '../lib/lib/store.js'
import { normalized } from '../lib/lib/page-actions.js'
import { PNG } from 'pngjs'
import { BossSourcingDriver } from '../lib/lib/platforms/boss/sourcing-driver.js'

const entry = 'https://www.zhipin.com/web/chat/recommend'
const frameEntry = 'https://www.zhipin.com/web/frame/recommend/?jobid=job123'
const props = { tabId: { type: 'integer' }, snapshotId: { type: 'string' }, ref: { type: 'string' } }
const info = (name, readOnly, properties, required = []) => ({ name,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint: readOnly }, _meta: { browserAgent: { available: true } } })
const observe = { type: 'object', properties: { wait: { enum: ['none', 'dom_quiet'] },
  returnSnapshot: { enum: ['none', 'viewport', 'full'] }, timeoutMs: { type: 'integer' }, requireChange: { type: 'boolean' } } }
const infos = [info('browser_list_tabs', true, {}),
  info('browser_list_frames', true, { tabId: props.tabId }, ['tabId']),
  info('browser_snapshot', true, { tabId: props.tabId, frameId: { type: 'integer' }, format: { enum: ['dom', 'semantic'] }, viewportOnly: { type: 'boolean' } }, ['tabId']),
  info('browser_navigate', false, { tabId: props.tabId, url: { type: 'string' } }, ['tabId', 'url']),
  info('browser_click', false, { ...props, observe }, ['tabId', 'snapshotId', 'ref']),
  info('browser_scroll', false, { ...props, deltaY: { type: 'number' } }, ['tabId']),
  info('browser_inspect_element', true, props, ['tabId', 'snapshotId', 'ref'])]

async function fixture(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'boss-fixed-route-'))
  const store = new Store(dir, 'test'); await store.init()
  let revision = 0, detail = false, returned = false, selected = options.selected !== false
  let stale = !!options.staleCanvas, canvasFailure = false
  const controller = new AbortController()
  let popup = !!options.recoverObstruction || !!options.blocked, reloads = 0
  let frameMode = false, frameNavigations = 0, startupLoads = 0
  let frameReads = 0, frameJobId = options.frameJobId ?? 'job123', positionMenu = !!options.menuInitiallyOpen
  let visualMode = false, canvasY = 0, transcriptions = 0, contactMade = false
  const images = new Map(), messages = []
  let navigationCalls = 0, assessments = 0, greetings = 0, snapshots = 0, scrolls = 0
  const inputs = [], routes = []
  const text = '12-20K 张先生 30岁 6年经验 本科 Java开发 期望 上海 Java工程师 优势 熟悉订单、支付和履约系统。 2018.07 2022.06 甲公司 Java开发 负责订单服务；2022.07 至今 乙公司 高级Java开发 负责支付系统与数据库优化。 2014 2018 某大学 计算机科学与技术 本科'
  const full = '张先生 Java开发 6年工作经验 工作经历：在甲公司负责Java订单服务的设计、开发和上线。项目经历：参与支付系统，负责数据库优化、服务接口实现、故障分析与持续交付，推动核心服务稳定运行并完成跨团队需求联调。'
  const shellItems = [
    { ref: 'shell-message', role: 'link', name: '消息', bounds: { x: 10, y: 80, width: 60, height: 30 } },
    { ref: 'shell-recommend', role: 'link', name: '推荐', bounds: { x: 10, y: 120, width: 60, height: 30 } },
    { ref: 'shell-jobs', role: 'button', name: '职位管理', bounds: { x: 10, y: 160, width: 80, height: 30 } },
  ]
  const documentTitle = options.titleName ?? 'Java工程师 _ 上海 13-20K'
  // 真实 BOSS 卡片：招呼按钮在卡片容器之外，按钮 context 含全卡原文；快照把长卡片根文本截断。
  const truncated = options.truncatedRoot
  const cardItems = [
    { ref: 'card', role: truncated ? 'div' : 'article', name: truncated ? text.slice(0, 24) : text, bounds: { x: 100, y: 150, width: 650, height: 200 } },
    ...(options.missingName ? [] : [{ ref: 'name', role: truncated ? 'div' : 'link', name: '张先生', parentRef: 'card',
      ...(truncated ? {} : { href: 'https://www.zhipin.com/web/geek/resume?geekId=observed123' }),
      ...(truncated ? {} : { context: { text } }), bounds: { x: 120, y: 170, width: 70, height: 30 } }]),
    { ref: 'greet', role: 'button', name: '立即沟通', ...(truncated ? {} : { parentRef: 'card' }),
      context: { text: truncated ? `${text} 立即沟通` : text }, bounds: { x: 500, y: 200, width: 100, height: 30 },
      ...(options.occludedScrollButton ? { states: ['enabled', 'occluded'] } : {}) },
  ]
  const listItems = () => !options.changingGreetingState ? cardItems : cardItems.map(item => item.ref === 'greet'
    ? { ...item, name: contactMade ? '继续沟通' : '打招呼', context: { text: `${text} ${contactMade ? '继续沟通' : '打招呼'}` } } : item)
  let feed = '推荐'
  function feedItems() {
    if (options.emptyFeed === feed) return []
    if (!options.distinctFeeds) return listItems()
    const id = { 推荐: '12345', 精选: '45678', 最新: '98765' }[feed]
    const language = { 推荐: 'Rust', 精选: 'Ruby', 最新: 'Java' }[feed]
    return listItems().map(item => ({ ...item, name: item.name.replaceAll('Java', language),
      ...(item.context ? { context: { text: item.context.text.replaceAll('Java', language) } } : {}),
      ...(item.href ? { href: item.href.replace('observed123', id) } : {}) }))
  }
  const documentItems = () => [
    ...(options.feeds ? ['推荐', '精选', '最新'].map(name => ({ ref: 'feed-' + name, role: 'tab',
      name: name === '精选' ? '精选 3' : name, states: name === feed ? ['selected'] : [] })) : []),
    { ref: 'job-title', role: 'div', name: documentTitle, bounds: { x: 900, y: 12, width: 280, height: 36 } },
    { ref: 'job-title-inner', role: 'div', name: documentTitle, parentRef: 'job-title', bounds: { x: 901, y: 13, width: 278, height: 34 } },
    ...feedItems(),
    ...(options.endAllFeeds || options.emptyFeed === feed ? [
      { ref: 'feed-end', role: 'div', name: options.endText ?? '没有更多' },
      ...(options.nestedEnd ? [{ ref: 'feed-end-text', parentRef: 'feed-end', role: 'span', name: options.endText ?? '没有更多' }] : []),
    ] : []),
  ]
  const page = () => {
    if ((stale || options.canvas && detail) && visualMode) return { tabId: 1, frameId: 2, frameInteraction: 'same-origin',
      snapshotId: `s${revision}`, documentId: stale ? 'old-resume-canvas' : 'boss-resume-canvas',
      url: options.outerUrl ? entry : 'https://www.zhipin.com/web/frame/c-resume/?source=recommend',
      ...(options.outerUrl ? { frameUrl: 'https://www.zhipin.com/web/frame/c-resume/?source=recommend' } : {}),
      format: 'dom', viewport: { width: 774, height: 1600 }, dialogs: [],
      items: [{ ref: 'canvas', role: 'canvas', tagName: 'canvas', name: '', bounds: { x: 0, y: canvasY, width: 774, height: 800 } }] }
    const shell = options.frame && !frameMode
    const document = options.document && frameMode
    return { tabId: 1, snapshotId: `s${revision}`, documentId: frameMode ? 'boss-frame-document' : 'boss-document', format: 'dom',
    url: frameMode && !options.outerUrl ? `https://www.zhipin.com/web/frame/recommend/?jobid=${frameJobId}` : entry,
    ...(frameMode && options.outerUrl ? { frameUrl: `https://www.zhipin.com/web/frame/recommend/?jobid=${frameJobId}` } : {}),
    frameId: frameMode ? 1 : 0, ...(frameMode ? { tabUrl: entry, frameInteraction: options.legacyFrame ? undefined : 'same-origin' } : {}),
    viewport: { width: 1440, height: 800, scrollY: 0 }, selectedTabs: shell || document ? [] : selected ? [{ name: 'Java工程师', elementId: options.dynamicId === undefined ? 'job-job123' : options.dynamicId }] : [],
    dialogs: !shell && detail && !options.canvas ? [{ ref: 'resume', text: full, closeRef: 'close' }] : popup ? [{ ref: 'obstruction', text: '提示', closeRef: 'popup-close' }] : !shell && options.unexpected ? [{ ref: 'unexpected', text: '新的业务提示，请理解后处理' }] : [],
    items: shell ? shellItems : detail && options.canvas ? [...listItems(), { ref: 'visual-close', role: 'div', tagName: 'div', name: '', bounds: { x: 1400, y: 6, width: 24, height: 24 } }]
      : detail ? [{ ref: 'resume', role: 'dialog', name: full, dialogRef: 'resume' },
      { ref: 'close', role: 'button', name: '关闭', dialogRef: 'resume' }]
      : document ? [...documentItems().map(item => {
        if (!['job-title', 'job-title-inner'].includes(item.ref)) return item
        const title = frameJobId !== 'job123' ? '产品经理 _ 上海 13-20K' : item.name
        return { ...item, name: options.realMenu && positionMenu && item.ref === 'job-title' ? `${title} ${title} Java工程师 _ 上海 13-20K 调整顺序` : title,
          ...(returned && options.returnedTitleState ? { states: [options.returnedTitleState] } : {}) }
      }), ...(positionMenu ? options.realMenu ? [
        { ref: 'job-list', role: 'ul', name: 'Java工程师 _ 上海 13-20K', parentRef: 'job-title', bounds: { x: 880, y: 80, width: 280, height: 88 } },
        { ref: 'position', role: 'li', name: `${options.missingTarget ? '其他职位' : 'Java工程师'} _ 上海 13-20K`, parentRef: 'job-list', bounds: { x: 880, y: 80, width: 280, height: 44 } },
        { ref: 'position-inner', role: 'span', name: 'Java工程师 _ 上海 13-20K', parentRef: 'position' },
      ] : [{ ref: 'position', role: 'option', name: 'Java工程师', elementId: 'job-job123' }] : []),
        ...(scrolls && options.exhaustAfterDiscard ? [{ ref: 'end', role: 'div', name: '没有更多', bounds: { x: 100, y: 600, width: 100, height: 30 } }] : [])]
      : [{ ref: 'position', role: 'tab', name: 'Java工程师', elementId: options.dynamicId === undefined ? 'job-job123' : options.dynamicId, states: selected ? ['selected'] : [] },
        ...(options.duplicatePosition ? [{ ref: 'position2', role: 'tab', name: 'Java工程师', elementId: 'job-other456', states: [] }] : []),
        ...listItems()],
    ...(stale && !shell ? { items: [...(document ? documentItems() : listItems()),
      { ref: 'stale-close', role: 'div', tagName: 'div', name: '', bounds: { x: 1400, y: 6, width: 24, height: 24 } }] } : {}),
    ...(popup ? { items: [{ ref: 'obstruction', role: 'dialog', name: '提示' },
      { ref: 'popup-close', role: 'div', tagName: 'div', name: '', dialogRef: 'obstruction', bounds: { x: 900, y: 120, width: 24, height: 24 } }] } : {}),
  } }
  const call = async (name, args) => {
    if (name === 'browser_network_requests') return { requests: options.networkDetail && detail
      ? [{ url: 'https://www.zhipin.com/wapi/zpjob/view/geek/info/v2', status: 200, mimeType: 'application/json', responseRef: 'net1' }] : [] }
    if (name === 'browser_network_response') return { data: { zpData: { geekId: 88776655, geekInfo: { geekBaseInfo: { name: '张先生', schoolName: '某大学', companyName: '甲公司' } } } } }
    if (name === 'browser_history') {
      assert.equal(args.action, 'reload')
      assert.equal(args.tabId, 1)
      assert.equal(args.policy.riskLevel, 'browser_mutation')
      if (!startupLoads++) return { tabId: 1, url: entry }
      reloads++
      frameMode = false; detail = false; visualMode = false; popup = !!options.stillBlocked
      return { tabId: 1, url: entry }
    }
    if (name === 'browser_list_tabs') return { tabs: [{ tabId: 1, url: options.leftTab && navigationCalls ? 'https://www.zhipin.com/web/chat/index' : entry }] }
    if (name === 'browser_list_frames') {
      if (stale) return { frames: [{ frameId: 0, documentId: `${entry}:111.222` },
        ...(options.frame ? [{ frameId: 1, documentId: `${frameEntry}:333.444` }] : []),
        { frameId: 2, documentId: 'https://www.zhipin.com/web/frame/c-resume/?source=recommend:old.1' }] }
      if (options.canvas && detail) return { frames: [{ frameId: 2, documentId: 'https://www.zhipin.com/web/frame/c-resume/?source=recommend:123.4' }] }
      if (options.frame && !frameMode) {
        const observed = options.frameJobId ? `https://www.zhipin.com/web/frame/recommend/?jobid=${options.frameJobId}` : frameEntry
        return { frames: [{ frameId: 0, documentId: `${entry}:111.222` }, { frameId: 1, documentId: `${observed}:333.444` }] }
      }
      return { frames: [{ frameId: 0, documentId: `${frameMode ? frameEntry : entry}:555.666` }] }
    }
    if (name === 'browser_navigate') {
      if (args.url === entry && !startupLoads++) return { tabId: 1, url: entry }
      frameNavigations++
      assert.fail(`BOSS must keep its recommendation document embedded, received navigation: ${args.url}`)
    }
    if (name === 'browser_snapshot') {
      if (options.blockAfterGreeting && contactMade && !reloads) popup = true
      snapshots++; revision++
      if (options.lateChallenge && navigationCalls) return { ...page(), title: '安全验证' }
      visualMode = args.frameId === 2
      if (visualMode) {
        if (options.recoverCanvas && !stale && !canvasFailure) { canvasFailure = true; throw Error('PAGE_CHANGED') }
        return page()
      }
      if (args.frameId === 1) { frameReads++; frameMode = true }
      else if (args.frameId === 0 && options.reload && navigationCalls) frameMode = false // verify the outer tab before reload
      else { assert.equal(frameMode, false, 'refresh must retain the selected iframe') }
      if (options.truncatedClose && detail && !args.viewportOnly) return { ...page(), items: listItems(), truncated: true,
        coverage: { totalItems: 1268, returnedItems: 850, omittedItems: 418, nextOffset: 850 } }
      return page()
    }
    if (name === 'browser_capture_content') {
      assert.equal(stale, false, 'a previous task resume must never enter OCR or assessment')
      const captureId = 'image-' + images.size, png = new PNG({ width: 2, height: 1 })
      png.data.set([0, 0, 0, 0, Math.floor(canvasY / 256), canvasY % 256, options.changedAfterAssessment && assessments >= 2 ? 11 : 10, 255])
      const data = PNG.sync.write(png)
      images.set(captureId, data)
      return { captureId, mimeType: 'image/png', size: data.length }
    }
    if (name === 'artifact_read') {
      const data = images.get(args.captureId)
      return { captureId: args.captureId, offset: 0, totalSize: data.length, size: data.length, base64: data.toString('base64'), mimeType: 'image/png', fileName: 'capture.png', eof: true }
    }
    assert.equal(args.snapshotId, page().snapshotId)
    if (name === 'browser_inspect_element') return { item: page().items.find(item => item.ref === args.ref),
      element: { ref: args.ref, visible: true, attributes: { class: args.ref === 'card' ? 'card-inner' : args.ref === 'popup-close' ? 'modal-close' : args.ref === 'visual-close' || args.ref === 'stale-close' && !options.unverifiedStaleClose ? 'close-btn' : '' } },
      ancestors: args.ref === 'name' ? [{ ref: 'card', tagName: 'div', attributes: { class: 'card-inner', id: returned && feed === '推荐' ? options.returnId : options.initialId } }]
        : args.ref === 'card' ? [{ tagName: 'div', attributes: { class: 'candidate-card-wrap' } }]
        : ['visual-close', 'stale-close'].includes(args.ref) ? [{ tagName: 'div', attributes: { class: 'lib-standard-resume' } }] : [] }
    inputs.push({ name, ref: args.ref })
    if (name === 'browser_scroll') {
      if (options.occludedScrollButton && args.ref === 'greet') throw new Error('ELEMENT_OCCLUDED')
      if (visualMode) canvasY = Math.max(0, Math.min(800, canvasY + args.deltaY))
      else scrolls++
      revision++; return { dispatched: true, snapshot: page() }
    }
    assert.equal(name, 'browser_click')
    if (args.ref?.startsWith('feed-')) {
      feed = args.ref.slice(5)
      if (feed === options.wrongFeedJob) frameJobId = 'other456'
    }
    if (args.ref === 'popup-close') {
      if (options.unknownPopupClose) throw Error('TOOL_CALL_OUTCOME_UNKNOWN')
      popup = false
    }
    if (args.ref === 'job-title' || args.ref === 'job-title-inner') positionMenu = !positionMenu
    if (args.ref === 'position' && !options.selectionNoChange) { selected = true; positionMenu = false; frameJobId = 'job123' }
    if (args.ref === 'card') {
      assert.equal(stale, false, 'close the old resume before opening a newly selected candidate')
      if (options.unknownOpen) throw Error('TOOL_CALL_OUTCOME_UNKNOWN')
      if (!options.noDetailOpen) detail = true
    }
    if (args.ref === 'stale-close') {
      if (options.unknownStaleClose) throw Error('TOOL_CALL_OUTCOME_UNKNOWN')
      if (!options.staleCloseNoChange) stale = false
    }
    if (args.ref === 'close' || args.ref === 'visual-close') {
      detail = false; returned = true
      if (options.changedCard) cardItems.find(item => item.ref === 'greet').context.text = text + ' 简历已查看 立即沟通'
    }
    if (args.ref === 'greet') {
      assert.equal(options.autoGreet, true)
      assert.equal(args.policy.riskLevel, 'business_write')
      if (options.unknownGreeting) throw Error('TOOL_CALL_OUTCOME_UNKNOWN')
      greetings++
      contactMade = true
    }
    revision++; return { output: { dispatched: true, changed: true }, snapshot: page() }
  }
  const job = { id: 'boss-fixed-route', kind: 'talent_sourcing', jobId: 'host-job', jobName: 'Java工程师', platform: 'boss', platforms: ['boss'],
    sourceMode: 'recommend', searchFilters: options.filterReject ? { experience: '1–3年' } : {}, minimumScore: 60, limit: options.limit ?? 1, limitScope: 'per_platform',
    supplement: '', autoGreet: !!options.autoGreet, position: { id: 'host-job', name: 'Java工程师', description: 'Java开发' },
    platformJobs: { boss: [{ id: 'job123', name: 'Java工程师' }] },
    requirements: { keyword: 'Java', listCriteria: [{ field: 'education', requirement: '本科', quote: '本科' }], criteria: [{ id: 'java', label: 'Java开发', quote: 'Java开发', must: true, weight: 100 }] },
    candidates: [], results: [], greetings: [], channels: [{ platform: 'boss', status: 'running', detail: '' }], events: [] }
  const agent = async opts => {
    if (opts.inputImages?.length && opts.tools[0]?.name === 'sourcing_submit_resume_text') {
      transcriptions++
      await opts.tools[0].execute({ candidateName: options.wrongImageName ? '其他人' : '张先生', text: full.replace('工作经历', '工作履历'), complete: !options.unreadableImages }, opts.signal)
      return { status: 'completed', message: 'transcribed', turns: 1, modelMs: 0, toolMs: 0 }
    }
    if (opts.tools[0]?.name !== 'sourcing_submit_assessments') {
      navigationCalls++; assert.equal(opts.maxTurnsWithoutProgress, 8); assert.ok(opts.maxTurns >= 8); assert.equal(typeof opts.progressKey, 'function')
      if (options.recoverObstruction) {
        assert.match(JSON.stringify(opts.initialToolResults), /obstruction.*先识别并处理遮挡/)
        const click = opts.tools.find(tool => tool.name === 'browser_click')
        const args = { tabId: 1, snapshotId: page().snapshotId, ref: 'popup-close', purpose: 'navigation' }
        await assert.rejects(click.execute(args, opts.signal), /SOURCING_NAVIGATION_UNVERIFIED/)
        await opts.tools.find(tool => tool.name === 'browser_inspect_element').execute({ tabId: 1, snapshotId: page().snapshotId, ref: 'popup-close' }, opts.signal)
        await click.execute(args, opts.signal)
        await opts.tools.find(tool => tool.name === 'browser_snapshot').execute({ tabId: 1, frameId: 0, format: 'dom' }, opts.signal)
        assert.equal(page().dialogs.length, 0)
        await opts.beforeTurn(opts.signal)
        return { status: opts.isComplete() ? 'completed' : 'stopped', message: 'obstruction recovered', turns: 2, modelMs: 0, toolMs: 0 }
      }
      if (options.recoverCanvas) {
        await opts.tools.find(tool => tool.name === 'browser_snapshot').execute({ tabId: 1, frameId: 2, format: 'dom', viewportOnly: false }, opts.signal)
        if (options.recoverySkip) await opts.tools.find(tool => tool.name === 'sourcing_skip_candidate').execute({ reason: '详情暂不可读，跳过本次人选' }, opts.signal)
        if (options.recoveryClose) {
          await opts.tools.find(tool => tool.name === 'browser_snapshot').execute({ tabId: 1, frameId: options.frame ? 1 : 0, format: 'dom', viewportOnly: true }, opts.signal)
          await opts.tools.find(tool => tool.name === 'browser_inspect_element').execute({ tabId: 1, snapshotId: page().snapshotId, ref: 'visual-close' }, opts.signal)
          await opts.tools.find(tool => tool.name === 'browser_click').execute({ tabId: 1, snapshotId: page().snapshotId, ref: 'visual-close', purpose: 'navigation' }, opts.signal)
        }
        await opts.beforeTurn(opts.signal)
        return { status: opts.isComplete() ? 'completed' : 'stopped', message: 'recovered Canvas', turns: 1, modelMs: 0, toolMs: 0 }
      }
      if (options.manualStop) controller.abort()
      if (options.explicitStop) {
        await opts.tools.find(t => t.name === 'sourcing_finish').execute({ status: 'stopped', reason: '推荐列表加载超时' }, opts.signal)
        return { status: 'completed', message: '目标已完成', turns: 1, modelMs: 0, toolMs: 0 }
      }
      return { status: 'stopped', message: options.stopMessage ?? 'unknown BOSS structure', turns: 1, modelMs: 0, toolMs: 0 }
    }
    assessments++
    assert.equal(opts.modelPurpose, 'assessment')
    assert.equal(opts.tools.length, 1)
    await opts.tools[0].execute({ candidates: opts.goal.candidates.map(source => ({ sourceId: source.sourceId,
      ...(opts.goal.mode === 'detail' ? { fields: [] } : {}),
        ...(opts.goal.mode === 'preview' ? { listAssessments: opts.goal.listCriteria.map(c => ({ field: c.field, state: 'match', evidenceId: 0, reason: '原文证据' })) } : {}),
      ...(opts.goal.mode === 'detail' ? { assessments: [{ criterionId: 'java', state: 'match', evidenceId: 0, reason: '原文明确Java职责' }],
        ...(options.filterReject ? { filterAssessments: [{ field: 'experience', state: 'mismatch', evidenceId: 0, reason: '6年经验超出1–3年范围' }] } : {}) } : {}) })) }, opts.signal)
    return { status: 'completed', message: 'assessed', turns: 1, modelMs: 0, toolMs: 0 }
  }
  try {
    const previous = new Set(options.legacyContactState ? [hash({ platform: 'boss', identity: normalized(`${text} ${options.legacyContactState}`) })] : [])
    const session = await createSourcingSession({ job, channel: job.channels[0], quota: job.limit, before: 0, previous, store,
      signal: controller.signal, agent, call, listTools: async () => options.reload ? [...infos,
        info('browser_history', false, { tabId: props.tabId, action: { enum: ['back', 'forward', 'reload'] } }, ['tabId', 'action'])] : infos, save: async () => {}, progress: async (_job, _phase, message) => {
        messages.push(message)
        if (options.externalCloseAfterDiscard && /未保存本次人选/.test(message)) { detail = false; returned = true }
      },
      logger: { write: (_level, event, fields) => { if (event.startsWith('sourcing.fast_')) routes.push({ event, ...fields }) } } })
    const result = await session.run().catch(error => {
      if (!options.allowFailure) throw error
      return { status: 'failed', message: error.message }
    })
    return { result, job, inputs, routes, navigationCalls, assessments, greetings, reloads, snapshots, scrolls, frameNavigations, frameMode, frameReads, transcriptions, messages }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

test('BOSS preflights the list, opens the real resume and saves only detail text as online evidence', async () => {
  const f = await fixture({ selected: false })
  assert.equal(f.result.status, 'completed', JSON.stringify({ message: f.result.message, routes: f.routes, inputs: f.inputs }))
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.job.candidates[0].listProfile.expectation, { city: '上海', role: 'Java工程师' })
  assert.deepEqual(f.job.candidates[0].listProfile.education, [{ organization: '某大学', description: '计算机科学与技术 本科', period: '2014 - 2018' }])
  assert.equal(f.assessments, 2)
  assert.deepEqual(f.inputs.map(input => input.ref), ['position', 'card'])
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.job.candidates[0].scope, 'online')
  assert.match(f.job.candidates[0].resumeText, /工作经历/)
  assert.equal(f.greetings, 0)
  assert.ok(f.messages.some(message => /列表初筛：候选人\[张先生\]/.test(message)))
  assert.ok(f.messages.some(message => /候选人\[张先生\]列表初筛通过/.test(message)))
  assert.ok(f.messages.some(message => /候选人\[张先生\]已读取简历详情.*正在分析匹配度/.test(message)))
  assert.ok(!f.messages.some(message => /已读取当前候选人/.test(message)))
  assert.equal(f.routes.find(route => route.event === 'sourcing.fast_execution_finished').navigationTurns, 0)
})

test('AI can inspect and close an unnamed blocking popup, verify dismissal, and resume BOSS sourcing', async () => {
  const f = await fixture({ recoverObstruction: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.navigationCalls, 1)
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.greetings, 0)
  assert.deepEqual(f.inputs.filter(input => input.ref === 'popup-close').map(input => input.name), ['browser_click'])
})

test('an unknown popup close result stops without replaying the close or processing another candidate', async () => {
  const f = await fixture({ recoverObstruction: true, unknownPopupClose: true, allowFailure: true })
  assert.match(f.result.message, /OUTCOME_UNKNOWN/)
  assert.equal(f.job.candidates.length, 0)
  assert.equal(f.inputs.filter(input => input.ref === 'popup-close').length, 1)
})

test('BOSS Canvas detail is read through the end, transcribed once, verified again and saved as visual online evidence before greeting', async () => {
  const f = await fixture({ canvas: true, autoGreet: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.transcriptions, 1)
  assert.equal(f.job.candidates[0].scope, 'online')
  assert.equal(f.job.candidates[0].resumeEvidence.kind, 'visual')
  assert.equal(f.job.candidates[0].resumeEvidence.pages, 3)
  assert.equal(f.job.candidates[0].resumeEvidence.imageHashes.length, 3)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card', 'visual-close', 'greet'])
  assert.ok(f.messages.some(message => /候选人\[张先生\]已读取简历详情.*图片识别/.test(message)))
  assert.ok(f.messages.some(message => /候选人\[张先生\]：正在识别简历图片/.test(message)))
})

test('BOSS greeting state changes do not reopen, rescore or count the same text-identity candidate twice', async () => {
  const f = await fixture({ frame: true, document: true, truncatedRoot: true, canvas: true, autoGreet: true,
    changingGreetingState: true, limit: 2, exhaustAfterDiscard: true })
  assert.equal(f.result.status, 'completed', JSON.stringify({ routes: f.routes, message: f.result.message }))
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.job.channels[0].candidateCount, 1)
  assert.equal(f.job.greetings.length, 1)
  assert.equal(f.greetings, 1)
  assert.equal(f.transcriptions, 1)
  assert.equal(f.assessments, 2)
  assert.equal(f.inputs.filter(input => input.name === 'browser_click' && input.ref === 'card').length, 1)
  assert.ok(f.scrolls > 0, 'continue looking for another person instead of fulfilling the quota with the same card')
})

test('BOSS Canvas snapshot with an outer recommendation URL uses its same-origin frame URL through capture and return', async () => {
  const f = await fixture({ frame: true, document: true, canvas: true, outerUrl: true, autoGreet: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.transcriptions, 1)
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.job.candidates[0].scope, 'online')
  assert.equal(f.job.candidates[0].resumeEvidence.kind, 'visual')
  assert.equal(f.job.candidates[0].resumeEvidence.pages, 3)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card', 'visual-close', 'greet'])
})

test('BOSS recognizes old saved full-card keys across contact labels before opening a resume', async () => {
  for (const legacyContactState of ['打招呼', '继续沟通']) {
    const f = await fixture({ frame: true, document: true, truncatedRoot: true, canvas: true, autoGreet: true,
      legacyContactState, exhaustAfterDiscard: true })
    assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
    assert.equal(f.navigationCalls, 0)
    assert.equal(f.job.candidates.length, 0)
    assert.equal(f.greetings, 0)
    assert.equal(f.transcriptions, 0)
    assert.ok(!f.inputs.some(input => input.ref === 'card'))
  }
})

test('BOSS locates the visible close control when a long list truncates it out of the full DOM snapshot', async () => {
  const f = await fixture({ frame: true, document: true, canvas: true, truncatedClose: true, autoGreet: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.job.candidates.length, 1)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card', 'visual-close', 'greet'])
})

test('a BOSS detail closed externally after a rejected candidate releases ownership without another close click', async () => {
  const f = await fixture({ frame: true, document: true, canvas: true, filterReject: true, externalCloseAfterDiscard: true, exhaustAfterDiscard: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.job.skippedByFilters, 1)
  assert.equal(f.job.candidates.length, 0)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card'])
})

test('BOSS rebinds the selected candidate through verified evidence after recovery closed its owned Canvas', async () => {
  const f = await fixture({ frame: true, document: true, canvas: true, recoverCanvas: true, recoveryClose: true, autoGreet: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.navigationCalls, 1)
  assert.equal(f.transcriptions, 1)
  assert.equal(f.job.scanned, 1, 'reopening a verified selection cannot preflight or count it again')
  assert.equal(f.job.candidates.length, 1)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card', 'visual-close', 'card', 'visual-close', 'greet'])
})

test('an explicit skip followed by external closing of the Canvas cannot leave stale modal ownership', async () => {
  const f = await fixture({ frame: true, document: true, canvas: true, recoverCanvas: true, recoverySkip: true, recoveryClose: true, exhaustAfterDiscard: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.navigationCalls, 1)
  assert.equal(f.transcriptions, 0)
  assert.equal(f.job.candidates.length, 0)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card', 'visual-close'])
})

test('a new BOSS run closes an inspected leftover Canvas modal before preflight and opens only the new candidate', async () => {
  const f = await fixture({ frame: true, document: true, canvas: true, staleCanvas: true, autoGreet: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.transcriptions, 1)
  assert.equal(f.job.candidates.length, 1)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['stale-close', 'card', 'visual-close', 'greet'])
})

test('an unverified leftover close control cannot be clicked or followed by candidate assessment', async () => {
  const f = await fixture({ frame: true, document: true, staleCanvas: true, unverifiedStaleClose: true })
  assert.equal(f.result.status, 'stopped')
  assert.equal(f.assessments, 0)
  assert.deepEqual(f.inputs, [])
})

test('an unknown leftover-close outcome stops after one click without selecting or greeting', async () => {
  const f = await fixture({ frame: true, document: true, staleCanvas: true, unknownStaleClose: true, allowFailure: true, autoGreet: true })
  assert.match(f.result.message, /OUTCOME_UNKNOWN/)
  assert.equal(f.assessments, 0)
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.inputs.map(input => input.ref), ['stale-close'])
})

test('a leftover modal that did not close is observed without replaying its close click', async () => {
  const f = await fixture({ frame: true, document: true, staleCanvas: true, staleCloseNoChange: true })
  assert.equal(f.result.status, 'stopped')
  assert.equal(f.assessments, 0)
  assert.deepEqual(f.inputs.map(input => input.ref), ['stale-close'])
})

test('BOSS resumes its owned Canvas frame after recovery without reselecting or reopening the candidate', async () => {
  const f = await fixture({ canvas: true, recoverCanvas: true, autoGreet: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.transcriptions, 1)
  assert.equal(f.navigationCalls, 1)
  assert.equal(f.job.candidates.length, 1)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card', 'visual-close', 'greet'])
})

test('an explicit skip during Canvas recovery closes the owned detail before continuing on the list', async () => {
  const f = await fixture({ frame: true, document: true, canvas: true, recoverCanvas: true, recoverySkip: true, exhaustAfterDiscard: true, autoGreet: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.transcriptions, 0)
  assert.equal(f.job.candidates.length, 0)
  assert.equal(f.greetings, 0)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card', 'visual-close'])
})

test('an incompletely transcribed owned resume is skipped and closed while sourcing continues to observed exhaustion', async () => {
  const f = await fixture({ frame: true, document: true, canvas: true, unreadableImages: true, exhaustAfterDiscard: true, autoGreet: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.job.skippedUnverified, 1)
  assert.equal(f.assessments, 1)
  assert.equal(f.job.candidates.length, 0)
  assert.equal(f.greetings, 0)
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card', 'visual-close'])
  assert.ok(f.messages.some(message => /图片未完整识别，已跳过/.test(message)))
})

test('a different name in Canvas detail cannot be saved or greeted', async () => {
  const f = await fixture({ canvas: true, wrongImageName: true, autoGreet: true, allowFailure: true })
  assert.equal(f.job.candidates.length, 0)
  assert.equal(f.greetings, 0)
  assert.equal(f.assessments, 1)
})

test('BOSS reads the embedded recommendation list without navigating its document to the top level', async () => {
  const f = await fixture({ selected: false, frame: true })
  assert.equal(f.result.status, 'completed', f.result.message)
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.frameMode, true)
  assert.equal(f.frameNavigations, 0)
  assert.ok(f.frameReads > 0)
  assert.equal(f.assessments, 2)
  assert.deepEqual(f.inputs.map(input => input.ref), ['position', 'card'])
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.job.candidates[0].sourceUrl, frameEntry)
})

test('BOSS recommendation document verifies the linked job by URL jobid and title without a selector', async () => {
  const f = await fixture({ frame: true, document: true })
  assert.equal(f.result.status, 'completed', f.result.message)
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.frameMode, true)
  assert.equal(f.frameNavigations, 0)
  assert.deepEqual(f.inputs.map(input => input.ref), ['card'])
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.job.candidates[0].sourceUrl, frameEntry)
})

test('BOSS associates an outside greeting button with a truncated card root', async () => {
  const f = await fixture({ frame: true, document: true, truncatedRoot: true })
  assert.equal(f.result.status, 'completed', f.result.message)
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.inputs.map(input => input.ref), ['card'])
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.job.candidates[0].name, '张先生')
})

test('BOSS switches a recommendation frame showing another job to the linked platform job', async () => {
  const f = await fixture({ frame: true, document: true, frameJobId: 'other999' })
  assert.equal(f.result.status, 'completed', f.result.message)
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.frameNavigations, 0)
  assert.deepEqual(f.inputs.map(input => input.ref), ['job-title', 'position', 'card'])
  assert.equal(f.job.candidates.length, 1)
})

test('real BOSS li dropdown with decorated names converges without toggling and verifies the frame URL', async () => {
  for (const menuInitiallyOpen of [false, true]) {
    const f = await fixture({ frame: true, document: true, realMenu: true, outerUrl: true, frameJobId: 'other999', menuInitiallyOpen })
    assert.equal(f.result.status, 'completed', f.result.message)
    assert.equal(f.navigationCalls, 0)
    assert.deepEqual(f.inputs.map(input => input.ref), [...(menuInitiallyOpen ? [] : ['job-title']), 'position', 'card'])
  }
})

test('missing or ineffective BOSS menu choices never toggle the header repeatedly', async () => {
  for (const extra of [{ missingTarget: true }, { selectionNoChange: true }]) {
    const f = await fixture({ frame: true, document: true, realMenu: true, frameJobId: 'other999', ...extra })
    assert.equal(f.result.status, 'stopped')
    assert.equal(f.inputs.filter(input => input.ref === 'job-title').length, 1)
    assert.ok(f.inputs.filter(input => input.ref === 'position').length <= 1)
    assert.equal(f.job.candidates.length, 0)
  }
})

test('BOSS document title alone cannot impersonate the linked job', async () => {
  const f = await fixture({ frame: true, document: true, titleName: 'Java工程师助理 _ 上海 13-20K' })
  assert.equal(f.result.status, 'stopped')
  assert.equal(f.navigationCalls, 1)
  assert.equal(f.greetings, 0)
  assert.equal(f.job.candidates.length, 0)
})

test('BOSS stops on an old extension without navigating or sending a greeting', async () => {
  const f = await fixture({ frame: true, document: true, legacyFrame: true, autoGreet: true, allowFailure: true })
  assert.match(f.result.message, /BOSS_FRAME_INTERACTION_UNSUPPORTED/)
  assert.equal(f.frameNavigations, 0)
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.greetings, 0)
  assert.equal(f.assessments, 0)
  assert.deepEqual(f.inputs, [])
})

test('BOSS authorized greeting accepts the recommendation document position proof', async () => {
  const f = await fixture({ frame: true, document: true, autoGreet: true })
  assert.equal(f.result.status, 'completed', f.result.message)
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.inputs.map(input => input.ref), ['card', 'close', 'greet'])
  assert.equal(f.greetings, 1)
  assert.equal(f.job.greetings[0].stage, 'succeeded')
})

test('BOSS retains readable position evidence after a rejected candidate and continues to observed exhaustion', async () => {
  const f = await fixture({ frame: true, document: true, filterReject: true, exhaustAfterDiscard: true, returnedTitleState: 'occluded' })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.job.candidates.length, 0)
  assert.equal(f.job.skippedByFilters, 1)
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.greetings, 0)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card', 'close'])
  assert.ok(f.messages.some(message => /工作经验不符合.*1–3年/.test(message)))
  assert.ok(!f.messages.some(message => /学历不符合|学历尚无法确认/.test(message)))
})

test('BOSS can read an occluded position title but still rejects hidden or background-dialog evidence', async () => {
  const readable = await fixture({ frame: true, document: true, autoGreet: true, returnedTitleState: 'occluded' })
  assert.equal(readable.result.status, 'completed', JSON.stringify(readable.routes))
  assert.equal(readable.greetings, 1)
  for (const state of ['hidden', 'invisible', 'blocked_by_dialog']) {
    const unreadable = await fixture({ frame: true, document: true, autoGreet: true, returnedTitleState: state })
    assert.equal(unreadable.greetings, 0)
    assert.equal(unreadable.result.status, 'stopped')
  }
})

test('BOSS greeting follows detail assessment, closes the resume and returns to the same list card', async () => {
  const f = await fixture({ autoGreet: true })
  assert.equal(f.result.status, 'completed', f.result.message)
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.inputs.map(input => input.ref), ['card', 'close', 'greet'])
  assert.equal(f.greetings, 1)
  assert.equal(f.job.greetings[0].stage, 'succeeded')
})

test('changed BOSS card structure or an unexpected dialog invokes generic recovery once', async () => {
  for (const options of [{ missingName: true }, { unexpected: true }]) {
    const f = await fixture(options)
    assert.equal(f.result.status, 'stopped')
    assert.equal(f.navigationCalls, 1)
    assert.equal(f.assessments, 0)
    assert.equal(f.inputs.length, 0)
    assert.equal(f.job.candidates.length, 0)
  }
})

test('a stalled BOSS list hands off after two scrolls and does not run 150 repeated snapshot cycles', async () => {
  const f = await fixture({ limit: 2 })
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.scrolls, 2)
  assert.equal(f.navigationCalls, 1)
  assert.equal(f.assessments, 2)
  assert.ok(f.snapshots < 15, `snapshots=${f.snapshots}`)
  assert.ok(f.routes.some(route => route.reason === 'boss_list_no_progress'))
})

test('BOSS continues after a discarded resume when greeting buttons are occluded but the card entry is visible', async () => {
  const f = await fixture({ frame: true, document: true, filterReject: true, exhaustAfterDiscard: true, occludedScrollButton: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.job.candidates.length, 0)
  assert.equal(f.greetings, 0)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_scroll').map(input => input.ref), ['name'])
})

test('BOSS scrolls from a fresh unoccluded middle card and hands off if every candidate anchor is blocked', async () => {
  const cards = [0, 1, 2].map(i => ({ sourceId: String(i), ref: `greet-${i}`, openRef: `name-${i}`, evidenceRefs: [`name-${i}`] }))
  const page = { url: entry, tabId: 1, snapshotId: 'fresh', viewport: { width: 1400, height: 800 },
    items: cards.flatMap((card, i) => [
      { ref: card.ref, states: ['occluded'], bounds: { x: 1100, y: i * 300, width: 90, height: 30 } },
      { ref: card.openRef, states: i === 0 ? ['occluded'] : [], bounds: { x: 300, y: i === 1 ? 390 : 740, width: 90, height: 24 } },
    ]) }
  const calls = []
  const broker = { currentPage: () => page, tools: [{ name: 'browser_scroll', execute: async args => { calls.push(args); return {} } }] }
  const driver = new BossSourcingDriver({ job: {}, broker, signal: new AbortController().signal })
  driver.cards = async () => cards
  await driver.advance()
  assert.equal(calls.length, 1);assert.equal(calls[0].ref, 'name-1');assert.equal(calls[0].snapshotId, 'fresh')
  page.items.forEach(item => { item.states = ['occluded'] })
  await assert.rejects(driver.advance(), /boss_scroll_anchor_missing/)
  assert.equal(calls.length, 1, 'no scroll or click is dispatched against a blocked target')
})

test('BOSS name-based fixed route survives missing or changed widget IDs with no navigation inference', async () => {
  for (const dynamicId of [null, 'changed-widget-456']) {
    const f = await fixture({ selected: false, dynamicId })
    assert.equal(f.result.status, 'completed', f.result.message)
    assert.equal(f.navigationCalls, 0)
    assert.deepEqual(f.inputs.map(input => input.ref), ['position', 'card'])
  }
})

test('an ambiguous resume-opening write stops without assessment, save or greeting', async () => {
  const f = await fixture({ unknownOpen: true, allowFailure: true, autoGreet: true })
  assert.match(f.result.message, /OUTCOME_UNKNOWN/)
  assert.equal(f.job.candidates.length, 0)
  assert.equal(f.greetings, 0)
  assert.equal(f.inputs.filter(input => input.ref === 'card').length, 1)
})

test('an unchanged list after opening cannot pass as resume detail', async () => {
  const f = await fixture({ noDetailOpen: true, autoGreet: true })
  assert.equal(f.result.status, 'stopped')
  assert.equal(f.job.candidates.length, 0)
  assert.equal(f.greetings, 0)
  assert.equal(f.assessments, 1, 'only the list preflight may run')
  assert.equal(f.inputs.filter(input => input.ref === 'card').length, 1)
})

test('BOSS never uses a DOM ID to guess between two same-name position tabs', async () => {
  const f = await fixture({ selected: false, duplicatePosition: true })
  assert.equal(f.navigationCalls, 1)
  assert.equal(f.assessments, 0)
  assert.deepEqual(f.inputs, [])
})

test('BOSS applies recommendation UI filters and skips redundant LLM screening for UI-enforced hard conditions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'boss-filter-ui-'))
  const store = new Store(dir, 'boss-filter-ui')
  const cardText = '12-20K 张先生 27岁 2年经验 本科 SaaS销售 期望 深圳 SaaS销售经理 优势 2年B2B软件客户开发与签约。 2024.01 至今 某科技 SaaS销售经理 负责B2B软件客户开发与签约。 2019 2023 某大学 市场营销 本科'
  const detailText = `${cardText} 工作经历：2024.01-至今 某科技 SaaS销售经理，负责B2B软件客户开发、需求调研、方案演示与商务谈判签约，连续多季度超额完成业绩目标。`
  let panelOpen = false, detail = false, snapSeq = 0
  const selectedOptions = new Set()
  const clicks = []
  const assessedModes = []
  const detailCandidateFilterKeys = []

  const page = () => {
    const filterItems = panelOpen ? [
      { ref: 'vip-opt', role: 'div', tagName: 'div', name: '1-3年', states: ['enabled', 'occluded'], bounds: { x: 742, y: 189, width: 56, height: 28 } },
      ...['不限', '初中及以下', '中专/中技', '高中', '大专', '本科', '硕士', '博士'].map((label, idx) => ({
        ref: `edu-${idx}`, role: 'div', tagName: 'div', name: label,
        states: ['enabled', ...(selectedOptions.has(`edu-${idx}`) || (label === '不限' && ![...selectedOptions].some(k => k.startsWith('edu-'))) ? ['selected'] : [])],
        bounds: { x: 742 + idx * 60, y: 423, width: 50, height: 28 },
      })),
      ...['不限', '在校/应届', '1年以内', '1-3年', '3-5年', '5-10年', '10年以上'].map((label, idx) => ({
        ref: `exp-${idx}`, role: 'div', tagName: 'div', name: label,
        states: ['enabled', ...(selectedOptions.has(`exp-${idx}`) || (label === '不限' && ![...selectedOptions].some(k => k.startsWith('exp-'))) ? ['selected'] : [])],
        bounds: { x: 742 + idx * 60, y: 470, width: 56, height: 28 },
      })),
      { ref: 'filter-clear', role: 'div', tagName: 'div', name: '清除', states: ['enabled'], bounds: { x: 1301, y: 615, width: 62, height: 30 } },
      { ref: 'filter-confirm', role: 'div', tagName: 'div', name: '确定', states: ['enabled'], bounds: { x: 1373, y: 615, width: 62, height: 30 } },
    ] : []
    const items = detail ? [
      { ref: 'detail-dialog', role: 'dialog', tagName: 'div', name: detailText, states: ['enabled'], bounds: { x: 200, y: 80, width: 800, height: 700 } },
      { ref: 'detail-name', role: 'heading', tagName: 'h3', name: '张先生', dialogRef: 'detail-dialog', parentRef: 'detail-dialog', states: ['enabled'], bounds: { x: 240, y: 100, width: 120, height: 28 } },
      { ref: 'detail-body', role: 'region', tagName: 'div', name: detailText, dialogRef: 'detail-dialog', parentRef: 'detail-dialog', states: ['enabled'], bounds: { x: 240, y: 150, width: 700, height: 500 } },
      { ref: 'detail-close', role: 'button', tagName: 'button', name: '关闭', dialogRef: 'detail-dialog', parentRef: 'detail-dialog', states: ['enabled'], bounds: { x: 950, y: 90, width: 32, height: 32 } },
    ] : [
      { ref: 'position', role: 'tab', tagName: 'div', name: 'saas销售经理', states: ['enabled', 'selected'], bounds: { x: 900, y: 13, width: 180, height: 34 } },
      { ref: 'header-city', role: 'div', tagName: 'div', name: '深圳', states: ['enabled'], bounds: { x: 1330, y: 13, width: 28, height: 34 } },
      { ref: 'filter-trigger', role: 'div', tagName: 'div', name: '筛选', states: ['enabled'], bounds: { x: 1396, y: 13, width: 46, height: 34 } },
      ...filterItems,
      { ref: 'card-root', role: 'article', tagName: 'div', name: cardText, states: ['enabled'], bounds: { x: 100, y: 140, width: 900, height: 140 } },
      { ref: 'card', role: 'link', tagName: 'a', name: '张先生', href: 'https://www.zhipin.com/web/geek/resume?geekId=boss123', parentRef: 'card-root', context: { text: cardText }, states: ['enabled'], bounds: { x: 120, y: 160, width: 80, height: 24 } },
      { ref: 'greet', role: 'button', tagName: 'button', name: '打招呼', parentRef: 'card-root', context: { text: cardText }, states: ['enabled'], bounds: { x: 880, y: 180, width: 80, height: 32 } },
    ]
    return {
      tabId: 1, snapshotId: `s-${++snapSeq}`, documentId: 'boss-doc', url: 'https://www.zhipin.com/web/chat/recommend',
      format: 'dom', viewport: { width: 1440, height: 900 },
      dialogs: detail ? [{ ref: 'detail-dialog', name: '简历详情', text: detailText }] : [],
      items, text: items.map(i => i.name).join('\n'),
    }
  }

  const call = async (name, args = {}) => {
    if (name === 'browser_list_tabs') return { tabs: [{ tabId: 1, url: 'https://www.zhipin.com/web/chat/recommend', active: true }] }
    if (name === 'browser_navigate') { assert.equal(args.url, entry); return { tabId: 1, url: entry } }
    if (name === 'browser_list_frames') return { frames: [] }
    if (name === 'browser_snapshot') return page()
    if (name === 'browser_inspect_element') return { element: { visible: true, css: { pointerEvents: 'auto' }, attributes: {} }, ancestors: [] }
    if (name === 'browser_click') {
      clicks.push(args.ref)
      if (args.ref === 'filter-trigger') panelOpen = true
      else if (args.ref.startsWith('edu-') || args.ref.startsWith('exp-')) {
        if (selectedOptions.has(args.ref)) selectedOptions.delete(args.ref)
        else selectedOptions.add(args.ref)
      } else if (args.ref === 'filter-confirm') panelOpen = false
      else if (args.ref === 'card') detail = true
      else if (args.ref === 'detail-close') detail = false
      return { dispatched: true, snapshot: page() }
    }
    throw new Error(`Unexpected call: ${name}`)
  }

  const job = {
    kind: 'talent_sourcing', id: 'boss-filter-ui', jobId: 'job-1', jobName: 'saas销售经理',
    platform: 'boss', platforms: ['boss'], supplement: '', sourceMode: 'recommend', limit: 1, limitScope: 'per_platform', minimumScore: 80, autoGreet: false,
    position: { id: 'job-1', name: 'saas销售经理', city: '广东省/深圳市', description: '负责SaaS软件销售，大专及以上，1-3年经验', platforms: ['boss'],
      searchFields: { city: '广东省/深圳市', education: '大专', experience: '1–3年' } },
    searchFilters: { city: '广东省/深圳市', education: '大专', experience: '1–3年' },
    requirements: {
      keyword: 'SaaS销售', rubricVersion: 2,
      basicFilters: { city: '广东省/深圳市', education: '大专', experience: '1–3年' },
      listCriteria: [
        { field: 'city', requirement: '广东省/深圳市', quote: '广东省/深圳市' },
        { field: 'education', requirement: '大专', quote: '大专' },
        { field: 'experience', requirement: '1–3年', quote: '1–3年' },
      ],
      criteria: [{ id: 'saas', label: 'SaaS销售经验', weight: 100, required: true, quote: '负责SaaS软件销售' }],
      supplementCoverage: [],
    },
    channels: [{ platform: 'boss', status: 'running', detail: '', candidateCount: 0, limit: 1 }],
    candidates: [], greetings: [], results: [], events: [], status: 'running', detail: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }

  const agent = async opts => {
    assessedModes.push(opts.goal.mode)
    if (opts.goal.mode === 'detail') {
      detailCandidateFilterKeys.push(Object.keys(opts.goal.candidateFilters ?? {}))
      await opts.tools[0].execute({
        candidates: opts.goal.candidates.map(c => ({
          sourceId: c.sourceId,
          assessments: [{ criterionId: 'saas', state: 'match', evidenceKind: 'direct', confidence: 'high', evidenceId: 0, reason: '具备SaaS销售经验' }],
          fields: [],
        })),
      }, opts.signal)
    }
    return { status: 'completed', message: 'assessed', turns: 1, modelMs: 0, toolMs: 0 }
  }

  try {
    const session = await createSourcingSession({
      job, channel: job.channels[0], quota: 1, before: 0, previous: new Set(), store,
      signal: new AbortController().signal, agent, call, listTools: async () => infos,
      save: async () => {}, progress: async () => {},
    })
    const result = await session.run()
    assert.equal(result.status, 'completed', result.message)
    assert.equal(job.candidates.length, 1, JSON.stringify({ clicks, selected: [...selectedOptions], assessedModes, events: job.events.map(e => e.message), result }))
    assert.ok(clicks.includes('filter-trigger'), 'should open BOSS filter panel')
    assert.ok(clicks.includes('filter-confirm'), 'should confirm BOSS filter panel')
    assert.ok(!clicks.includes('vip-opt'), 'must ignore occluded VIP options')
    assert.deepEqual([...selectedOptions].sort(), ['edu-4', 'edu-5', 'edu-6', 'edu-7', 'exp-3'], 'should select 大专/本科/硕士/博士 and 1-3年')
    assert.deepEqual(assessedModes, ['detail'], 'should skip LLM preview screening completely when all list criteria are enforced by UI filters')
    assert.deepEqual(detailCandidateFilterKeys, [[]], 'should not re-check UI-enforced hard filters during detail evaluation')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('BOSS candidate identity extracts geek IDs from card DOM, detail URL and network JSON with same-name disambiguation', async () => {
  const { bossCandidateIdentity, bossDetailCandidateIdentity, extractBossNetworkCandidates, matchBossNetworkIdentity } = await import('../lib/lib/platforms/boss/candidate-identity.js')
  const domPage = { url: 'https://www.zhipin.com/web/frame/recommend', frameUrl: 'https://www.zhipin.com/web/frame/recommend' }
  const broker = details => ({ getInspection: (_p, ref) => details[ref] })

  assert.deepEqual(
    bossCandidateIdentity(domPage, ['name'], broker({
      name: { element: { tagName: 'span', attributes: {} }, ancestors: [{ tagName: 'div', attributes: { class: 'candidate-card-wrap', 'data-geek-id': '55667788' } }] },
    })),
    { kind: 'geek', id: '55667788', source: 'card_attr' },
  )
  assert.deepEqual(
    bossCandidateIdentity(domPage, ['name'], broker({
      name: { element: { tagName: 'span', attributes: {} }, ancestors: [{ tagName: 'li', attributes: { class: 'card-item', id: '_88776655-0' } }] },
    })),
    { kind: 'geek', id: '88776655', source: 'card_attr' },
  )
  assert.throws(() => bossCandidateIdentity(domPage, ['a', 'b'], broker({
    a: { element: { tagName: 'div', attributes: { 'data-geek-id': '11112222' } } },
    b: { element: { tagName: 'div', attributes: { 'data-geek-id': '33334444' } } },
  })), /CANDIDATE_EVIDENCE_INVALID/)

  assert.deepEqual(
    bossDetailCandidateIdentity({ url: 'https://www.zhipin.com/web/chat/recommend', frameUrl: 'https://www.zhipin.com/web/frame/c-resume/?geekId=44556677&source=recommend' }),
    { kind: 'geek', id: '44556677', source: 'detail_url' },
  )

  assert.deepEqual(bossCandidateIdentity({ ...domPage, items: [
    { ref: 'name', href: '/web/geek/resume?geekId=88776655' },
  ] }, ['name'], broker({})), { kind: 'geek', id: '88776655', source: 'card_attr' })
  assert.deepEqual(extractBossNetworkCandidates({ geekId: 9007199254740992, geekName: '张先生' }), [])
  const candidates = extractBossNetworkCandidates({
    code: 0,
    zpData: {
      geekList: [
        { geekCard: { geekId: 12345678, encryptGeekId: 'enc_qiao', geekName: '乔昌禹', ageDesc: '29岁', geekDegree: '本科', expectPositionName: 'SaaS销售经理', geekWorks: [{ company: '甲公司', positionName: '大客户销售' }] } },
        { geekCard: { geekId: 23456789, encryptGeekId: 'enc_qiao2', geekName: '乔昌禹', ageDesc: '35岁', geekDegree: '大专', expectPositionName: '区域经理', geekWorks: [{ company: '乙公司', positionName: '销售总监' }] } },
      ],
    },
  })
  assert.equal(candidates.length, 2)
  assert.deepEqual(
    matchBossNetworkIdentity(candidates, '乔昌禹', '乔昌禹 29岁 本科 期望：SaaS销售经理 甲公司 大客户销售'),
    { kind: 'geek', id: '12345678', source: 'network' },
  )
  assert.equal(
    matchBossNetworkIdentity(candidates, '乔昌禹', '乔昌禹 仅姓名无特征'),
    undefined,
    'ambiguous same-name network candidates must not guess',
  )
})

test('BOSS changed Canvas at commit skips without saving or greeting and returns to the list', async () => {
  const f = await fixture({ frame: true, document: true, canvas: true, changedAfterAssessment: true, exhaustAfterDiscard: true, autoGreet: true })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.equal(f.job.skippedUnverified, 1)
  assert.equal(f.job.candidates.length, 0)
  assert.equal(f.greetings, 0)
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.inputs.filter(input => input.name === 'browser_click').map(input => input.ref), ['card', 'visual-close'])
  assert.ok(f.messages.some(message => /图片变化，复核未通过，已跳过/.test(message)))
})

test('BOSS stays on the current feed without pre-switching and records its feed', async () => {
  const f = await fixture({ frame: true, document: true, feeds: true })
  assert.equal(f.result.status, 'completed', JSON.stringify([f.result.message, f.inputs, f.routes]))
  const clicks = f.inputs.map(x => x.ref)
  assert.equal(clicks.includes('feed-精选'), false)
  assert.equal(clicks.includes('feed-最新'), false)
  assert.equal(f.job.candidates[0].sourceTab, '推荐')
  assert.equal(f.job.scanned, 1)
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.messages.some(m => m.includes('正在合并')), false)
})

test('BOSS repeated cards across feeds and one empty feed exhaust only after one assessment', async () => {
  const f = await fixture({ frame: true, document: true, feeds: true, limit: 2, emptyFeed: '最新', endAllFeeds: true, endText: '没有更多了', nestedEnd: true })
  assert.equal(f.result.status, 'completed', JSON.stringify([f.result.message, f.inputs, f.routes]))
  assert.deepEqual(f.inputs.map(x => x.ref).filter(ref => ref?.startsWith('feed-')), ['feed-精选', 'feed-最新'])
  assert.equal(f.job.scanned, 1)
  assert.equal(f.job.evaluatedCount, 1)
  assert.equal(f.inputs.filter(x => x.ref === 'card').length, 1)
  assert.equal(f.navigationCalls, 0)
})

test('BOSS feed job change cannot dispatch resume or greeting when switching after bottom', async () => {
  const f = await fixture({ frame: true, document: true, feeds: true, emptyFeed: '推荐', wrongFeedJob: '精选', allowFailure: true })
  assert.ok(f.inputs.some(x => x.ref === 'feed-精选'))
  assert.equal(f.inputs.some(x => x.ref === 'card'), false)
  assert.equal(f.greetings, 0)
})

test('BOSS prioritizes role-specific evidence over generic sales without eliminating sparse cards', async () => {
  const { feedPriority, feedControls } = await import('../lib/lib/platforms/boss/feeds.js')
  const req = { criteria: [{ label: 'to B企业软件（OA/ERP/CRM/EHR等）销售经验', weight: 25 },
    { label: '人事管理软件客户开发', weight: 20 }] }
  assert.ok(feedPriority('CRM 销售，人事管理软件', req) > feedPriority('贵金属销售', req))
  assert.equal(feedPriority('仅展示姓名', req), 0)
  assert.equal(feedPriority('photo 游戏运营 体育教育 行政专员', req), 0)
  assert.deepEqual([...feedControls({ items: [{ name: '精选 3', ref: 'a', role: 'tab' },
    { name: '最新', ref: 'b', states: ['disabled'] }, { name: '购买精选', ref: 'c' }] }).keys()], ['精选'])
})

test('BOSS ignores link tracking parameters and never identifies a cross-feed candidate by name alone', async () => {
  const { bossProfileId, matchBossNetworkIdentity } = await import('../lib/lib/platforms/boss/candidate-identity.js')
  for (const feed of ['new', 'featured', 'recommend']) {
    assert.equal(bossProfileId('https://www.zhipin.com/web/geek/resume?geekId=123456&source=' + feed), '123456')
  }
  assert.equal(matchBossNetworkIdentity([{ name: '同名', geekId: '123456', signals: [] }], '同名', '同名 销售'), undefined)
})

test('BOSS advances through feeds in order (推荐 -> 精选 -> 最新) when each reaches the bottom', async () => {
  const f = await fixture({ frame: true, document: true, feeds: true, distinctFeeds: true, endAllFeeds: true, endText: '暂无数据', limit: 5 })
  assert.equal(f.result.status, 'completed', JSON.stringify([f.result.message, f.inputs]))
  assert.deepEqual(f.inputs.map(x => x.ref).filter(ref => ref?.startsWith('feed-')), ['feed-精选', 'feed-最新'])
  assert.deepEqual(f.job.candidates.map(c => c.sourceTab), ['推荐', '精选', '最新'])
  assert.deepEqual(f.job.candidates.map(c => c.platformIdentity.id), ['12345', '45678', '98765'])
  assert.equal(f.job.scanned, 3)
  assert.ok(f.messages.some(m => m.includes('「推荐」已滑到底，正在切换至「精选」')))
  assert.ok(f.messages.some(m => m.includes('「精选」已滑到底，正在切换至「最新」')))
})

test('BOSS feedControls collapses nested div/span tab structures with badge counts', async () => {
  const { feedControls, selectedFeed } = await import('../lib/lib/platforms/boss/feeds.js')
  const page = {
    items: [
      { ref: 'tab-rec', role: 'div', name: '推荐', bounds: { x: 20, y: 20, width: 48, height: 36 }, states: [] },
      { ref: 'tab-rec-text', parentRef: 'tab-rec', role: 'span', name: '推荐', bounds: { x: 28, y: 28, width: 32, height: 20 }, states: ['selected'] },
      { ref: 'tab-feat', role: 'div', name: '精选 11', bounds: { x: 80, y: 20, width: 64, height: 36 }, states: [] },
      { ref: 'tab-feat-text', parentRef: 'tab-feat', role: 'span', name: '精选', bounds: { x: 88, y: 28, width: 32, height: 20 }, states: [] },
      { ref: 'tab-new', role: 'li', name: '最新', bounds: { x: 156, y: 20, width: 48, height: 36 }, states: [] },
      { ref: 'tab-new-text', role: 'span', name: '最新', bounds: { x: 164, y: 28, width: 32, height: 20 }, states: [] },
    ],
  }
  const controls = feedControls(page)
  assert.deepEqual([...controls.keys()], ['精选', '推荐', '最新'])
  assert.equal(controls.get('推荐').ref, 'tab-rec')
  assert.equal(controls.get('精选').ref, 'tab-feat')
  assert.equal(controls.get('最新').ref, 'tab-new')
  assert.equal(selectedFeed(page), '推荐')
})

test('BOSS feedControls recognizes real BOSS 精选牛人 / 新牛人 labels and tab-item curr active state', async () => {
  const { feedControls } = await import('../lib/lib/platforms/boss/feeds.js')
  const page = {
    items: [
      { ref: 'ref_5', role: 'li', tagName: 'li', name: '推荐', bounds: { x: 41, y: 12, width: 32, height: 36 }, states: ['enabled'] },
      { ref: 'ref_6', role: 'li', tagName: 'li', name: '精选牛人', bounds: { x: 101, y: 12, width: 32, height: 36 }, states: ['enabled'] },
      { ref: 'ref_7', role: 'div', tagName: 'div', name: '7', parentRef: 'ref_6', bounds: { x: 129, y: 8, width: 16, height: 16 }, states: ['enabled'] },
      { ref: 'ref_8', role: 'li', tagName: 'li', name: '新牛人', bounds: { x: 161, y: 12, width: 32, height: 36 }, states: ['enabled'] },
    ],
  }
  const controls = feedControls(page)
  assert.deepEqual([...controls.keys()], ['精选', '推荐', '最新'])
  assert.equal(controls.get('推荐').ref, 'ref_5')
  assert.equal(controls.get('精选').ref, 'ref_6')
  assert.equal(controls.get('最新').ref, 'ref_8')
})

test('BOSS greeting accepts detail-refined candidate name present in the opened card and rejects unrelated names', async () => {
  const page = { tabId: 1, snapshotId: 's1', url: entry, items: [] }
  const card = { sourceTab: '推荐', sourceId: 'card-1', name: '今日活跃', text: '张凌 今日活跃 28岁 5年经验 本科', ref: 'btn-1', openRef: 'name-1', evidenceRefs: ['name-1'] }
  const key = 'a'.repeat(64)
  const driver = new BossSourcingDriver({
    broker: { currentPage: () => page, tools: [], getInspection: () => undefined },
    job: { jobId: 'j1', jobName: '产品经理', platformJobs: {}, candidates: [{ key, name: '张凌' }] },
    signal: new AbortController().signal,
  })
  driver.opened = card
  driver.returnToList = async () => {}
  driver.cards = async () => [card]
  driver.proof = () => ({ ref: 'pos-1' })

  const payload = await driver.greeting('张凌', key)
  assert.equal(payload.ref, 'btn-1')
  assert.equal(payload.candidateKey, key)

  await assert.rejects(() => driver.greeting('李四', key), /boss_greeting_owner_missing/)
  await assert.rejects(() => driver.greeting('张凌', 'b'.repeat(64)), /boss_greeting_owner_missing/)
})

test('BOSS prepareSearch hands off to AI once when UI filters cannot be applied, then resumes cleanly', async () => {
  const page = {
    tabId: 1, snapshotId: 's1', frameId: 3, frameInteraction: 'same-origin',
    url: 'https://www.zhipin.com/web/chat/recommend',
    frameUrl: 'https://www.zhipin.com/web/frame/recommend/?jobid=job-bj',
    items: [
      { ref: 'title', role: 'div', name: '销售经理 _ 北京 11-16K', bounds: { x: 840, y: 12, width: 220, height: 32 } },
      { ref: 'filter-renamed', role: 'button', name: '更多筛选', bounds: { x: 700, y: 12, width: 80, height: 32 } },
      { ref: 'card-btn', role: 'button', name: '打招呼', context: { text: '张三 26岁 2年 本科 期望 北京 销售经理' } },
    ],
  }
  const driver = new BossSourcingDriver({
    broker: {
      currentPage: () => page,
      tools: [{ name: 'browser_list_frames', execute: async () => ({ frames: [] }) }],
      getInspection: () => undefined,
    },
    job: {
      jobId: 'j1', jobName: '销售经理',
      platformJobs: { boss: [{ id: 'job-bj', name: '销售经理' }] },
      searchFilters: { city: '北京市', experience: '1–3年', education: '本科' },
      candidates: [],
    },
    signal: new AbortController().signal,
  })

  await assert.rejects(() => driver.prepareSearch(), /boss_filters_not_applied/)
  const proof = await driver.prepareSearch()
  assert.equal(proof.mode, 'position')
  assert.equal(proof.ref, 'title')
})

test('BOSS rebinds changed list text using the saved detail ID and fresh DOM evidence', async () => {
  const f = await fixture({ frame: true, document: true, truncatedRoot: true, canvas: true, autoGreet: true,
    networkDetail: true, returnId: '_88776655-0', changedCard: true })
  assert.equal(f.job.candidates[0].platformIdentity?.id, '88776655')
  assert.equal(f.job.greetings[0].stage, 'succeeded', JSON.stringify(f.messages))
  assert.equal(f.greetings, 1)
  assert.equal(f.navigationCalls, 0)
})

test('BOSS skips only the unverified greeting and keeps scanning without navigation retries', async () => {
  for (const opts of [{ changedCard: true }, { initialId: '_88776655-0', returnId: '_88776656-0' }]) {
    const f = await fixture({ frame: true, document: true, truncatedRoot: true, canvas: true, autoGreet: true,
      limit: 2, exhaustAfterDiscard: true, ...opts })
    assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
    assert.equal(f.job.greetings[0].stage, 'skipped')
    assert.equal(f.job.greetings[0].attemptedAt, undefined)
    assert.equal(f.greetings, 0)
    assert.equal(f.navigationCalls, 0)
    assert.ok(f.scrolls > 0)
    assert.ok(f.messages.some(m => m.includes('未发送')))
  }
})

test('BOSS uncertain dispatch is never downgraded to an unsent skip', async () => {
  const f = await fixture({ canvas: true, autoGreet: true, unknownGreeting: true, allowFailure: true })
  assert.equal(f.job.greetings[0].stage, 'unknown')
  assert.equal(f.inputs.filter(i => i.ref === 'greet').length, 1)
})

test('BOSS skips a conflicted ID then sends only to the next verified candidate', async () => {
  const f = await fixture({ frame: true, document: true, feeds: true, distinctFeeds: true, endAllFeeds: true,
    autoGreet: true, returnId: '_999999-0', limit: 2 })
  assert.equal(f.result.status, 'completed', JSON.stringify(f.routes))
  assert.deepEqual(f.job.greetings.map(row => [row.platformIdentity.id, row.stage]), [['12345', 'skipped'], ['45678', 'succeeded']])
  assert.equal(f.greetings, 1)
  assert.equal(f.navigationCalls, 0)
})

test('BOSS reloads the same tab once and resumes after an explicit page stop', async () => {
  const f = await fixture({ reload: true, blocked: true, explicitStop: true })
  assert.equal(f.reloads, 1)
  assert.equal(f.result.status, 'completed')
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.job.scanned, 1)
  assert.ok(f.messages.some(m => m.includes('自动刷新')))
})

test('BOSS reload keeps the first greeting and remaining quota across feed revalidation', async () => {
  const f = await fixture({ frame: true, document: true, feeds: true, distinctFeeds: true, endAllFeeds: true,
    autoGreet: true, limit: 2, reload: true, blockAfterGreeting: true, stopMessage: 'BROWSER_AGENT_NO_PROGRESS_BUDGET' })
  assert.equal(f.reloads, 1, JSON.stringify(f.routes))
  assert.equal(f.result.status, 'completed')
  assert.equal(f.job.scanned, 2)
  assert.deepEqual(f.job.greetings.map(row => row.platformIdentity.id), ['12345', '45678'])
  assert.equal(f.greetings, 2)
})

test('BOSS stops with a readable explanation after one unsuccessful reload', async () => {
  const f = await fixture({ reload: true, blocked: true, stillBlocked: true, stopMessage: 'BROWSER_AGENT_REPEATED_FAILURE: browser_snapshot' })
  assert.equal(f.reloads, 1)
  assert.equal(f.navigationCalls, 2)
  assert.equal(f.job.channels[0].status, 'stopped')
  assert.match(f.job.channels[0].detail, /自动刷新并重试后仍无法继续/)
})

test('BOSS does not reload unrelated tabs, safety stops, uncertain writes or model errors', async () => {
  for (const opts of [{ leftTab: true, stopMessage: '列表卡住' }, { stopMessage: '页面需要登录' },
    { stopMessage: '页面触发风控' }, { stopMessage: '页面操作 OUTCOME_UNKNOWN' },
    { stopMessage: 'BROWSER_AGENT_MODEL_FAILED: 页面分析失败' }, { stopMessage: '列表滚动次数已满，为保护账号安全已自动暂停' }]) {
    const f = await fixture({ reload: true, blocked: true, allowFailure: true, ...opts })
    assert.equal(f.reloads, 0, opts.stopMessage)
    assert.equal(f.greetings, 0)
  }
})

test('BOSS checks fresh risk and cancellation state immediately before reloading', async () => {
  for (const opts of [{ lateChallenge: true }, { manualStop: true }]) {
    const f = await fixture({ reload: true, blocked: true, allowFailure: true, stopMessage: '列表未加载', ...opts })
    assert.equal(f.reloads, 0)
    assert.match(f.result.message, opts.manualStop ? /aborted/i : /风控/)
  }
})
