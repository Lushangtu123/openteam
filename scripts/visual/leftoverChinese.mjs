// Finds Chinese left in the English interface: text on screen and the labels a screen reader or a
// tooltip shows (aria-label, title, placeholder, data-tooltip). Run in the page (its source is sent to
// Runtime.evaluate). What the user wrote or named is not interface text: the test groups are set up
// in Chinese, so their names, members, messages and notes stay Chinese. `content` lists where those
// are drawn, and `names` the groups' and members' names, which are taken out of a text (with an
// avatar's first character) before it is checked.
export function findLeftoverChinese(content, names) {
  const HAN = /\p{Script=Han}/u
  const LABELS = ['aria-label', 'title', 'placeholder', 'data-tooltip']
  const shown = element => {
    for (let item = element; item; item = item.parentElement) {
      const style = getComputedStyle(item)
      if (style.display === 'none' || style.visibility === 'hidden') return false
    }
    return true
  }
  const describe = element => {
    const id = element.id ? `#${element.id}` : ''
    const classes = typeof element.className === 'string' && element.className.trim() ? '.' + element.className.trim().split(/\s+/).slice(0, 2).join('.') : ''
    const place = element.id ? '' : element.parentElement?.closest('[id]')
    return `${element.tagName.toLowerCase()}${id}${classes}${place ? ` in #${place.id}` : ''}`
  }
  const isContent = element => Boolean(element.closest(content))
  const byLength = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length)
  const initials = new Set(byLength.map(name => [...name][0]))
  const interfaceText = text => {
    let rest = text.trim()
    if (initials.has(rest)) return ''
    for (const name of byLength) rest = rest.split(name).join('')
    return HAN.test(rest) ? text : ''
  }
  const found = []
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: node => HAN.test(node.textContent) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const owner = node.parentElement
    if (!owner || owner.closest('script, style, template, noscript') || isContent(owner) || !shown(owner) || !interfaceText(node.textContent)) continue
    found.push({ kind: 'text', text: node.textContent.trim().replace(/\s+/g, ' ').slice(0, 60), where: describe(owner) })
  }
  for (const element of document.body.querySelectorAll(LABELS.map(name => `[${name}]`).join(', '))) {
    if (isContent(element) || !shown(element)) continue
    for (const name of LABELS) {
      const value = element.getAttribute(name)
      if (value && interfaceText(value)) found.push({ kind: name, text: value.trim().replace(/\s+/g, ' ').slice(0, 60), where: describe(element) })
    }
  }
  return found
}
