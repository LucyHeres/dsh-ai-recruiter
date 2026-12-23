import React, { useEffect, useState } from 'react'
import type { FastModel, FastModelCatalog, ModelCatalogEntry } from '../../shared/sourcing-settings.js'
import type { SourcingPosition } from '../../shared/sourcing.js'
import { SelectMenu } from '../components/select-menu.js'

const same = (a?: FastModel | null, b?: FastModel | null) => a?.provider === b?.provider && a?.model === b?.model

export function FastModelPicker({ rpc, position, mode = 'fast', disabled, saving, onSave }: {
  rpc: <T>(method: string, request?: unknown, signal?: AbortSignal) => Promise<T>
  position: SourcingPosition; mode?: 'fast' | 'deep'; disabled: boolean; saving: boolean; onSave: (model: FastModel | null) => Promise<void>
}) {
  const [catalog, setCatalog] = useState<FastModelCatalog>()
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  useEffect(() => {
    const abort = new AbortController()
    setCatalog(undefined); setError('')
    void rpc<FastModelCatalog>('sourcingAssessmentModels', {}, abort.signal).then(value => {
      if (!abort.signal.aborted) setCatalog(value ?? { choices: [], partial: true })
    }).catch(() => { if (!abort.signal.aborted) setCatalog({ choices: [], partial: true }) })
    return () => abort.abort()
  }, [rpc, revision])
  const saved = position.settings?.fastModel
  const defaultModel = catalog?.current
  const info = position.assessmentModelInfo
  const choices = catalog?.choices ?? []
  const baseEntries: ModelCatalogEntry[] = catalog?.allModels?.length
    ? catalog.allModels
    : choices.map(c => ({ provider: c.provider, providerName: c.providerName, model: c.model, name: c.name, supportsFast: true, effort: c.effort, recommended: c.recommended }))
  // 模型目录只用于展示。检测结果不完整或模型下线时仍保留职位设置。
  const current = mode === 'deep' ? defaultModel : saved ?? defaultModel
  const currentEntry = current && baseEntries.find(e => same(e, current))
  const missing = mode === 'fast' && !!saved && !!catalog && !currentEntry && !same(saved, defaultModel)
  const currentFast = currentEntry?.supportsFast ?? (same(current, defaultModel)
    ? defaultModel?.effort ? ['off', 'none'].includes(defaultModel.effort) : info?.supportsThinkingOff
    : undefined)
  const entries: ModelCatalogEntry[] = current && !currentEntry
    ? [...baseEntries, { ...current, name: current.model, providerName: current.provider, supportsFast: currentFast === true }]
    : baseEntries
  const save = (route: FastModel | null) => {
    setError('')
    void onSave(route).catch(e => setError(e.message || '保存失败，请重试'))
  }
  const locked = disabled || saving
  const modelName = currentEntry?.name || current?.model || info?.model || '薪灵默认模型'
  const showWarn = mode === 'fast' && !!catalog && (missing || currentFast === false)
  const statusText = saving ? '正在保存…'
    : !catalog ? '正在读取模型列表…'
    : mode === 'deep' ? `深度思考使用默认评分模型：${modelName}`
    : missing ? '未检测到已选模型，已保留原设置。请重新检测或手动选择。'
    : currentFast === false ? '当前模型不支持快速模式，可手动选择其他模型。'
    : saved ? '仅用于本职位快速评分' : '跟随默认评分模型'
  const options = entries.map((e, i) => {
    const supportTag = missing && same(e, saved) ? '未检测到' : e.supportsFast ? '支持快速' : '不支持快速'
    const label = e.name
    return { value: String(i), label, description: [supportTag, e.providerName || e.provider, e.recommended && '推荐'].filter(Boolean).join(' · ') }
  })
  const selectedIndex = current ? entries.findIndex(e => same(e, current)) : -1
  const currentValue = selectedIndex >= 0 ? String(selectedIndex) : ''
  return <div className="air-star-tier-hint air-fast-model">
    <div className="air-fast-model-line">
      <b>评分模型</b>
      {mode === 'fast' && saved && <button type="button" disabled={locked} onClick={() => save(null)}>恢复默认</button>}
      <button type="button" className="is-subtle" disabled={locked || !catalog} onClick={() => setRevision(v => v + 1)}>重新检测</button>
    </div>
    {mode === 'fast' && catalog && entries.length > 0 && (
      <div className="air-fast-model-select">
        <SelectMenu
          id="air-fast-model-choice"
          label="评分模型"
          disabled={locked}
          searchable={entries.length > 5}
          searchPlaceholder="搜索模型或服务商"
          value={currentValue}
          options={options}
          onChange={value => {
            if (locked || !value) return
            const picked = entries[Number(value)]
            if (!picked || same(picked, current)) return
            if (picked.supportsFast) save({ provider: picked.provider, model: picked.model })
            else setError(`${picked.name} 暂不支持快速模式，请选择标注「支持快速」的模型`)
          }}
        />
      </div>
    )}
    <div role="status" className={`air-fast-model-status${showWarn ? ' is-warn' : ''}`}>
      {statusText}
    </div>
    {catalog?.partial && <div className="air-fast-model-meta">部分模型列表读取超时，可点「重新检测」重试。</div>}
    {error && <div role="alert" className="air-fast-model-status is-warn">{error}</div>}
  </div>
}
