/**
 * Bringing a stretch of text into view. `scrollIntoView` works on elements, and
 * the element around a match can be far taller than the screen.
 */

/** How far to scroll `viewport` down to bring `target` to its middle, as far as it can go. */
export function distanceToCentre(viewport: HTMLElement, target: { top: number; height: number }) {
  const centred =
    target.top +
    target.height / 2 -
    (viewport.getBoundingClientRect().top + viewport.clientHeight / 2)
  const room = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop
  return Math.max(-viewport.scrollTop, Math.min(centred, room))
}

/**
 * Scroll the boxes between `match` and `viewport` that hide it (a long code
 * block, a wide table), each only when it does.
 */
export function revealInBoxes(match: Range, viewport: HTMLElement): void {
  let box = match.startContainer.parentElement
  for (; box && box !== viewport; box = box.parentElement) {
    const scrollsDown = box.scrollHeight > box.clientHeight
    const scrollsAcross = box.scrollWidth > box.clientWidth
    if (!scrollsDown && !scrollsAcross) continue
    const { overflowX, overflowY } = getComputedStyle(box)
    const seen = box.getBoundingClientRect()
    const at = match.getBoundingClientRect()
    if (scrollsDown && /auto|scroll/.test(overflowY)) {
      if (at.top < seen.top || at.bottom > seen.top + box.clientHeight) {
        box.scrollTop += distanceToCentre(box, at)
      }
    }
    if (scrollsAcross && /auto|scroll/.test(overflowX)) {
      if (at.left < seen.left || at.right > seen.left + box.clientWidth) {
        box.scrollLeft += at.left + at.width / 2 - (seen.left + box.clientWidth / 2)
      }
    }
  }
}
