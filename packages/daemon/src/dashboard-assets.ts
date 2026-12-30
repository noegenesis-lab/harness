import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

export interface StaticAsset {
  readonly contentType: string
  readonly body: Buffer
}

/**
 * Resolve the bundled `packages/daemon/public` directory from either `src/` or `dist/`.
 */
export function resolveDefaultPublicDir(): string {
  const here = fileURLToPath(new URL('.', import.meta.url))
  const candidate = resolve(here, '..', 'public')
  return existsSync(candidate) ? candidate : resolve(here, '..', '..', 'public')
}

/**
 * Safely resolve and read a static dashboard asset strictly contained within `publicDir`.
 * Returns `undefined` for missing files, disallowed extensions, or path traversal attempts.
 */
export async function loadDashboardAsset(
  publicDir: string,
  requestPath: string,
): Promise<StaticAsset | undefined> {
  if (requestPath.includes('\0')) return undefined

  let decoded: string
  try {
    decoded = decodeURIComponent(requestPath)
  } catch {
    return undefined
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return undefined

  const normalizedRel =
    decoded === '/' || decoded === ''
      ? 'index.html'
      : decoded.startsWith('/dashboard/')
        ? decoded.slice('/dashboard/'.length)
        : undefined
  if (normalizedRel === undefined || normalizedRel.length === 0) return undefined

  const base = resolve(publicDir)
  const target = resolve(join(base, normalizedRel))
  const rel = relative(base, target)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) return undefined

  const ext = extname(target).toLowerCase()
  const contentType = CONTENT_TYPES[ext]
  if (contentType === undefined) return undefined

  try {
    const body = await readFile(target)
    return { contentType, body }
  } catch {
    return undefined
  }
}
