import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { FileSystemPort } from '../../services/ports.js'

export class LocalFileSystemPort implements FileSystemPort {
  private readonly fallbackDir: string

  constructor(defaultScriptsDir?: string) {
    if (defaultScriptsDir !== undefined && defaultScriptsDir.trim().length > 0) {
      this.fallbackDir = defaultScriptsDir
    } else if (process.env.NOEMA_WAKEUP_SCRIPTS_DIR) {
      this.fallbackDir = process.env.NOEMA_WAKEUP_SCRIPTS_DIR
    } else {
      this.fallbackDir = join(homedir(), '.noema-wakeup', 'scripts')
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

  async removeFile(filePath: string): Promise<void> {
    await rm(filePath, { force: true })
  }

  async removeDir(dirPath: string): Promise<void> {
    await rm(dirPath, { recursive: true, force: true })
  }
}
