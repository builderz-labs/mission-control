// Notify other tabs without storing identity or credential data.
export function announceSessionChange() {
  try {
    localStorage.removeItem('mc-active-tenant')
    localStorage.removeItem('mc-active-project')
    localStorage.setItem('mc-session-change', String(Date.now()))
  } catch { /* Storage is optional. The visible-session check remains active. */ }
}
