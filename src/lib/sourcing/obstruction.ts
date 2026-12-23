import { setTimeout as delay } from 'node:timers/promises'
import type { AgentBrowserTools } from '../agent-browser-tools.js'
import { normalized, statesOf } from '../page-actions.js'
import { platformPageRiskReason } from '../platform-login.js'
import { inspectedSourcingClose, OVERLAY_CONTAINER_CLASS, SAFE_DISMISS_LABEL } from '../sourcing-policy.js'

const RESUME_DIALOG_PATTERN = /工作经历|工作经验|工作履历|项目经历|项目经验/
const AUTH_OR_BUSINESS_DIALOG_PATTERN = /登录|扫码|验证码|安全验证|滑块|拼图|人机验证|风控|账号异常|实名认证|购买|付费|支付|开通|充值|升级会员|畅聊卡|打招呼上限|沟通上限|次数已(?:满|用完|达上限)/i
const BLOCKED_BUTTON_PATTERN = /沟通|打招呼|开聊|发送|联系|索要|交换|购买|付费|支付|解锁|下载|导出|收藏|不合适|邀约|邀请|删除|保存|提交简历|举报|投递|申请|屏蔽|短信|拨打|登录|认证|验证|\b(?:send|greet|chat|purchase|pay|unlock|download|export|favorite|delete|submit|apply|report|login|verify)\b/i
const UNAMBIGUOUS_POPUP_DISMISS_LABEL = /^(?:关闭(?:此|当前)?(?:弹窗|窗口|对话框|提示|浮层|广告|引导)|我知道了|知道了|暂不需要|暂不开启|以后再说|下次再说|稍后再说|跳过引导|不再提示)$/i
const GENERIC_DISMISS_LABEL = /^(?:关闭|取消|跳过|close|dismiss|skip|not\s+now|×|✕|✖|╳)$/i
const ICON_ROLES = new Set(['button', 'div', 'span', 'i', 'img', 'svg', 'a', 'link', 'generic'])

const isClickable = (item: any, page: any) => item?.ref
  && !statesOf(item).some(state => ['hidden', 'invisible', 'blocked_by_dialog', 'disabled', 'occluded'].includes(state))
  && (!item.bounds || !page?.viewport
    || (item.bounds.width > 0 && item.bounds.height > 0
      && item.bounds.y < page.viewport.height && item.bounds.y + item.bounds.height > 0))

const isSmallCloseIcon = (item: any) => {
  const name = normalized(item?.name)
  if (name && !/^[×✕✖╳xX]$/.test(name)) return false
  if (item?.role && !ICON_ROLES.has(String(item.role))) return false
  const b = item?.bounds
  if (!b) return false
  return b.width > 0 && b.width <= 64 && b.height > 0 && b.height <= 64
}

const isSafeOverlayAncestor = (ancestors: any[] | undefined, hasOpenResume: boolean) => {
  if (!Array.isArray(ancestors) || !ancestors.length) return false
  if (ancestors.some(node => /\b(?:card-inner|candidate-card|geek-item)\b/.test(String(node?.attributes?.class ?? '')))) return false
  if (hasOpenResume && ancestors.some(node => /\blib-standard-resume\b/.test(String(node?.attributes?.class ?? '')))) return false
  return ancestors.some(node => ['dialog', 'alertdialog'].includes(node?.role ?? node?.attributes?.role)
    || node?.attributes?.['aria-modal'] === 'true'
    || OVERLAY_CONTAINER_CLASS.test(String(node?.attributes?.class ?? '')))
}

const hasExplicitPopupCloseAttr = (inspection: any) => {
  const attrs = inspection?.element?.attributes ?? {}
  return [attrs['aria-label'], attrs.title].some(label =>
    /^(?:关闭(?:此|当前)?(?:弹窗|窗口|对话框|提示|浮层|广告|引导)|close\s+(?:dialog|modal|popup|window))$/i.test(normalized(label)))
}

const isUnsafeDialog = (dialog: any, hasOpenResume: boolean) => {
  const text = normalized(`${dialog?.name ?? ''} ${dialog?.text ?? ''}`)
  if (!text) return false
  if (hasOpenResume && RESUME_DIALOG_PATTERN.test(text)) return true
  return AUTH_OR_BUSINESS_DIALOG_PATTERN.test(text)
}

const occludedCount = (page: any) =>
  (page?.items ?? []).filter((item: any) => statesOf(item).includes('occluded')).length

const pageFingerprint = (page: any) =>
  `${page?.snapshotId ? '' : 'none'}:${(page?.dialogs ?? []).length}:${occludedCount(page)}:${(page?.items ?? []).length}`

export interface DismissObstructionOptions {
  broker: AgentBrowserTools
  signal: AbortSignal
  /** True when a candidate resume modal is intentionally open and must not be dismissed. */
  hasOpenResume?: boolean
  /** Reason string triggering dismissal (e.g. ELEMENT_OCCLUDED, boss_recommendation_not_ready, startup). */
  reason?: string
  /** Whether checking frameId=0 from inside an iframe is allowed. */
  checkOuterFrame?: boolean
  /** Allow a single Escape keypress fallback when occluded and no close button is matched. */
  allowEscape?: boolean
  /** Maximum sequential popup dismissals per call (handles stacked promos). */
  maxRounds?: number
  log?: (event: string, fields: Record<string, unknown>) => void
}

export interface DismissObstructionResult {
  dismissed: boolean
  count: number
  method?: string
  frameId?: number
}

interface CandidateTarget {
  ref: string
  method: string
}

async function findSafeCloseTarget(
  page: any,
  broker: AgentBrowserTools,
  signal: AbortSignal,
  hasOpenResume: boolean,
  inspectCustomOverlays: boolean,
): Promise<CandidateTarget | undefined> {
  if (!page?.snapshotId || !Array.isArray(page.items)) return undefined
  if (page.isLoginPage || platformPageRiskReason(page)) return undefined

  const items = page.items.filter((item: any) => isClickable(item, page) && !BLOCKED_BUTTON_PATTERN.test(normalized(item.name)))
  const dialogs = Array.isArray(page.dialogs) ? page.dialogs : []

  // Tier 1: Structured foreground dialogs (excluding resume/auth/business dialogs).
  const unsafeDialogRefs = new Set(dialogs.filter((dialog: any) => isUnsafeDialog(dialog, hasOpenResume)).map((dialog: any) => dialog.ref))
  const safeDialogs = dialogs.filter((dialog: any) => !isUnsafeDialog(dialog, hasOpenResume))
  for (const dialog of safeDialogs) {
    // 1a. Named safe dismiss button inside the dialog.
    const namedInDialog = items.find((item: any) => item.dialogRef === dialog.ref
      && SAFE_DISMISS_LABEL.test(normalized(item.name))
      && (UNAMBIGUOUS_POPUP_DISMISS_LABEL.test(normalized(item.name)) || GENERIC_DISMISS_LABEL.test(normalized(item.name))))
    if (namedInDialog) return { ref: namedInDialog.ref, method: 'dialog_dismiss_text' }

    // 1b. CloseRef with readable label (safe without guessing).
    if (dialog.closeRef) {
      const closeItem = items.find((item: any) => item.ref === dialog.closeRef)
      if (closeItem && SAFE_DISMISS_LABEL.test(normalized(closeItem.name))) {
        return { ref: closeItem.ref, method: 'dialog_close_ref_named' }
      }
    }

    // 1c. Unnamed close icon inside a dialog whose DOM ancestors explicitly prove a modal/overlay container.
    // (Leaves vague dialogs without overlay ancestor metadata to semantic AI inspection.)
    const unnamedInDialog = items.filter((item: any) =>
      (item.ref === dialog.closeRef || item.dialogRef === dialog.ref) && isSmallCloseIcon(item)).slice(0, 6)
    if (unnamedInDialog.length && typeof broker.inspectRefs === 'function') {
      try {
        await broker.inspectRefs(page, unnamedInDialog.map((item: any) => item.ref), signal, true, true)
        for (const item of unnamedInDialog) {
          const inspection = broker.getInspection(page, item.ref)
          if (inspectedSourcingClose(page, item.ref, inspection) && isSafeOverlayAncestor(inspection?.ancestors, hasOpenResume)) {
            return { ref: item.ref, method: 'dialog_inspected_close' }
          }
        }
      } catch {
        signal.throwIfAborted()
      }
    }
  }

  // Never run custom-overlay heuristics while an unsafe structured dialog (auth/payment/active resume) is open.
  if (!inspectCustomOverlays || unsafeDialogRefs.size > 0) return undefined

  // Tier 2: Custom <div> modal / backdrop mask with dialogCount === 0.
  // 2a. High-confidence popup-only dismiss labels (e.g. 我知道了 / 暂不需要 / 以后再说 / 跳过引导 / 不再提示).
  const unambiguous = items.filter((item: any) => UNAMBIGUOUS_POPUP_DISMISS_LABEL.test(normalized(item.name))).slice(0, 4)
  if (unambiguous.length) {
    if (typeof broker.inspectRefs === 'function') {
      try {
        await broker.inspectRefs(page, unambiguous.map((item: any) => item.ref), signal, true, true)
        for (const item of unambiguous) {
          const inspection = broker.getInspection(page, item.ref)
          const ancestors = inspection?.ancestors ?? []
          const insideCard = ancestors.some((node: any) => /\b(?:card-inner|candidate-card|geek-item)\b/.test(String(node?.attributes?.class ?? '')))
          if (!insideCard) return { ref: item.ref, method: 'overlay_dismiss_text' }
        }
      } catch {
        signal.throwIfAborted()
      }
    } else {
      return { ref: unambiguous[0].ref, method: 'overlay_dismiss_text' }
    }
  }

  // 2b. Generic close labels (关闭/×/✕) or small unnamed close icons verified to belong to a foreground overlay/mask/modal.
  const genericNamed = items.filter((item: any) => GENERIC_DISMISS_LABEL.test(normalized(item.name))).slice(0, 6)
  const smallIcons = items.filter((item: any) => isSmallCloseIcon(item) && !genericNamed.some((g: any) => g.ref === item.ref)).slice(0, 10)
  const inspectCandidates = [...genericNamed, ...smallIcons]
  if (inspectCandidates.length && typeof broker.inspectRefs === 'function') {
    try {
      await broker.inspectRefs(page, inspectCandidates.map((item: any) => item.ref), signal, true, true)
      for (const item of genericNamed) {
        const inspection = broker.getInspection(page, item.ref)
        if (isSafeOverlayAncestor(inspection?.ancestors, hasOpenResume)) {
          return { ref: item.ref, method: 'overlay_generic_close' }
        }
      }
      for (const item of smallIcons) {
        const inspection = broker.getInspection(page, item.ref)
        if (inspectedSourcingClose(page, item.ref, inspection)
          && (isSafeOverlayAncestor(inspection?.ancestors, hasOpenResume) || hasExplicitPopupCloseAttr(inspection))) {
          return { ref: item.ref, method: 'overlay_inspected_icon' }
        }
      }
    } catch {
      signal.throwIfAborted()
    }
  }

  return undefined
}

const isFatalWriteError = (error: unknown) =>
  /OUTCOME_UNKNOWN|RESULT_UNKNOWN|TASK_STORAGE_UNAVAILABLE|PLATFORM_LOGIN_REQUIRED|PLATFORM_RISK_CONTROL/.test(String(error))

/**
 * Safely dismisses non-business promotional/guide popups & backdrop masks
 * across both the active frame and the outer top frame (frameId=0).
 * Never dismisses login, captcha/risk-control, payment/business, or active resume dialogs.
 */
export async function tryDismissObstruction(options: DismissObstructionOptions): Promise<DismissObstructionResult> {
  const { broker, signal, hasOpenResume = false, reason, checkOuterFrame = false, allowEscape = false, maxRounds = 2, log } = options
  signal.throwIfAborted()
  const snapshotTool = broker.tools.find(tool => tool.name === 'browser_snapshot')
  const clickTool = broker.tools.find(tool => tool.name === 'browser_click')
  const pressKeyTool = broker.tools.find(tool => tool.name === 'browser_press_key')
  if (!snapshotTool || (!clickTool && !pressKeyTool)) return { dismissed: false, count: 0 }

  const initialPage = broker.currentPage()
  if (!initialPage?.tabId) return { dismissed: false, count: 0 }
  const tabId = initialPage.tabId
  const originFrameId: number = Number.isInteger(initialPage.frameId) ? initialPage.frameId : 0
  const supportsFrameId = !!(snapshotTool.inputSchema?.properties as any)?.frameId
  const supportsFormat = !!(snapshotTool.inputSchema?.properties as any)?.format
  const supportsViewportOnly = !!(snapshotTool.inputSchema?.properties as any)?.viewportOnly

  const takeSnapshot = async (frameId: number) => {
    await snapshotTool.execute({
      tabId,
      ...(supportsFrameId ? { frameId } : {}),
      ...(supportsFormat ? { format: 'dom' } : {}),
      ...(supportsViewportOnly ? { viewportOnly: true } : {}),
    }, signal)
    return broker.currentPage()
  }

  let totalDismissed = 0
  let lastMethod: string | undefined
  let lastFrameId: number | undefined
  let switchedFrame = false

  const framesToCheck = originFrameId > 0 && checkOuterFrame && supportsFrameId
    ? [originFrameId, 0]
    : [originFrameId]

  try {
    for (let round = 0; round < maxRounds; round++) {
      signal.throwIfAborted()
      let dismissedThisRound = false

      for (const frameId of framesToCheck) {
        let page = broker.currentPage()
        if (!page || (page.frameId ?? 0) !== frameId || round > 0) {
          try {
            page = await takeSnapshot(frameId)
            if (frameId !== originFrameId) switchedFrame = true
          } catch (error) {
            signal.throwIfAborted()
            continue
          }
        }
        if (page.isLoginPage || platformPageRiskReason(page)) return { dismissed: totalDismissed > 0, count: totalDismissed, method: lastMethod, frameId: lastFrameId }

        const inspectCustom = frameId === 0 && originFrameId > 0
          || occludedCount(page) > 0
          || /ELEMENT_OCCLUDED|PAGE_DIALOG_BLOCKED|not_ready|startup|selector_missing|scroll_anchor_missing|dialog_requires_interpretation|header_not_visible|trigger_unknown|position_not_found|position_unverified/i.test(reason ?? '')

        const target = clickTool
          ? await findSafeCloseTarget(page, broker, signal, hasOpenResume, inspectCustom)
          : undefined

        if (target && clickTool) {
          const beforeDialogCount = (page.dialogs ?? []).length
          const beforeOccluded = occludedCount(page)
          try {
            await clickTool.execute({ tabId: page.tabId, snapshotId: page.snapshotId, ref: target.ref, purpose: 'navigation' }, signal)
          } catch (error) {
            signal.throwIfAborted()
            if (isFatalWriteError(error)) throw error
            continue
          }
          await delay(250, undefined, { signal })
          const after = await takeSnapshot(frameId).catch(error => {
            signal.throwIfAborted()
            return broker.currentPage()
          })
          const targetStillPresent = !!after?.items?.some((item: any) => item.ref === target.ref && isClickable(item, after))
          const improved = !targetStillPresent
            || (after?.dialogs?.length ?? 0) < beforeDialogCount
            || occludedCount(after) < beforeOccluded
          if (improved) {
            totalDismissed++
            lastMethod = target.method
            lastFrameId = frameId
            dismissedThisRound = true
            log?.('obstruction_auto_dismissed', { round: round + 1, frameId, method: target.method, reason })
            break
          }
        }
      }

      if (!dismissedThisRound) break
    }

    // Tier 3: Safe Escape fallback only when an actual occlusion/dialog block occurred and clicking found nothing.
    if (totalDismissed === 0 && allowEscape && pressKeyTool) {
      const page = broker.currentPage()
      const hasUnsafeDialog = (page?.dialogs ?? []).some((dialog: any) => isUnsafeDialog(dialog, hasOpenResume))
      if (page && !page.isLoginPage && !platformPageRiskReason(page) && !hasUnsafeDialog) {
        const beforeSig = pageFingerprint(page)
        const beforeDialogs = (page.dialogs ?? []).length
        const beforeOccluded = occludedCount(page)
        try {
          await pressKeyTool.execute({ tabId, key: 'Escape', purpose: 'navigation' }, signal)
          await delay(250, undefined, { signal })
          const after = await takeSnapshot(originFrameId)
          switchedFrame = false
          const afterDialogs = (after?.dialogs ?? []).length
          const afterOccluded = occludedCount(after)
          if (afterDialogs < beforeDialogs || afterOccluded < beforeOccluded || pageFingerprint(after) !== beforeSig) {
            totalDismissed = 1
            lastMethod = 'escape_key'
            lastFrameId = originFrameId
            log?.('obstruction_auto_dismissed', { round: 1, frameId: originFrameId, method: 'escape_key', reason })
          }
        } catch (error) {
          signal.throwIfAborted()
          if (isFatalWriteError(error)) throw error
        }
      }
    }
  } finally {
    if (switchedFrame && !signal.aborted) {
      try {
        await takeSnapshot(originFrameId)
      } catch {
        // Best-effort restore of the original frame; caller will handle frame recovery if needed.
      }
    }
  }

  return { dismissed: totalDismissed > 0, count: totalDismissed, method: lastMethod, frameId: lastFrameId }
}
