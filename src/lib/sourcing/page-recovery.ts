import { browserFailureCode } from '../browser-errors.js'
import { isPlatformLoginRequired, isPlatformRiskControl } from '../platform-login.js'
import { isSourcingSafetyLimit } from './safety-pacing.js'

export function isPageBridgeUnavailable(error: unknown) {
  if (browserFailureCode(error) === 'PAGE_BRIDGE_UNAVAILABLE') return true
  const message = error instanceof Error ? error.message : String(error)
  return /PAGE_BRIDGE_UNAVAILABLE|页面通信脚本不可用/i.test(message)
}

/** Refresh can repair a stale browser document, never a model, account or write failure. */
export function recoverableSourcingPageFailure(error: unknown) {
  if (isPlatformLoginRequired(error) || isPlatformRiskControl(error) || isSourcingSafetyLimit(error)) return false
  const message = error instanceof Error ? error.message : String(error)
  if (/OUTCOME_UNKNOWN|RESULT_UNKNOWN|TASK_STORAGE|PLATFORM_(?:LOGIN|RISK)|DAILY_LIMIT|SAFETY_LIMIT|DURATION_BUDGET|QUOTA_EXCEEDED|CANCELLED|aborted|SOURCING_ASSESSMENT|BROWSER_AGENT_(?:MODEL|DURATION)|登录|验证码|安全验证|人机验证|风控|频繁|账号安全|人工处理|手动停止|用户取消|操作已取消|结果未知|结果未确认|待核实招呼|今日.*上限/i.test(message)) return false
  return isPageBridgeUnavailable(error) || /BROWSER_AGENT_(?:NO_PROGRESS_BUDGET|TURN_BUDGET|REPEATED_FAILURE|NO_TOOL_PROGRESS)|SOURCING_HANDOFF|PAGE_CHANGED|SNAPSHOT_EXPIRED|ELEMENT_(?:NOT_FOUND|OCCLUDED|HIDDEN|NOT_IN_VIEWPORT)|FRAME_NOT_OBSERVED|SEARCH_CONDITIONS_UNVERIFIED|(?:boss|job51|liepin)_(?:list|card|resume|feed|job|recommendation)|list_no_progress|list_document_changed|candidate_detail_tab_missing|candidate_scroll_anchor_unverified|position_not_selected|recommendation_position_not_found|job_selection_did_not_converge|页面|列表|卡片|弹窗|控件|快照|停止空转|无法定位|加载超时|未找到.*职位/i.test(message)
}
