// Each content script has its own isolated bundle. The Navigation API also
// observes SPA navigations that leave and return between two capture events.
let path = location.pathname
let startedAt = performance.timeOrigin

export function conversationVisitStartedAt(): number {
  if (path !== location.pathname) {
    path = location.pathname
    startedAt = Date.now()
  }
  return startedAt
}

(window as Window & { navigation?: EventTarget }).navigation?.addEventListener(
  'currententrychange', conversationVisitStartedAt,
)
