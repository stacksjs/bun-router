import type { SessionData, SessionStore } from '../types/core'
import { existsSync, mkdirSync } from 'node:fs'
import { access, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface FileSession {
  data: SessionData
  expiresAt: number
}

const VALID_SID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/

/**
 * File-based session store.
 * Persists sessions to disk as JSON files using non-blocking async I/O,
 * atomic renames, strict session ID validation, and restrictive file modes.
 */
export class FileSessionStore implements SessionStore<SessionData> {
  private dir: string
  private cleanupInterval: ReturnType<typeof setInterval> | null = null

  constructor(
    private defaultTtl: number = 86400,
    dir?: string,
  ) {
    this.dir = dir || join(tmpdir(), 'bun-router-sessions')
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    }

    // Cleanup every 10 minutes (unref so it does not prevent graceful exit)
    this.cleanupInterval = setInterval(() => {
      void this.cleanup()
    }, 10 * 60 * 1000)
    this.cleanupInterval.unref?.()
  }

  private filePath(sid: string): string | null {
    if (!sid || !VALID_SID_REGEX.test(sid)) {
      return null
    }
    return join(this.dir, `${sid}.json`)
  }

  async get(sid: string): Promise<SessionData | null> {
    const path = this.filePath(sid)
    if (!path)
      return null

    try {
      const content = await readFile(path, 'utf-8')
      const stored: FileSession = JSON.parse(content)

      if (Date.now() > stored.expiresAt) {
        await unlink(path).catch(() => {})
        return null
      }

      return stored.data
    }
    catch {
      return null
    }
  }

  async set(sid: string, session: SessionData, ttl?: number): Promise<void> {
    const path = this.filePath(sid)
    if (!path) {
      throw new Error('Invalid session ID')
    }

    const stored: FileSession = {
      data: session,
      expiresAt: Date.now() + (ttl ?? this.defaultTtl) * 1000,
    }

    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${path}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      await writeFile(tmpPath, JSON.stringify(stored), { encoding: 'utf-8', mode: 0o600 })
      await rename(tmpPath, path)
    }
    catch (err) {
      await unlink(tmpPath).catch(() => {})
      throw err
    }
  }

  async destroy(sid: string): Promise<void> {
    const path = this.filePath(sid)
    if (!path)
      return

    await unlink(path).catch(() => {})
  }

  async touch(sid: string, session: SessionData, ttl?: number): Promise<void> {
    const path = this.filePath(sid)
    if (!path)
      return

    try {
      await access(path)
    }
    catch {
      return
    }

    await this.set(sid, session, ttl)
  }

  async all(): Promise<Record<string, SessionData>> {
    const result: Record<string, SessionData> = {}
    const now = Date.now()

    try {
      const files = (await readdir(this.dir)).filter(f => f.endsWith('.json'))
      for (const file of files) {
        try {
          const content = await readFile(join(this.dir, file), 'utf-8')
          const stored: FileSession = JSON.parse(content)
          if (now <= stored.expiresAt) {
            const sid = file.slice(0, -5)
            result[sid] = stored.data
          }
        }
        catch { /* skip corrupt session file */ }
      }
    }
    catch { /* ignore directory read errors */ }

    return result
  }

  async length(): Promise<number> {
    try {
      return (await readdir(this.dir)).filter(f => f.endsWith('.json')).length
    }
    catch {
      return 0
    }
  }

  async clear(): Promise<void> {
    try {
      const files = (await readdir(this.dir)).filter(f => f.endsWith('.json'))
      await Promise.all(files.map(file => unlink(join(this.dir, file)).catch(() => {})))
    }
    catch { /* ignore errors */ }
  }

  private async cleanup(): Promise<void> {
    const now = Date.now()
    try {
      const files = (await readdir(this.dir)).filter(f => f.endsWith('.json'))
      for (const file of files) {
        const path = join(this.dir, file)
        try {
          const content = await readFile(path, 'utf-8')
          const stored: FileSession = JSON.parse(content)
          if (now > stored.expiresAt) {
            await unlink(path).catch(() => {})
          }
        }
        catch { /* skip corrupt file without aborting cleanup */ }
      }
    }
    catch { /* ignore errors */ }
  }

  dispose(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
      this.cleanupInterval = null
    }
  }
}
