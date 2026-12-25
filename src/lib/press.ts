// The second half of a double tap lands on whatever the first one put there: the row that moved up
// under the finger. Such a press isn't meant for it.

const TOO_SOON = 450;
let last = -Infinity;

/** True for a press that comes right after the last one asked about. The keyboard's always count. */
export function doubled(event: MouseEvent): boolean {
  if (event.detail === 0) return false;
  const now = performance.now();
  const soon = now - last < TOO_SOON;
  last = now;
  return soon;
}
