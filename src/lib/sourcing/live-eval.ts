import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { LiveEvalItem, LiveEvaluationProgress, SourcingCriterion } from '../../shared/sourcing.js'

const MAX_LIVE_ENTRIES = 32
const liveEvalStore = new Map<string, LiveEvaluationProgress>()

const entryKey = (jobId: string, candidateKey: string) => `${jobId}:${candidateKey}`

export function setLiveEval(jobId: string, candidateKey: string, value: LiveEvaluationProgress) {
  const key = entryKey(jobId, candidateKey)
  liveEvalStore.delete(key)
  liveEvalStore.set(key, value)
  while (liveEvalStore.size > MAX_LIVE_ENTRIES) {
    const oldest = liveEvalStore.keys().next().value
    if (oldest !== undefined) liveEvalStore.delete(oldest)
  }
}

export function getLiveEval(jobId: string, candidateKey: string): LiveEvaluationProgress | undefined {
  return liveEvalStore.get(entryKey(jobId, candidateKey))
}

export function clearLiveEval(jobId: string, candidateKey?: string) {
  if (candidateKey) {
    liveEvalStore.delete(entryKey(jobId, candidateKey))
    return
  }
  const prefix = `${jobId}:`
  for (const key of [...liveEvalStore.keys()]) {
    if (key.startsWith(prefix)) liveEvalStore.delete(key)
  }
}

const VALID_STATES = new Set<LiveEvalItem['state']>(['match', 'partial', 'mismatch', 'unknown'])

/** Extract complete JSON objects from the "assessments" array inside a streaming tool-call JSON prefix. */
export function extractCompletedAssessmentObjects(raw: string): Record<string, unknown>[] {
  const keyMatch = /"assessments"\s*:\s*\[/.exec(raw)
  if (!keyMatch) return []
  const items: Record<string, unknown>[] = []
  let i = keyMatch.index + keyMatch[0].length
  let depth = 0
  let objStart = -1
  let inString = false
  let escaped = false

  for (; i < raw.length; i++) {
    const ch = raw[i]!
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') {
      if (depth === 0) objStart = i
      depth++
    } else if (ch === '}') {
      if (depth > 0) {
        depth--
        if (depth === 0 && objStart >= 0) {
          try {
            const parsed = JSON.parse(raw.slice(objStart, i + 1))
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              items.push(parsed as Record<string, unknown>)
            }
          } catch {
            // Incomplete or malformed slice; ignore safely
          }
          objStart = -1
        }
      }
    } else if (ch === ']' && depth === 0) {
      break
    }
  }
  return items
}

export function createLiveEvalObserver(options: {
  jobId: string
  candidateKey: string
  criteria: readonly SourcingCriterion[]
  total: number
  offset?: number
  initialSeq?: number
}) {
  const byId = new Map(options.criteria.map(c => [c.id, c.label]))
  const offset = options.offset ?? 0
  let seq = options.initialSeq ?? 0
  let toolArgsBuf = ''
  let parsedCount = 0

  return {
    currentSeq: () => seq,
    onChunk(chunk: StreamChunk) {
      if (chunk.type !== 'tool-call-delta' || !chunk.argumentsDelta) return
      toolArgsBuf += chunk.argumentsDelta
      if (!chunk.argumentsDelta.includes('}')) return
      const objects = extractCompletedAssessmentObjects(toolArgsBuf)
      if (objects.length <= parsedCount) return
      const newest = objects[objects.length - 1]!
      parsedCount = objects.length

      const rawId = typeof newest.id === 'string' ? newest.id
        : typeof newest.criterionId === 'string' ? newest.criterionId : ''
      const rawState = typeof newest.s === 'string' ? newest.s
        : typeof newest.state === 'string' ? newest.state : ''
      const rawReason = typeof newest.r === 'string' ? newest.r
        : typeof newest.reason === 'string' ? newest.reason : ''

      if (!rawId || !VALID_STATES.has(rawState as LiveEvalItem['state'])) return
      const label = byId.get(rawId) || rawId
      const reason = rawReason.trim() || (rawState === 'unknown' ? '简历未明确提及' : '已完成该维度核对')
      seq++
      setLiveEval(options.jobId, options.candidateKey, {
        seq,
        total: options.total,
        done: Math.min(options.total, offset + parsedCount),
        latest: {
          criterionId: rawId,
          label,
          state: rawState as LiveEvalItem['state'],
          reason,
        },
      })
    },
  }
}
