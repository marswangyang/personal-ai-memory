import { useEffect, useState } from 'react'
import { progressKeys, readProgress } from './onboarding-progress'

export function advanceOnboarding(step: number, dismiss = false) {
  return chrome.runtime.sendMessage({ type: 'ADVANCE_ONBOARDING', step, dismiss })
}

export function useOnboardingProgress() {
  const [progress, setProgress] = useState<ReturnType<typeof readProgress> | null>(null)
  useEffect(() => {
    let revision = 0
    const refresh = () => {
      const current = ++revision
      chrome.storage.local.get(progressKeys, (stored) => {
        if (revision === current) setProgress(readProgress(stored))
      })
    }
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && progressKeys.some(key => key in changes)) refresh()
    }
    chrome.storage.onChanged.addListener(changed)
    refresh()
    return () => {
      ++revision
      chrome.storage.onChanged.removeListener(changed)
    }
  }, [])

  const step = progress?.step
  const ready = step === 2 && progress?.memorySaved || step === 3 && progress?.recallUsed
  useEffect(() => {
    if (!ready || !step) return
    const timer = setTimeout(() => void advanceOnboarding(step), 1200)
    return () => clearTimeout(timer)
  }, [ready, step])
  return progress
}
