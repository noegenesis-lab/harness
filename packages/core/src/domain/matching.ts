/**
 * Match a ContextEvent `source` against a rule's event-driver pattern.
 * Supports:
 * - `'*'` (matches any source)
 * - trailing wildcard prefix `'qq:*'` (matches `'qq:group:1'`, `'qq:'`, etc.)
 * - exact string match `'qq-main'`
 */
export function matchesEventSource(pattern: string, source: string): boolean {
  if (pattern === '*') return true
  if (pattern.endsWith('*')) {
    const prefix = pattern.slice(0, -1)
    return source.startsWith(prefix)
  }
  return pattern === source
}
