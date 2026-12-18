import type { Store } from './store.js'
import type { Platform } from '../shared/workbench.js'

const LEDGER_KEY = 'resume-import-ledger'

export interface ChannelImportReceipt {
  platform: Platform
  candidateKey: string
  name: string
  jobId?: string
  resumeId?: string
  importedAt: string
}

export interface LocalFileImportReceipt {
  sha256: string
  jobId: string
  fileName: string
  resumeId?: string
  importedAt: string
}

export interface ResumeImportLedger {
  channel: Record<string, ChannelImportReceipt>
  files: Record<string, LocalFileImportReceipt>
}

const emptyLedger = (): ResumeImportLedger => ({ channel: {}, files: {} })
const channelEntryId = (platform: Platform, candidateKey: string) => `${platform}:${candidateKey}`
const fileEntryId = (jobId: string, sha256: string) => `${jobId}:${sha256}`

export async function readResumeImportLedger(store: Store): Promise<ResumeImportLedger> {
  const raw = await store.find<Partial<ResumeImportLedger>>(LEDGER_KEY)
  return {
    channel: raw?.channel && typeof raw.channel === 'object' ? { ...raw.channel } : {},
    files: raw?.files && typeof raw.files === 'object' ? { ...raw.files } : {},
  }
}

export async function isChannelCandidateImported(store: Store, platform: Platform, candidateKey: string): Promise<ChannelImportReceipt | undefined> {
  const ledger = await readResumeImportLedger(store)
  return ledger.channel[channelEntryId(platform, candidateKey)]
}

export async function listChannelImportedCandidates(store: Store, platform: Platform): Promise<ChannelImportReceipt[]> {
  const ledger = await readResumeImportLedger(store)
  return Object.values(ledger.channel).filter(entry => entry.platform === platform)
}

export async function recordChannelCandidateImported(
  store: Store,
  entry: Omit<ChannelImportReceipt, 'importedAt'> & { importedAt?: string },
): Promise<void> {
  const ledger = await readResumeImportLedger(store)
  ledger.channel[channelEntryId(entry.platform, entry.candidateKey)] = {
    ...entry,
    importedAt: entry.importedAt ?? new Date().toISOString(),
  }
  await store.put(LEDGER_KEY, ledger)
}

export async function isLocalFileImported(store: Store, jobId: string, sha256: string): Promise<LocalFileImportReceipt | undefined> {
  const ledger = await readResumeImportLedger(store)
  return ledger.files[fileEntryId(jobId, sha256)]
}

export async function recordLocalFileImported(
  store: Store,
  entry: Omit<LocalFileImportReceipt, 'importedAt'> & { importedAt?: string },
): Promise<void> {
  const ledger = await readResumeImportLedger(store)
  ledger.files[fileEntryId(entry.jobId, entry.sha256)] = {
    ...entry,
    importedAt: entry.importedAt ?? new Date().toISOString(),
  }
  await store.put(LEDGER_KEY, ledger)
}

export async function clearResumeImportLedger(store: Store): Promise<void> {
  await store.put(LEDGER_KEY, emptyLedger())
}
