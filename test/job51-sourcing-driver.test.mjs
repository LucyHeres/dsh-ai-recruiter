import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PLATFORMS } from '../lib/shared/workbench.js'
import { sourcingPlatformsForChannels } from '../lib/shared/published-channels.js'
import { platformDefinition } from '../lib/lib/platforms/catalog.js'
import { recruitmentPlatform } from '../lib/lib/platforms/registry.js'
import { job51CandidateTextIdentity, job51ResumeIdFromUrl } from '../lib/lib/platforms/job51/candidate-identity.js'
import { job51ListProfile } from '../lib/lib/platforms/job51/list-profile.js'
import { job51SearchControl } from '../lib/lib/platforms/job51/search-evidence.js'
import { extractJob51ListEntries, job51NameOf, matchJob51ResumeEntry, readJob51Resume, resolveJob51CityFilterPolicy } from '../lib/lib/platforms/job51/sourcing-driver.js'
import { evaluateSources, verifiedCandidateName } from '../lib/lib/sourcing/evaluator.js'

test('job51 已登记到 PLATFORMS 并支持主系统发布渠道映射', () => {
  assert.equal(PLATFORMS.job51.channelType, 3)
  assert.equal(PLATFORMS.job51.label, '前程无忧')
  assert.equal(PLATFORMS.job51.url, 'https://ehire.51job.com/Revision/talent/search-recommend')
  assert.equal(PLATFORMS.job51.searchUrl, 'https://ehire.51job.com/Revision/talent/search')
  assert.deepEqual(sourcingPlatformsForChannels([{ id: '3', name: '前程无忧' }]), ['job51'])

  const def = platformDefinition('job51')
  assert.equal(def.receivedEntry, 'https://ehire.51job.com/Revision/chat')
  assert.equal(def.receivedTab, '已投递')
  assert.deepEqual(def.communication.filters.resume_received, ['已投递'])
  assert.ok(def.greetingLabels.has('立即Hi聊'))
  assert.equal(def.communication.scope({ url: 'https://ehire.51job.com/Revision/chat?rt=1' }), 'chat')
  assert.equal(def.communication.scope({ url: 'https://ehire.51job.com/Revision/talent/management?rt=1' }), 'received_list')
  assert.equal(def.communication.scope({ url: 'https://ehire.51job.com/Revision/talent/search-recommend' }), undefined)

  const adapter = recruitmentPlatform('job51')
  assert.equal(typeof adapter.createSourcingDriver, 'function')
  assert.equal(typeof adapter.readResume, 'function')
})

test('job51 候选人姓名、URL resumeId、文本身份规范化与列表履历提取', () => {
  const cardText = '求职意向：北京 ERP实施顾问 1.5-2万/月 （距离:25.1公里） 辛女士 刚刚活跃 电话沟通 33岁 6年 本科 北京-大兴区 2022.03-2026.10 (4年7个月) 杭州惠雷信息科技 • ERP实施顾问 2016.09-2020.07 信阳农林学院 • 物流管理 • 本科 立即Hi聊'
  assert.equal(job51NameOf(cardText), '辛女士')
  const monthActiveCard = '求职意向：北京 erp实施工程师 徐先生 1个月内活跃 电话沟通 29岁 8年经验 本科 2020.11-至今 北京派尔启航科技 • 交付实施工程师 立即Hi聊'
  assert.equal(job51NameOf(monthActiveCard), '徐先生')
  assert.equal(job51NameOf('徐先生 半年内活跃 电话沟通 29岁 8年经验 本科'), '徐先生')
  assert.equal(job51NameOf('1个月内活跃 电话沟通 29岁 8年经验 本科'), undefined)

  const id1 = job51CandidateTextIdentity(cardText)
  const id2 = job51CandidateTextIdentity(cardText.replace('刚刚活跃', '24小时内活跃').replace('立即Hi聊', '回复'))
  assert.equal(id1.canonical, id2.canonical)

  assert.equal(
    job51ResumeIdFromUrl('https://ehire.51job.com/Revision/talent/resume/detail?resumeId=669471715&jobId=159966116'),
    '669471715',
  )
  assert.equal(job51ResumeIdFromUrl('https://lpt.liepin.com/resume/detail?resumeId=12345'), undefined)
  assert.deepEqual(
    recruitmentPlatform('job51').detailCandidateIdentity?.({ url: 'https://ehire.51job.com/Revision/talent/resume/detail?resumeId=669471715&jobId=159966116' }),
    { kind: 'resume', id: '669471715', source: 'detail_url' },
  )
  assert.equal(
    recruitmentPlatform('job51').detailCandidateIdentity?.({ url: 'https://ehire.51job.com/Revision/talent/search-recommend' }),
    undefined,
  )

  const profile = job51ListProfile('', cardText)
  assert.deepEqual(profile.expectation, { city: '北京', role: 'ERP实施顾问' })
  assert.equal(profile.work[0]?.organization, '杭州惠雷信息科技')
  assert.equal(profile.education[0]?.organization, '信阳农林学院')
})

test('job51 推荐页与搜索页控件识别', () => {
  const recTab = job51SearchControl(
    { ref: 'ref_1', role: 'div', name: 'SaaS实施顾问', states: ['enabled', 'selected'] },
    { element: { tagName: 'div', attributes: { class: 'menu-item is-active' } }, ancestors: [{ tagName: 'div', attributes: { class: 'eh-position clearfix' } }] },
    'recommend',
  )
  assert.equal(recTab?.kind, 'position')
  assert.equal(recTab?.selected, true)

  const searchTag = job51SearchControl(
    { ref: 'ref_2', role: 'span', name: 'SaaS实施顾问', states: ['enabled'] },
    { element: { tagName: 'span', attributes: { class: 'cur_selected_job_tag el-tag' } }, ancestors: [{ tagName: 'div', attributes: { class: 'talent_search_keywords' } }] },
    'search',
  )
  assert.equal(searchTag?.kind, 'position')
  assert.equal(searchTag?.selected, true)

  const searchBtn = job51SearchControl(
    { ref: 'ref_3', role: 'button', name: '搜索', states: ['enabled'] },
    { element: { tagName: 'button', attributes: { class: 'el-button' } }, ancestors: [] },
    'search',
  )
  assert.equal(searchBtn?.kind, 'search')
})

test('job51 独立详情页简历正文读取核验与同页稳定缓存', async () => {
  const page = {
    tabId: 101, snapshotId: 'first',
    url: 'https://ehire.51job.com/Revision/talent/resume/detail?resumeId=669471715&jobId=159966116',
    text: '通知\n3\n手机版\n帮助\n人才ID:669471715 辛女士 33岁 6年经验 本科\n工作经历\n2022.03-2026.10 杭州惠雷信息科技 ERP实施顾问，负责SAP与ERP全流程实施与交付。\n教育经历\n信阳农林学院 物流管理 本科\n举报\n水印公司 水印公司',
  }
  const broker = { currentPage: () => page, tools: [
    { name: 'browser_scroll', execute: async () => ({ atEnd: true, scrollY: 0 }) },
    { name: 'browser_snapshot', execute: async () => {} },
  ] }
  const first = await readJob51Resume({
    broker, page,
    candidate: { name: '辛女士', listText: '辛女士 33岁 6年 本科' },
    input: { identityRef: 'ref_1', resumeRefs: ['ref_1'] },
    signal: new AbortController().signal,
    readVisual: async () => { throw new Error('unused') },
  })
  assert.ok(first?.resumeText.startsWith('人才ID:669471715'))
  assert.ok(!first?.resumeText.includes('水印公司'))
  assert.ok(first?.resumeText.includes('杭州惠雷信息科技'))
  assert.equal(first?.truncated, false)

  // 同详情页异步组件新增噪声文本时，二次核验仍返回同一份稳定正文
  const second = await readJob51Resume({
    broker,
    page: {
      tabId: 101,
      url: 'https://ehire.51job.com/Revision/talent/resume/detail?resumeId=669471715&jobId=159966116',
      text: '通知\n4\n人才ID:669471715 辛女士 33岁 6年经验 本科\n人才罗盘异步加载了120字\n工作经历\n2022.03-2026.10 杭州惠雷信息科技 ERP实施顾问，负责SAP与ERP全流程实施与交付。',
    },
    candidate: { name: '辛女士', listText: '辛女士 33岁 6年 本科' },
    input: { identityRef: 'ref_2', resumeRefs: ['ref_2'] },
    signal: new AbortController().signal,
    readVisual: async () => { throw new Error('unused') },
  })
  assert.equal(second?.resumeText, first?.resumeText)
})

test('job51 列表接口 resumeId 提取与同名同龄候选人精准消歧', () => {
  const entries = extractJob51ListEntries({
    data: {
      requestid: 'req_123',
      list: [
        { userid: '677516728', base_info: { resume_name: '冯女士', age: '29', top_school_name: '辽宁大学' }, recent_work_info: { recent_company: '中信数字科技集团' } },
        { userid: '999888777', base_info: { resume_name: '冯女士', age: '29', top_school_name: '北京大学' }, recent_work_info: { recent_company: '其他科技公司' } },
      ],
    },
  })
  assert.equal(entries.length, 2)
  const matched = matchJob51ResumeEntry(
    { name: '冯女士', text: '冯女士 29岁 4年 本科 中信数字科技集团 • erp实施顾问 辽宁大学' },
    entries,
  )
  assert.equal(matched?.resumeId, '677516728')
  assert.equal(matched?.requestId, 'req_123')
})

test('job51 驱动统一允许将当前居住地视作期望城市', () => {
  const adapter = recruitmentPlatform('job51')
  const driver = adapter.createSourcingDriver({
    broker: { tools: [] },
    job: { jobId: '1', jobName: 'SaaS实施顾问', platformJobs: { job51: [{ id: '1', name: 'SaaS实施顾问' }] } },
    signal: new AbortController().signal,
  })
  assert.equal(driver.cityFilterPolicy?.(), 'fallback_current_city')
  assert.equal(recruitmentPlatform('boss').createSourcingDriver({
    broker: { tools: [] },
    job: { jobId: '1', jobName: 'SaaS实施顾问' },
    signal: new AbortController().signal,
  }).cityFilterPolicy, undefined)
})

test('AI 评估顺带提取候选人真实姓名，拒绝按钮词与原文未出现的幻觉姓名', async () => {
  const resumeText = '人才ID:685668987 活跃时间:2026.11.15\n扫码分享\n徐先生\n1个月内活跃\n29岁 8年经验 本科 现居·北京\n电话沟通\n工作经历\n2020.11-至今 北京派尔启航科技 交付实施工程师，负责ERP实施交付。'
  assert.equal(verifiedCandidateName('徐先生', resumeText), '徐先生')
  assert.equal(verifiedCandidateName('电话沟通', resumeText), undefined)
  assert.equal(verifiedCandidateName('张三', resumeText), undefined)

  const requirements = {
    keyword: 'ERP实施',
    criteria: [{ id: 'erp', label: 'ERP实施经验', quote: 'ERP实施', must: true, weight: 100 }],
    listCriteria: [{ field: 'experience', requirement: '3年以上', quote: '3年以上' }],
  }
  const mockAgent = async ({ tools, goal }) => {
    const submit = tools.find(t => t.name === 'sourcing_submit_assessments')
    const sourceId = goal.candidates[0].sourceId
    if (goal.mode === 'preview') {
      await submit.execute({
        candidates: [{
          sourceId,
          candidateName: '徐先生',
          listAssessments: [{ field: 'experience', state: 'match', evidenceId: 0, reason: '8年经验符合' }],
        }],
      })
    } else {
      await submit.execute({
        candidates: [{
          sourceId,
          candidateName: '徐先生',
          assessments: [{ criterionId: 'erp', state: 'match', evidenceId: 0, reason: '有ERP实施交付经验' }],
          fields: [],
        }],
      })
    }
    return { status: 'completed' }
  }
  const [preview] = await evaluateSources(mockAgent, requirements, [{ sourceId: 's1', name: '电话沟通', text: resumeText }], new AbortController().signal, undefined, 'preview')
  assert.equal(preview.candidateName, '徐先生')
  const [detail] = await evaluateSources(mockAgent, requirements, [{ sourceId: 's2', name: '电话沟通', text: resumeText }], new AbortController().signal, undefined, 'detail')
  assert.equal(detail.candidateName, '徐先生')
})

test('job51 异步加载后固定评分正文，保存时更新页面但不覆盖证据，同名简历相互隔离', async () => {
  const initial = '张先生 工作经历 负责企业管理软件的实施交付与客户培训'
  const full = initial + '\n项目经历 完成上线验收'
  const other = full + '，另有售前经验'
  const versions = [initial, initial, initial, full, full, full + '\n异步推荐内容', other, other, other]
  const ends = [false, true, true, true, true, true]
  const positions = [600, 900, 1200, 1200, 0, 0]
  let page, index = 0, resumeId = '669471715'
  const broker = {
    currentPage: () => page,
    tools: [{ name: 'browser_scroll', execute: async ({ tabId, deltaY }) => {
      assert.equal(tabId, 101)
      assert.ok(deltaY > 0)
      return { output: { atEnd: ends.shift(), scrollY: positions.shift() } }
    } }, { name: 'browser_snapshot', execute: async () => {
      page = { tabId: 101, snapshotId: String(index), text: versions[index++],
        url: 'https://ehire.51job.com/Revision/talent/resume/detail?resumeId=' + resumeId }
    } }],
  }
  const driver = recruitmentPlatform('job51').createSourcingDriver({
    broker, job: { jobId: '1', jobName: '实施顾问' }, signal: new AbortController().signal,
  })
  const snapshot = () => driver.readDetailSnapshot(101, '张先生', resumeId)
  const capture = () => readJob51Resume({ broker, page, signal: new AbortController().signal, candidate: { name: '张先生' } })
  assert.equal((await snapshot()).text, full)
  assert.equal(index, 5)
  assert.equal((await capture()).resumeText, full)
  const fresh = await snapshot()
  assert.equal(fresh.page.snapshotId, '5')
  assert.equal(fresh.text, full)
  assert.equal((await capture()).resumeText, full)
  await assert.rejects(readJob51Resume({ broker, page, signal: new AbortController().signal, candidate: { name: '李先生' } }), /CANDIDATE_EVIDENCE_INVALID/)
  resumeId = '669471716'
  assert.equal((await snapshot()).text, full + '，另有售前经验')
  assert.equal((await capture()).resumeText, full + '，另有售前经验')
})

test('job51 未到底时不缓存已有正文，滚动停滞后可重新读取，切换简历或取消立即停止', async () => {
  const initial = { tabId: 101, snapshotId: 's1', documentId: 'doc1',
    url: 'https://ehire.51job.com/Revision/talent/resume/detail?resumeId=669471715',
    text: '张先生 工作经历 负责企业管理软件的实施交付与客户培训' }
  const controller = new AbortController()
  let page = initial, scrolls = 0
  const broker = { currentPage: () => page, tools: [
    { name: 'browser_scroll', execute: async () => {
      scrolls++
      if (scrolls === 5) controller.abort()
      return { atEnd: false, moved: false, scrollY: 0 }
    } },
    { name: 'browser_snapshot', execute: async ({ viewportOnly }) => {
      assert.equal(viewportOnly, false)
      if (scrolls === 4) page = { ...initial, url: initial.url.replace('669471715', '669471716') }
    } },
  ] }
  const read = () => readJob51Resume({ broker, page: initial, candidate: { name: '张先生' }, signal: controller.signal })
  await assert.rejects(read(), /resume_detail_incomplete/)
  assert.equal(scrolls, 3)
  await assert.rejects(read(), /CANDIDATE_EVIDENCE_INVALID/)
  assert.equal(scrolls, 4)
  page = initial
  await assert.rejects(read(), { name: 'AbortError' })
  assert.equal(scrolls, 5)
})
