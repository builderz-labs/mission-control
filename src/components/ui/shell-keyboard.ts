export function composing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229
}

export function hasOpenLayer() {
  return Array.from(document.querySelectorAll(
    'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [aria-haspopup="menu"][aria-expanded="true"], [data-context-menu]'
  )).some(layer => {
    if (layer.closest('[hidden], [aria-hidden="true"], [inert]')) return false
    if (layer.matches('dialog:not([open]), [aria-modal="false"]')) return false
    return getComputedStyle(layer).display !== 'none'
  })
}

export function allowShellShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.repeat || composing(event) || event.altKey || event.shiftKey) return false
  if (event.composedPath().some(target => target instanceof HTMLElement && (
    target.isContentEditable || target.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="searchbox"], [role="menu"]')
  ))) return false
  return !hasOpenLayer()
}
