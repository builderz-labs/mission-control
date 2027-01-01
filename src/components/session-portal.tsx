'use client'

import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

// Escape panel clipping, but stay within the same hidden/inert session boundary.
export const SessionPortalTarget = createContext<HTMLElement | null | undefined>(undefined)

export function SessionPortal({ children }: { children: ReactNode }) {
  const target = useContext(SessionPortalTarget)
  if (target === null || typeof document === 'undefined') return null
  return createPortal(children, target ?? document.body)
}
