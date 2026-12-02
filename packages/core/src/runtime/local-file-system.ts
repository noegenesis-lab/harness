import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { FileSystemPort } from '../services/ports.js'

export class LocalFileSystemPort implements FileSystemPort {
  private readonly fallbackDir: string

  constructor(defaultScriptsDir?: string) {
    if (defaultScriptsDir !== undefined && defaultScriptsDir.trim().length > 0) {
      this.fallbackDir = defaultScriptsDir
    } else if (process.env.DSH_PROFILE_DIR) {
      this.fallbackDir = join(process.env.DSH_PROFILE_DIR, 'noema-wakeup', 'scripts')
    } else {
      this.fallbackDir = join(homedir(), '.dsh', 'noema-wakeup', 'scripts')
    }
  }

  defaultScriptsDir(): string {
    return this.fallbackDir
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, content, 'utf8')
  }

  async readFile(filePath: string): Promise<string> {
    return readFile(filePath, 'utf8')
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      await access(filePath)
      return true
    } catch {
      return false
    }
  }
}
