export const safeError = (error: unknown) => {
  // Do not forward gateway URLs, pairing secrets, or raw transport diagnostics.
  const message = error instanceof Error ? error.message : String(error)
  if (/^(?:This|The) operation was aborted\.?$/i.test(message.trim()) || (error instanceof Error && error.name === 'AbortError' && /^AbortError:?$/i.test(message.trim()))) {
    return '操作已取消'
  }
  if (/no current window/i.test(message)) {
    return 'Chrome 当前没有打开的浏览器窗口，请先打开一个 Chrome 窗口后重试'
  }
  return message.replace(/https?:\/\/\S+/g, '[地址]').replace(/(?:token|nonce|sessionId|authorization)[=:]\S+/gi, '[凭据]').slice(0, 350)
}
