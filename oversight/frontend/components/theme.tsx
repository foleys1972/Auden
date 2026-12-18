'use client'

import { useEffect, useState } from 'react'

const KEY = 'auden-color-scheme'

export type ColorScheme = 'light' | 'dark' | 'auto'

function systemDark() {
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

function resolve(scheme: ColorScheme) {
  return scheme === 'dark' || (scheme === 'auto' && systemDark()) ? 'dark' : 'light'
}

function readScheme(): ColorScheme {
  const saved = localStorage.getItem(KEY)
  return saved === 'light' || saved === 'dark' || saved === 'auto' ? saved : 'auto'
}

export function applyColorScheme(scheme: ColorScheme) {
  document.documentElement.dataset.theme = resolve(scheme)
}

export function useColorScheme() {
  const [scheme, setScheme] = useState<ColorScheme>('auto')
  const [dark, setDark] = useState(() => typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark')

  useEffect(() => {
    const current = readScheme()
    setScheme(current)
    applyColorScheme(current)
    setDark(resolve(current) === 'dark')
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => {
      const next = readScheme()
      applyColorScheme(next)
      setDark(resolve(next) === 'dark')
    }
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  function toggle() {
    const next: ColorScheme = dark ? 'light' : 'dark'
    localStorage.setItem(KEY, next)
    setScheme(next)
    applyColorScheme(next)
    setDark(next === 'dark')
  }

  return { scheme, dark, toggle }
}
