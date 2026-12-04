import React from 'react'

/*!
 * Lucide UserSearch v1.17.0 — ISC License
 * Copyright (c) 2026 Lucide Icons and Contributors
 *
 * Permission to use, copy, modify, and/or distribute this software for any
 * purpose with or without fee is hereby granted, provided that the above
 * copyright notice and this permission notice appear in all copies.
 *
 * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
 * WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
 * MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
 * ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
 * WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
 * ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
 * OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
 */
export function TalentSearchIcon({ size }: { size: number }) {
  return <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" style={{ display: 'block' }} aria-hidden="true" focusable="false">
    <circle cx="10" cy="7" r="4" />
    <path d="M10.3 15H7a4 4 0 0 0-4 4v2" />
    <circle cx="17" cy="17" r="3" />
    <path d="m21 21-1.9-1.9" />
  </svg>
}

export function AiRecruiterLogo({ size = 24 }: { size?: number }) {
  return <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 28 28" fill="none" className="air-brand-logo" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="air-logo-bg" x1="2" y1="2" x2="26" y2="26" gradientUnits="userSpaceOnUse">
        <stop stopColor="#8B5CF6" />
        <stop offset="1" stopColor="#6D28D9" />
      </linearGradient>
    </defs>
    <rect width="28" height="28" rx="8" fill="url(#air-logo-bg)" />
    <circle cx="12.5" cy="11.5" r="3.2" stroke="#fff" strokeWidth="1.8" />
    <path d="M7.2 20.5c.8-2.8 2.8-4.2 5.3-4.2 1.2 0 2.3.3 3.2.9" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
    <path d="M20 6.5l.9 2.3 2.3.9-2.3.9-.9 2.3-.9-2.3-2.3-.9 2.3-.9.9-2.3Z" fill="#FDE68A" />
    <circle cx="19" cy="18.5" r="2.6" stroke="#fff" strokeWidth="1.7" />
    <path d="M21 20.5l1.8 1.8" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
}
