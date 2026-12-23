import { setTimeout as delay } from 'node:timers/promises'
import { PLATFORMS, type Platform } from '../shared/workbench.js'
import { findPlatformTab } from './platform-tabs.js'
import type { LoginClassifier } from './login-planner.js'

type Call = (tool: string, args?: Record<string, unknown>, signal?: AbortSignal) => Promise<any>

const STALE_EXTENSION = '浏览器扩展连接已失效：请在 Chrome 打开 chrome://extensions，重新加载「薪招」扩展（或重启 Chrome）后重试'

export class PlatformLoginRequiredError extends Error {
  readonly code = 'PLATFORM_LOGIN_REQUIRED'
  constructor(platform?: Platform, action = '开始寻聘') {
    super(`${platform ? PLATFORMS[platform].label : '招聘平台'}需要登录或验证，请在保留的页面中完成后，手动再次点击“${action}”。`)
    this.name = 'PlatformLoginRequiredError'
  }
}
export const isPlatformLoginRequired = (error: unknown) => error instanceof PlatformLoginRequiredError
  || (error as { code?: unknown })?.code === 'PLATFORM_LOGIN_REQUIRED'

export class PlatformRiskControlError extends Error {
  readonly code = 'PLATFORM_RISK_CONTROL'
  constructor(platform?: Platform, reason = '检测到平台安全验证或频率限制') {
    super(`${platform ? PLATFORMS[platform].label : '招聘平台'}触发风控保护（${reason}），已自动暂停并保留当前页面与已有结果。请在浏览器人工处理后手动重新开始。`)
    this.name = 'PlatformRiskControlError'
  }
}
export const isPlatformRiskControl = (error: unknown) => error instanceof PlatformRiskControlError
  || (error as { code?: unknown })?.code === 'PLATFORM_RISK_CONTROL'

const RISK_URL_PATTERN = /\/(?:verify|verification|captcha|risk|security-check|antispam|forbidden|blocked)(?:[/.]|$)/i
const RISK_DIALOG_PATTERN = /(?:账[号户]行为异常|滑动完成拼图|拖动下方滑块|向右滑动(?:完成)?验证|安全验证|人机验证|行为验证|图形验证码|点击图中|操作(?:过于)?频繁|访问(?:过于)?频繁|请求(?:过于)?频繁|请稍后再试|检测到异常(?:操作|访问)?|异常访问|账号(?:存在)?异常|账号(?:已被)?(?:限制|封禁|冻结|停用)|触发风控|安全校验)/
const RISK_TOAST_PATTERN = /(?:账[号户]行为异常|滑动完成拼图|拖动下方滑块|安全验证|人机验证|行为验证|操作(?:过于)?频繁|访问(?:过于)?频繁|请求(?:过于)?频繁|账号(?:已被)?(?:限制|封禁|冻结|停用)|触发风控)/
const RESUME_CONTENT_PATTERN = /工作经历|项目经历|项目经验/

/**
 * 识别页内风控/滑块/限流弹窗或提示。
 * 检查风控 URL、整页验证、非简历正文的前景弹窗以及 alert/status 提示节点，
 * 避免误把候选人简历里的“安全验证”“访问控制”等技术词汇当成风控。
 */
export function platformPageRiskReason(page: any): string | undefined {
  if (!page || typeof page !== 'object') return undefined
  for (const value of [page.url, page.frameUrl]) {
    if (typeof value !== 'string') continue
    try {
      const url = new URL(value)
      if (RISK_URL_PATTERN.test(url.pathname)) return '页面已跳转至安全验证或风控路径'
    } catch { /* No observed URL. */ }
  }
  const items = Array.isArray(page.items) ? page.items : []
  const visible = items.filter((item: any) => !Array.isArray(item?.states) || !item.states.some((state: string) => state === 'hidden' || state === 'invisible'))
  for (const dialog of Array.isArray(page.dialogs) ? page.dialogs : []) {
    const text = String(dialog?.text ?? dialog?.name ?? '').replace(/\s+/g, ' ').trim()
    if (!text || RESUME_CONTENT_PATTERN.test(text)) continue
    const match = RISK_DIALOG_PATTERN.exec(text)
    if (match) return `弹窗提示“${match[0]}”`
  }
  for (const item of visible) {
    if (!['alert', 'alertdialog', 'status'].includes(String(item?.role ?? ''))) continue
    const text = String(item?.name ?? '').replace(/\s+/g, ' ').trim()
    if (!text || text.length > 200 || RESUME_CONTENT_PATTERN.test(text)) continue
    const match = RISK_TOAST_PATTERN.exec(text)
    if (match) return `页面提示“${match[0]}”`
  }
  // Full-page challenges may have no dialog role and keep the original URL.
  const heading = /^(?:账[号户]行为异常|安全验证|人机验证)$/
  if (heading.test(String(page.title ?? '').trim())
    || visible.some((item: any) => item?.role === 'heading' && heading.test(String(item.name).trim()))) return '页面要求安全验证'
  const text = String(page.text || visible.map((item: any) => item?.name).join(' ')).replace(/\s+/g, '')
  if (!RESUME_CONTENT_PATTERN.test(text)) {
    if (/账[号户]行为异常/.test(text)) return '页面提示账号行为异常'
    if (/(?:操作|访问|请求)(?:过于)?频繁.{0,16}稍后再试/.test(text)) return '页面提示访问频繁'
    if (/安全验证|人机验证|图形验证码/.test(text) && /点击验证|拖动下方滑块|滑动完成拼图/.test(text)) return '页面要求安全验证'
  }
  return undefined
}

export function platformPageNeedsLogin(page: any): boolean {
  if (page?.isLoginPage) return true
  for (const value of [page?.url, page?.frameUrl]) try {
    const url = new URL(value)
    if (/^(?:login|passport)\./i.test(url.hostname)
      || /\/(?:login|passport|verify|verification|captcha)(?:[/.]|$)/i.test(url.pathname)) return true
  } catch { /* No observed URL. */ }
  return false
}
export function assertPlatformPageLogin(page: any, platform?: Platform, action = '开始寻聘') {
  const risk = platformPageRiskReason(page)
  if (risk) throw new PlatformRiskControlError(platform, risk)
  if (platformPageNeedsLogin(page)) throw new PlatformLoginRequiredError(platform, action)
}

/** 扩展的 service worker 被 Chrome 挂起后，网关会返回 PLUGIN_TOOL_PIPELINE_ERROR。 */
const isPipelineError = (error: unknown) =>
  /PLUGIN_TOOL_PIPELINE_ERROR/.test(String((error as { message?: unknown } | undefined)?.message ?? error ?? ''))

/** 「去登录」是用户显式动作，允许新开页面；自愈一次以应对扩展瞬时失效。 */
async function openPlatformTab(call: Call, platform: Platform, policy: Record<string, unknown>, signal?: AbortSignal) {
  const open = () => call('browser_open_tab', { url: PLATFORMS[platform].url, policy }, signal)
  try {
    return (await open())?.tabId
  } catch (error) {
    if (!isPipelineError(error)) throw error
  }
  await call('browser_ensure', { timeoutSeconds: 20 }, signal).catch(() => undefined)
  return (await open())?.tabId
}

/**
 * 首选方案：让扩展在后台用既有 cookie 直接请求平台用户信息接口，全程不开页面，
 * 因此不会触发平台的重复登录校验。扩展未提供该能力（旧版）时返回 undefined 交由调用方回退。
 */
async function detectByChannelSession(call: Call, platform: Platform, signal?: AbortSignal) {
  try {
    const result = await call('browser_channel_login', {
      channelType: PLATFORMS[platform].channelType, policy: { allowedOrigins: [...PLATFORMS[platform].origins], riskLevel: 'read' }
    }, signal)
    const risk = platformPageRiskReason(result)
    if (risk) throw new PlatformRiskControlError(platform, risk)
    if (typeof result?.loggedIn !== 'boolean') return undefined
    const who = [result.accountName, result.companyName].filter(Boolean).join(' · ')
    return result.loggedIn
      ? { status: 'logged_in', detail: who ? `已登录：${who}` : '已登录' }
      : { status: 'logged_out', detail: '当前平台未登录，请完成登录后刷新' }
  } catch (error) {
    if (signal?.aborted || isPlatformRiskControl(error)) throw error
    return undefined
  }
}

/** A logged-out start is a finished attempt. Opening a login page must never
 * turn into an automatic continuation after the user signs in. */
export async function assertPlatformTaskLogin(call: Call, platform: Platform, action: string, signal?: AbortSignal) {
  const session = await detectByChannelSession(call, platform, signal)
  if (session?.status !== 'logged_out') return
  const policy = { allowedOrigins: [...PLATFORMS[platform].origins], riskLevel: 'browser_mutation' }
  try {
    const tabId = await findPlatformTab(call, platform, policy, signal)
    if (!tabId) await openPlatformTab(call, platform, policy, signal)
    else if (action === '开始寻聘') {
      // A challenge can also invalidate the channel session. Inspect the existing tab without navigating.
      const snapshot = await call('browser_snapshot', { tabId, viewportOnly: true, policy: { ...policy, riskLevel: 'read' } }, signal)
      const risk = platformPageRiskReason(snapshot?.output ?? snapshot) ?? platformPageRiskReason(snapshot?.snapshot ?? snapshot?.output?.snapshot)
      if (risk) throw new PlatformRiskControlError(platform, risk)
    }
  } catch (error) {
    if (signal?.aborted || isPlatformRiskControl(error)) throw error
  }
  throw new PlatformLoginRequiredError(platform, action)
}

/**
 * 判定平台登录状态。
 *
 * 自动检测优先走无页签的渠道请求；不可用时才回退到页面快照。回退路径遵循：
 * 触发平台重复登录校验的是「同一账号同时存在多个平台页面」，所以已有同源页签
 * 只读复用它、绝不新开；完全没有时才新开一个——此时不存在重复会话，是安全的。
 * 用户自己的页签永不被关闭。
 */
export async function detectPlatformLogin(call: Call, platform: Platform, open: boolean, signal?: AbortSignal, classify?: LoginClassifier) {
  const policy = { allowedOrigins: [...PLATFORMS[platform].origins], riskLevel: 'browser_mutation' }
  let tabId: number | undefined
  let owned = false
  let confirmedLoggedIn = false
  try {
    // 「去登录」需要把平台页面呈现给用户，故只走页签路径。
    if (!open) {
      const session = await detectByChannelSession(call, platform, signal)
      if (session) return session
    }
    const existing = await findPlatformTab(call, platform, policy, signal)
    if (existing) {
      tabId = existing
      owned = false
      // 用户显式点「去登录」时，把已有页签导航到目标页；自动检测只读、不打扰用户页面。
      if (open) await call('browser_navigate', { tabId: existing, url: PLATFORMS[platform].url, policy }, signal)
    } else {
      // 没有已打开的同源页签时新开不会造成重复登录，可以安全新建。
      tabId = await openPlatformTab(call, platform, policy, signal)
      owned = true
    }
    if (!Number.isInteger(tabId) || !tabId) throw new Error('平台页面未成功打开')
    for (let attempt = 0; attempt < 12; attempt++) {
      signal?.throwIfAborted()
      const page = await call('browser_snapshot', { tabId, viewportOnly: true, policy }, signal)
      const text = String(page.text ?? '')
      if (platformPageNeedsLogin(page)) return { status: 'logged_out', detail: '当前平台未登录，请完成登录后刷新' }
      if (text.trim() && classify) {
        const result = await classify(page, platform, signal)
        confirmedLoggedIn = result.status === 'logged_in'
        return result
      }
      await delay(500, undefined, { signal })
    }
    return { status: 'unknown', detail: '页面未提供明确登录状态，请打开平台完成加载或验证后刷新' }
  } catch (error) {
    // Never surface the raw pipeline code; it is not actionable for the user.
    if (isPipelineError(error)) throw new Error(STALE_EXTENSION)
    throw error
  } finally {
    // Login, verification, unknown and interrupted pages are handed to the user.
    // Only an unambiguously logged-in temporary probe can be reclaimed.
    if (tabId && owned && !open && confirmedLoggedIn) await call('browser_close_tab', { tabId, policy }).catch(() => undefined)
  }
}
