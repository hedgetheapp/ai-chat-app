const eventName = "t25:proposal-arrived";
const seen = new Set<string>();
export function announce(proposal_id: string, conversation_id: string) {
  const key = conversation_id + ":" + proposal_id;
  if (seen.has(key)) return;
  seen.add(key);
  const detail = { proposal_id, conversation_id, at: Date.now() };
  try {
    sessionStorage.setItem(eventName, JSON.stringify(detail));
  } catch {
    /* in-memory event still applies */
  }
  window.dispatchEvent(new CustomEvent(eventName, { detail }));
}
export function listen(notify: () => void) {
  window.addEventListener(eventName, notify);
  return () => window.removeEventListener(eventName, notify);
}
