import type { WorkbenchJob } from '../shared/workbench.js'

export type SourcingStartObserver = {
  accepted: (job: WorkbenchJob) => void
  failed: (error: unknown, uncertain: boolean) => void
}

/** Transport failures may lose an accepted task's response; retain its identity. */
export function startWasRejected(error: unknown): boolean {
  return error instanceof Error && 'remoteRejected' in error && error.remoteRejected === true
    && !/timeout|timed out|超时|transport|network|offline|disconnect|连接中断|网络异常/i.test(error.message)
}
