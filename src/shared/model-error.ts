/** 仅展示服务返回的错误摘要。历史渠道记录可能已截断，不能直接显示整个响应体。 */
export function modelErrorText(raw: string): string {
  let text = raw.trim()
  const start = text.indexOf('{')
  if (start >= 0) {
    const body = text.slice(start)
    let message = ''
    try {
      const data = JSON.parse(body)
      const value = data?.error?.message ?? data?.message ?? data?.detail ?? data?.error
      if (typeof value === 'string') message = value
    } catch {
      const part = /"message"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(body)?.[1]
      if (part) message = part
    }
    text = text.slice(0, start) + message
  }
  return text.replace(/https?:\/\/\S+/gi, '[地址]')
    .replace(/\bBearer\s+\S+/gi, '[凭据]')
    .replace(/\b(?:api[-_]?key|access[-_]?token|token|authorization|password|secret|sessionId|nonce)\s*[=:]\s*\S+/gi, '[凭据]')
    .replace(/\bsk-[\w-]{10,}/g, '[凭据]')
    .replace(/\s+/g, ' ').trim().slice(0, 240)
}

export function modelFailureDetail(error: unknown): string {
  const failure = error as { code?: unknown; status?: unknown; message?: unknown } | null
  const message = typeof error === 'string' ? error : failure?.message
  return modelErrorText([
    typeof failure?.code === 'string' ? failure.code : '',
    typeof failure?.status === 'number' ? `HTTP ${failure.status}` : '',
    typeof message === 'string' ? message : '',
  ].filter(Boolean).join(' '))
}
