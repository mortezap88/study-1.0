export function scrollDebug(tag: string, data: Record<string, unknown> = {}) {
  try {
    const key = '__talk_scroll_debug';
    const raw = localStorage.getItem(key);
    const arr = raw ? (JSON.parse(raw) as unknown[]) : [];
    arr.push({ t: Date.now(), tag, ...data });
    localStorage.setItem(key, JSON.stringify(arr.slice(-400)));
  } catch {
    // ignore
  }
}
