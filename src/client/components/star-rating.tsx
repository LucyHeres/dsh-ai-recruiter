import React from 'react'

const STAR_PATH = 'M10 1.6l2.58 5.23 5.77.84-4.18 4.07.99 5.75L10 14.77l-5.16 2.72.99-5.75L1.65 7.67l5.77-.84L10 1.6z'
let clipSeq = 0

/** 5-star visual rating (supports 0.5 half-star increments) in warm amber gold. */
export function StarIcons({ stars, size = 12, className = '' }: { stars: number; size?: number; className?: string }) {
  const clamped = Math.max(0, Math.min(5, Number.isFinite(stars) ? stars : 0))
  return (
    <span className={`air-stars${className ? ` ${className}` : ''}`} aria-hidden="true">
      {[1, 2, 3, 4, 5].map(index => {
        const diff = clamped - (index - 1)
        if (diff >= 0.85) {
          return (
            <svg key={index} className="air-star-svg" width={size} height={size} viewBox="0 0 20 20">
              <path fill="var(--air-star-fill, #f59e0b)" d={STAR_PATH} />
            </svg>
          )
        }
        if (diff >= 0.35) {
          const clipId = `air-star-half-${++clipSeq}`
          return (
            <svg key={index} className="air-star-svg" width={size} height={size} viewBox="0 0 20 20">
              <defs><clipPath id={clipId}><rect x="0" y="0" width="10" height="20" /></clipPath></defs>
              <path fill="var(--air-star-empty, #e2e6ee)" d={STAR_PATH} />
              <path fill="var(--air-star-fill, #f59e0b)" clipPath={`url(#${clipId})`} d={STAR_PATH} />
            </svg>
          )
        }
        return (
          <svg key={index} className="air-star-svg" width={size} height={size} viewBox="0 0 20 20">
            <path fill="var(--air-star-empty, #e2e6ee)" d={STAR_PATH} />
          </svg>
        )
      })}
    </span>
  )
}

export function renderStarIcons(stars: number, size = 12, className = '') {
  return StarIcons({ stars, size, className })
}

export function renderStarPill(stars: number, options: { size?: number; suffix?: string; tone?: 'high' | 'mid' | 'low' } = {}) {
  return StarPill({ stars, ...options })
}

export function StarPill({ stars, size = 12, suffix = '', tone }: { stars: number; size?: number; suffix?: string; tone?: 'high' | 'mid' | 'low' }) {
  const resolved = tone ?? (stars >= 4.5 ? 'high' : stars >= 3.5 ? 'mid' : 'low')
  return (
    <span className={`air-star-pill is-${resolved}`} aria-label={`${stars.toFixed(1)}星`}>
      <StarIcons stars={stars} size={size} />
      <span className="air-star-value">{stars.toFixed(1)}{suffix}</span>
    </span>
  )
}
