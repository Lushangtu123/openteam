// Finds buttons and other controls drawn over text: a line of text, or the text typed in a box, that
// a control covers. Run in the page (its source is sent to Runtime.evaluate); only what is really on
// screen counts: the control must be the topmost element at the covered spot, nothing opaque may lie
// between it and the text (text behind a window that is open is background, not covered by the
// window's buttons), and text clipped away by a scrolling or overflow-hidden box is not seen.
export function findCoveredText() {
  const CONTROLS = 'button, [role="switch"], [role="button"], [role="tab"], [role="menuitem"], [role="checkbox"], select, a[href], summary, input[type="checkbox"], input[type="radio"]'
  const MIN = 3
  const shown = element => {
    for (let item = element; item; item = item.parentElement) {
      const style = getComputedStyle(item)
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false
    }
    return true
  }
  const describe = element => {
    const id = element.id ? `#${element.id}` : ''
    const classes = typeof element.className === 'string' && element.className.trim() ? '.' + element.className.trim().split(/\s+/).slice(0, 2).join('.') : ''
    const label = (element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24)
    return `${element.tagName.toLowerCase()}${id}${classes}${label ? ` "${label}"` : ''}`
  }
  // Outside a box that hides what overflows it (or scrolls), the text is not seen.
  const clippedAt = (element, x, y) => {
    for (let item = element.parentElement; item && item !== document.documentElement; item = item.parentElement) {
      const style = getComputedStyle(item)
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
      const box = item.getBoundingClientRect()
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) return true
    }
    return false
  }
  const opaque = element => {
    const style = getComputedStyle(element)
    const alpha = style.backgroundColor.match(/rgba?\(([^)]+)\)/)?.[1].split(/[ ,/]+/).filter(Boolean)[3]
    const filled = style.backgroundColor !== 'transparent' && (alpha === undefined ? true : parseFloat(alpha) > 0.5)
    return filled || style.backgroundImage !== 'none' || style.backdropFilter !== 'none'
  }
  // The control is on top at that spot, and only the control hides the text there.
  const coversAt = (control, textOwner, x, y) => {
    const stack = document.elementsFromPoint(x, y)
    if (!stack.length || !control.contains(stack[0])) return false
    const below = stack.findIndex(element => element === textOwner || textOwner.contains(element))
    if (below < 0) return false
    return !stack.slice(0, below).some(element => !control.contains(element) && !element.contains(textOwner) && opaque(element))
  }
  const controls = [...document.querySelectorAll(CONTROLS)].filter(control => {
    const box = control.getBoundingClientRect()
    return box.width > 0 && box.height > 0 && shown(control)
  })
  const found = []
  const covered = (textOwner, lines, text, inside) => {
    for (const control of controls) {
      if (inside(control)) continue
      const box = control.getBoundingClientRect()
      for (const line of lines) {
        const left = Math.max(box.left, line.left)
        const right = Math.min(box.right, line.right)
        const top = Math.max(box.top, line.top)
        const bottom = Math.min(box.bottom, line.bottom)
        if (right - left < MIN || bottom - top < MIN) continue
        const x = (left + right) / 2
        const y = (top + bottom) / 2
        if (!coversAt(control, textOwner, x, y) || clippedAt(textOwner, x, y)) continue
        found.push({ control: describe(control), text: text.trim().replace(/\s+/g, ' ').slice(0, 40), where: describe(textOwner), overlap: `${Math.round(right - left)}x${Math.round(bottom - top)}` })
        break
      }
    }
  }
  // Lines of text on the page.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: node => node.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT })
  const range = document.createRange()
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const owner = node.parentElement
    if (!owner || owner.closest('script, style, template, noscript, svg') || !shown(owner)) continue
    range.selectNodeContents(node)
    const lines = [...range.getClientRects()].filter(line => line.width > 1 && line.height > 1)
    if (lines.length) covered(owner, lines, node.textContent, control => control.contains(node))
  }
  // Text typed in a box: the box's content area, where the text runs.
  for (const field of document.querySelectorAll('textarea, input:not([type]), input[type="text"], input[type="search"], input[type="url"], [contenteditable="true"]')) {
    const value = 'value' in field ? field.value : field.textContent
    if (!value?.trim() || !shown(field)) continue
    const box = field.getBoundingClientRect()
    const style = getComputedStyle(field)
    const content = {
      left: box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
      right: box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
      top: box.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop),
      bottom: box.bottom - parseFloat(style.borderBottomWidth) - parseFloat(style.paddingBottom),
    }
    covered(field, [content], value, control => field.contains(control))
  }
  return found
}
