// The active flags also drive capture notifications and the Recall highlight.
export const progressKeys = [
  'onboarding_step2_active', 'onboarding_step3_active', 'onboarding_completed',
  'onboarding_first_memory_saved', 'onboarding_first_recall_used', 'onboarding_overlay_dismissed',
]

export function readProgress(stored: Record<string, unknown>) {
  const step = stored.onboarding_completed ? 4 as const :
    stored.onboarding_step3_active ? 3 as const :
    stored.onboarding_step2_active ? 2 as const : 1 as const
  return {
    step,
    memorySaved: !!stored.onboarding_first_memory_saved,
    recallUsed: !!stored.onboarding_first_recall_used,
    dismissed: !!stored.onboarding_overlay_dismissed,
  }
}
