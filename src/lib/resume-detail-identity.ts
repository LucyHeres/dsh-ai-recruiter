import type { SourcingCandidate } from '../shared/sourcing.js'
import { normalized, readableIdentityRef, safePageUrl } from './page-actions.js'

type DetailIdentity = { kind: 'dialog' | 'tab'; candidateKey: string; name: string; tabId: number; documentId: string; url: string; resume: string; anchors: string[] }
const compact = (text: string) => normalized(text).replace(/\s/g, '')
const VOLATILE_TAB_LINE = /^(?:ta在线[,，]?\s*回复更快[~～!！。]*|刚刚活跃|\d+小时前活跃|24小时内活跃|\d+日内活跃|\d+周内活跃|\d+个?月内活跃|活跃时间[:：].*|扫码分享|电话沟通|拨打电话|索要附件.*|立即Hi聊|立即HI聊|立即沟通|继续沟通|打招呼|聊一聊|举报)$/i
// This standalone activity hint is UI state, not candidate resume content.
// Keep every other line exact; never use fuzzy similarity to join candidates.
export const resumeDetailContent = (text: string) => normalized(String(text ?? '').split(/\r?\n/)
  .filter(line => !/^ta在线[,，]?\s*回复更快[~～!！。]*$/i.test(normalized(line))).join('\n'))
const tabAnchors = (text: string) => [...new Set(String(text ?? '').split(/\r?\n/)
  .map(line => normalized(line))
  .filter(line => line.length >= 12 && !VOLATILE_TAB_LINE.test(line)))]
const matchesTabContent = (pageText: string, name: string, resume: string, anchors: string[]) => {
  if (!compact(pageText).includes(compact(name))) return false
  if (pageText.includes(resume)) return true
  if (anchors.length < 2) return false
  const matched = anchors.filter(line => pageText.includes(line)).length
  return matched >= Math.max(2, Math.ceil(anchors.length * 0.6))
}
const foreground = (page: any) => {
  if (page.dialogs?.length !== 1) return
  const dialog = page.dialogs[0]
  try { readableIdentityRef(page, dialog.ref) } catch { return }
  return { ref: dialog.ref, text: resumeDetailContent(dialog.text) }
}
const standaloneText = (page: any) => {
  if (page.dialogs?.length) return
  const text = resumeDetailContent(page.text)
  return text.length >= 120 ? text : undefined
}

export function belongsToResumeDialog(page: any, ref: string, dialogRef: string): boolean {
  let node: any
  try { node = readableIdentityRef(page, ref) } catch { return false }
  const seen = new Set<string>()
  while (node && !seen.has(node.ref)) {
    if (node.ref === dialogRef || node.dialogRef === dialogRef) return true
    seen.add(node.ref)
    try { node = node.parentRef ? readableIdentityRef(page, node.parentRef) : undefined } catch { return false }
  }
  return false
}

/** A task-local bridge from the already verified list identity to the exact
 * resume read before evaluation. Never reconstruct this grant from history. */
export function bindResumeDetail(page: any, candidate: SourcingCandidate, sourceText = candidate.resumeText): DetailIdentity | undefined {
  const saved = resumeDetailContent(candidate.resumeText), resume = resumeDetailContent(sourceText)
  if (!page.documentId || safePageUrl(page.url) !== candidate.sourceUrl) return
  if (resume.length < 120 || !compact(resume).includes(compact(candidate.name)) || !saved.includes(resume)) return
  const dialog = foreground(page)
  if (dialog) {
    // The evaluated text can include independently read sections beyond the
    // dialog transport cap. Only the capture hook may supply that exact source;
    // it must occur in both the evaluated text and this foreground snapshot.
    if (!compact(dialog.text).includes(compact(candidate.name)) || !dialog.text.includes(resume)) return
    return { kind: 'dialog', candidateKey: candidate.key, name: candidate.name, tabId: page.tabId, documentId: page.documentId, url: safePageUrl(page.url), resume, anchors: [] }
  }
  const pageText = standaloneText(page)
  const anchors = tabAnchors(sourceText)
  if (!pageText || !matchesTabContent(pageText, candidate.name, resume, anchors)) return
  return { kind: 'tab', candidateKey: candidate.key, name: candidate.name, tabId: page.tabId, documentId: page.documentId, url: safePageUrl(page.url), resume, anchors }
}

export function matchesResumeDetail(binding: DetailIdentity | undefined, page: any, candidateKey: string, refs: string[]): boolean {
  if (!binding || binding.candidateKey !== candidateKey || binding.tabId !== page.tabId || binding.documentId !== page.documentId
    || binding.url !== safePageUrl(page.url)) return false
  if (binding.kind === 'dialog') {
    const dialog = foreground(page)
    if (!dialog?.text.includes(binding.resume)) return false
    return refs.every(ref => belongsToResumeDialog(page, ref, dialog.ref))
  }
  const pageText = standaloneText(page)
  if (!pageText || !matchesTabContent(pageText, binding.name, binding.resume, binding.anchors)) return false
  return refs.every(ref => { try { readableIdentityRef(page, ref); return true } catch { return false } })
}
