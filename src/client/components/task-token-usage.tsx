import React from 'react'
import type { TokenCounters } from '../../shared/sourcing-dashboard.js'

function TokenCoinsIcon() {
  return <svg className="air-task-tokens-icon" width={11} height={11} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.1} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <ellipse cx="8" cy="4.25" rx="4.5" ry="1.75" />
    <path d="M3.5 4.25v3.75c0 .97 2.01 1.75 4.5 1.75s4.5-.78 4.5-1.75V4.25" />
    <path d="M3.5 8v3.75c0 .97 2.01 1.75 4.5 1.75s4.5-.78 4.5-1.75V8" />
  </svg>
}

export const formatTokens = (count: number) => `${Math.round(count).toLocaleString('zh-CN')} Tokens`
export const tokenTotal = (usage: TokenCounters) =>
  usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens

export function TaskTokenUsage({ usage }: { usage?: TokenCounters }) {
  if (!usage?.turns) return null
  const { turns, missingUsageTurns: missing } = usage
  const total = missing === turns ? 'Token 用量未返回' : formatTokens(tokenTotal(usage))
  const detail = [
    `${turns} 次模型调用`,
    ...(missing ? [`${missing} 次未返回用量`] : []),
    ...(missing === turns ? [] : [
      `未缓存输入 ${formatTokens(usage.inputTokens)}`,
      `缓存读取 ${formatTokens(usage.cacheReadTokens)}`,
      `缓存写入 ${formatTokens(usage.cacheWriteTokens)}`,
      `输出 ${formatTokens(usage.outputTokens)}`,
      ...(usage.reasoningTokens ? [`其中推理 ${formatTokens(usage.reasoningTokens)}`] : []),
    ]),
  ].join('\n')
  return <span className="air-task-tokens" title={detail}>
    <TokenCoinsIcon />
    <span>{missing > 0 && missing < turns ? '已统计 ' : ''}{total}</span>
    <span> · {turns} 次调用</span>
  </span>
}
