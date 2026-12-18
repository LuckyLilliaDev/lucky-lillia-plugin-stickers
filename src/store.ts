import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type TagSource = 'manual' | 'ai' | 'filename'

export interface StickerRecord {
  id: string
  /** Relative path under `<storage>/stickers/` when managed, or absolute path for extraDirs */
  file: string
  managed: boolean
  sha256: string
  mime: string
  size: number
  category: string
  name: string
  mood: string
  tags: string[]
  caption: string
  scene: string
  taggedBy: TagSource
  useCount: number
  lastUsedAt: number
  createdAt: number
  updatedAt: number
}

export interface StickerPatch {
  name?: string
  mood?: string
  tags?: string[] | string
  caption?: string
  scene?: string
  category?: string
  taggedBy?: TagSource
}

export interface SearchOptions {
  query?: string
  mood?: string
  category?: string
  untaggedOnly?: boolean
  /** Exclude untagged placeholder items (no mood/caption/scene and taggedBy === 'filename') */
  excludeUntagged?: boolean
  /** Boost mood instead of hard-filtering when query terms are also provided */
  softMood?: boolean
  /** Apply strong recency/usage balancing and random jitter among close matches */
  diversify?: boolean
  /** Sticker IDs to avoid when other matches exist (e.g. recently sent in the same channel) */
  excludeIds?: readonly string[]
  /** Minimum raw relevance score required when query or mood is provided */
  minScore?: number
  limit?: number
}

export interface ScoredSticker {
  item: StickerRecord
  /** Raw query/mood relevance score before cooldown, usage balancing, and jitter */
  relevance: number
  /** Final ranking score */
  score: number
}

interface IndexFile {
  version: number
  items: StickerRecord[]
}

export const MAX_STICKER_BYTES = 20 * 1024 * 1024

const EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
}

export function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return undefined
}

export function normalizeTags(raw: string[] | string | undefined): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，、;；\s]+/)
      : []
  return [...new Set(list.map(t => String(t).trim()).filter(Boolean))].slice(0, 30)
}

function isHashLikeName(stem: string): boolean {
  return /^[a-f0-9]{16,}$/i.test(stem) || /^(?:img|image|sticker|pic|photo|mmexport|qq)[_-]?\d{6,}$/i.test(stem)
}

/** Extracts human-meaningful tags from a filename and optional sub-folder category. */
export function inferFromFilename(filename: string, category = ''): { name: string; tags: string[] } {
  const stem = path.basename(filename, path.extname(filename)).trim()
  const tags: string[] = []
  if (category.trim()) tags.push(category.trim())
  if (stem && !isHashLikeName(stem)) {
    for (const token of stem.split(/[\s_\-.,，、+|/]+/)) {
      const clean = token.trim()
      if (clean && clean.length <= 24 && !/^\d+$/.test(clean)) tags.push(clean)
    }
  }
  const uniqueTags = [...new Set(tags)].slice(0, 15)
  const name = stem && !isHashLikeName(stem) ? stem.slice(0, 40) : (category.trim() ? `${category.trim()}表情` : '未命名表情')
  return { name, tags: uniqueTags }
}

function sanitizeFileStem(name: string, hash: string): string {
  const stem = path.basename(name, path.extname(name))
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 32)
  return stem ? `${stem}-${hash.slice(0, 8)}` : hash.slice(0, 16)
}

export class StickerStore {
  readonly stickersDir: string
  private readonly indexFile: string
  private items: StickerRecord[] = []
  private saving = Promise.resolve()

  constructor(private readonly rootDir: string) {
    this.stickersDir = path.join(rootDir, 'stickers')
    this.indexFile = path.join(rootDir, 'index.json')
  }

  async init(): Promise<void> {
    await mkdir(this.stickersDir, { recursive: true })
    if (!existsSync(this.indexFile)) {
      this.items = []
      return
    }
    try {
      const parsed = JSON.parse(await readFile(this.indexFile, 'utf8')) as Partial<IndexFile>
      if (Array.isArray(parsed?.items)) {
        this.items = parsed.items
          .filter((item): item is StickerRecord => !!item && typeof item === 'object' && typeof item.id === 'string' && typeof item.file === 'string')
          .map(item => ({
            ...item,
            tags: normalizeTags(item.tags),
            mood: typeof item.mood === 'string' ? item.mood.trim() : '',
            name: typeof item.name === 'string' ? item.name.trim() : '',
            caption: typeof item.caption === 'string' ? item.caption.trim() : '',
            scene: typeof item.scene === 'string' ? item.scene.trim() : '',
            category: typeof item.category === 'string' ? item.category.trim() : '',
            taggedBy: item.taggedBy === 'manual' || item.taggedBy === 'ai' ? item.taggedBy : 'filename',
            useCount: typeof item.useCount === 'number' && Number.isFinite(item.useCount) ? item.useCount : 0,
            lastUsedAt: typeof item.lastUsedAt === 'number' && Number.isFinite(item.lastUsedAt) ? item.lastUsedAt : 0,
          }))
      }
    } catch {
      this.items = []
    }
  }

  list(): StickerRecord[] {
    return this.items.map(item => ({ ...item, tags: [...item.tags] }))
  }

  get(id: string): StickerRecord | undefined {
    const found = this.items.find(item => item.id === id.trim())
    return found ? { ...found, tags: [...found.tags] } : undefined
  }

  moods(): string[] {
    const counts = new Map<string, number>()
    for (const item of this.items) {
      if (item.mood) counts.set(item.mood, (counts.get(item.mood) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([mood]) => mood)
  }

  async addBuffer(
    buffer: Buffer,
    originalName: string,
    initial: StickerPatch = {},
  ): Promise<{ record: StickerRecord; duplicate: boolean }> {
    if (!buffer.length) throw new Error('图片内容为空')
    if (buffer.length > MAX_STICKER_BYTES) throw new Error(`图片超过 ${Math.round(MAX_STICKER_BYTES / (1024 * 1024))} MB 上限`)
    const mime = sniffImageMime(buffer)
    if (!mime) throw new Error('仅支持 PNG / JPG / GIF / WebP 格式图片')

    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const existing = this.items.find(item => item.sha256 === sha256)
    if (existing) {
      return { record: { ...existing, tags: [...existing.tags] }, duplicate: true }
    }

    const ext = MIME_EXT[mime] ?? '.png'
    const category = initial.category?.trim() ?? ''
    const safeCategory = category.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '_').slice(0, 32)
    const inferred = inferFromFilename(originalName, category)
    const finalName = initial.name?.trim() || inferred.name
    const stemSource = finalName && finalName !== '未命名表情' && finalName.toLowerCase() !== 'collected'
      ? finalName
      : originalName
    const fileName = `${sanitizeFileStem(stemSource, sha256)}${ext}`
    const relPath = safeCategory ? `${safeCategory}/${fileName}` : fileName
    const fullPath = path.join(this.stickersDir, relPath)
    await mkdir(path.dirname(fullPath), { recursive: true })
    await writeFile(fullPath, buffer)

    const explicitTags = normalizeTags(initial.tags)
    const hasManualInput = !!(initial.name?.trim() || initial.mood?.trim() || explicitTags.length || initial.caption?.trim() || initial.scene?.trim())
    const now = Date.now()
    const record: StickerRecord = {
      id: randomBytes(4).toString('hex'),
      file: relPath,
      managed: true,
      sha256,
      mime,
      size: buffer.length,
      category,
      name: finalName,
      mood: initial.mood?.trim() || '',
      tags: explicitTags.length ? explicitTags : inferred.tags,
      caption: initial.caption?.trim() || '',
      scene: initial.scene?.trim() || '',
      taggedBy: initial.taggedBy ?? (hasManualInput ? 'manual' : 'filename'),
      useCount: 0,
      lastUsedAt: 0,
      createdAt: now,
      updatedAt: now,
    }
    this.items.unshift(record)
    await this.save()
    return { record: { ...record, tags: [...record.tags] }, duplicate: false }
  }

  /** Scans `<storage>/stickers/` and optional `extraDirs`, importing newly discovered images without touching existing tags. */
  async scanDirectories(extraDirs: readonly string[] = []): Promise<{ added: number; total: number }> {
    let added = 0
    const knownSha = new Set(this.items.map(item => item.sha256))
    const knownFile = new Set(this.items.map(item => item.managed ? path.resolve(this.stickersDir, item.file) : path.resolve(item.file)))

    const scanOne = async (baseDir: string, managed: boolean, currentDir = baseDir, depth = 0) => {
      if (depth > 4) return
      let entries
      try {
        entries = await readdir(currentDir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const full = path.join(currentDir, entry.name)
        if (entry.isDirectory()) {
          await scanOne(baseDir, managed, full, depth + 1)
          continue
        }
        if (!entry.isFile()) continue
        const ext = path.extname(entry.name).toLowerCase()
        if (!EXT_MIME[ext]) continue
        const absFull = path.resolve(full)
        if (knownFile.has(absFull)) continue

        try {
          const st = await stat(absFull)
          if (!st.size || st.size > MAX_STICKER_BYTES) continue
          const buf = await readFile(absFull)
          const mime = sniffImageMime(buf)
          if (!mime) continue
          const sha256 = createHash('sha256').update(buf).digest('hex')
          if (knownSha.has(sha256)) continue

          const relToBase = path.relative(baseDir, absFull).split(path.sep).join('/')
          const relDir = path.dirname(relToBase)
          const category = relDir && relDir !== '.' ? relDir.split('/')[0] : ''
          const inferred = inferFromFilename(entry.name, category)
          const now = Date.now()
          const record: StickerRecord = {
            id: randomBytes(4).toString('hex'),
            file: managed ? relToBase : absFull,
            managed,
            sha256,
            mime,
            size: buf.length,
            category,
            name: inferred.name,
            mood: '',
            tags: inferred.tags,
            caption: '',
            scene: '',
            taggedBy: 'filename',
            useCount: 0,
            lastUsedAt: 0,
            createdAt: now,
            updatedAt: now,
          }
          this.items.unshift(record)
          knownSha.add(sha256)
          knownFile.add(absFull)
          added++
        } catch {
          // Skip unreadable files
        }
      }
    }

    await scanOne(this.stickersDir, true)
    for (const dir of extraDirs) {
      if (dir && existsSync(dir)) {
        await scanOne(path.resolve(dir), false)
      }
    }
    if (added > 0) await this.save()
    return { added, total: this.items.length }
  }

  private async syncManagedFilename(target: StickerRecord): Promise<void> {
    if (!target.managed) return
    const cleanName = target.name.trim()
    if (!cleanName || cleanName === '未命名表情' || cleanName.toLowerCase() === 'collected') return
    const oldFull = this.resolveFilePath(target)
    if (!oldFull || !existsSync(oldFull)) return

    const ext = MIME_EXT[target.mime] || path.extname(target.file) || '.png'
    const safeCategory = target.category.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '_').slice(0, 32)
    const fileName = `${sanitizeFileStem(cleanName, target.sha256)}${ext}`
    const nextRel = safeCategory ? `${safeCategory}/${fileName}` : fileName
    if (nextRel === target.file) return

    const root = path.resolve(this.stickersDir)
    const nextFull = path.resolve(root, nextRel)
    const relCheck = path.relative(root, nextFull)
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return
    if (nextFull === oldFull) {
      target.file = nextRel
      return
    }
    if (existsSync(nextFull)) return
    try {
      await mkdir(path.dirname(nextFull), { recursive: true })
      await rename(oldFull, nextFull)
      target.file = nextRel
    } catch {
      // Keep original filename if filesystem rename fails (e.g. locked file)
    }
  }

  async update(id: string, patch: StickerPatch): Promise<StickerRecord | undefined> {
    const target = this.items.find(item => item.id === id.trim())
    if (!target) return undefined
    const nameOrCategoryChanged = patch.name !== undefined || patch.category !== undefined
    if (patch.name !== undefined) target.name = patch.name.trim().slice(0, 60)
    if (patch.mood !== undefined) target.mood = patch.mood.trim().slice(0, 24)
    if (patch.tags !== undefined) target.tags = normalizeTags(patch.tags)
    if (patch.caption !== undefined) target.caption = patch.caption.trim().slice(0, 200)
    if (patch.scene !== undefined) target.scene = patch.scene.trim().slice(0, 240)
    if (patch.category !== undefined) target.category = patch.category.trim().slice(0, 40)
    target.taggedBy = patch.taggedBy ?? 'manual'
    if (nameOrCategoryChanged) {
      await this.syncManagedFilename(target)
    }
    target.updatedAt = Date.now()
    await this.save()
    return { ...target, tags: [...target.tags] }
  }

  async markUsed(id: string): Promise<void> {
    const target = this.items.find(item => item.id === id)
    if (!target) return
    target.useCount += 1
    target.lastUsedAt = Date.now()
    await this.save()
  }

  async remove(id: string): Promise<boolean> {
    const idx = this.items.findIndex(item => item.id === id.trim())
    if (idx < 0) return false
    const [removed] = this.items.splice(idx, 1)
    if (removed.managed) {
      const full = this.resolveFilePath(removed)
      if (full) await rm(full, { force: true }).catch(() => {})
    }
    await this.save()
    return true
  }

  resolveFilePath(record: StickerRecord): string | undefined {
    if (record.managed) {
      const root = path.resolve(this.stickersDir)
      const full = path.resolve(root, record.file)
      const rel = path.relative(root, full)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined
      return full
    }
    return path.resolve(record.file)
  }

  async readBytes(id: string): Promise<{ record: StickerRecord; buffer: Buffer; mime: string } | undefined> {
    const record = this.items.find(item => item.id === id.trim())
    if (!record) return undefined
    const full = this.resolveFilePath(record)
    if (!full) return undefined
    const buffer = await readFile(full)
    const mime = sniffImageMime(buffer) || record.mime || 'image/png'
    return { record: { ...record, tags: [...record.tags] }, buffer, mime }
  }

  search(options: SearchOptions = {}): StickerRecord[] {
    return this.searchScored(options).map(entry => entry.item)
  }

  searchScored(options: SearchOptions = {}): ScoredSticker[] {
    const query = options.query?.trim().toLowerCase() ?? ''
    const mood = options.mood?.trim().toLowerCase() ?? ''
    const category = options.category?.trim().toLowerCase() ?? ''
    const limit = Math.min(200, Math.max(1, options.limit ?? 20))
    const terms = query ? query.split(/[\s,，、]+/).filter(Boolean) : []
    const diversify = !!options.diversify
    const excludeSet = options.excludeIds?.length ? new Set(options.excludeIds) : undefined

    const isUntagged = (item: StickerRecord) =>
      item.taggedBy === 'filename' && !item.mood && !item.caption && !item.scene

    let candidates = this.items
    if (options.untaggedOnly) {
      candidates = candidates.filter(item => item.taggedBy === 'filename' || (!item.mood && !item.tags.length && !item.scene))
    } else if (options.excludeUntagged) {
      const tagged = candidates.filter(item => !isUntagged(item))
      if (tagged.length) candidates = tagged
    }
    if (category) {
      candidates = candidates.filter(item => item.category.toLowerCase() === category)
    }

    const now = Date.now()
    const recencyAndUsagePenalty = (item: StickerRecord): number => {
      let penalty = 0
      if (item.lastUsedAt > 0) {
        const age = now - item.lastUsedAt
        if (age < 600_000) penalty += 40
        else if (age < 3_600_000) penalty += 22
        else if (age < 21_600_000) penalty += 10
      }
      penalty += Math.min(12, item.useCount * 1.5)
      return penalty
    }

    if (!terms.length && !mood) {
      if (!diversify) {
        return candidates.slice(0, limit).map(item => ({
          item: { ...item, tags: [...item.tags] },
          relevance: 0,
          score: 0,
        }))
      }
      let pool = candidates
      if (excludeSet) {
        const filtered = pool.filter(item => !excludeSet.has(item.id))
        if (filtered.length) pool = filtered
      }
      const sampled = pool.map(item => ({
        item: { ...item, tags: [...item.tags] },
        relevance: 0,
        score: -recencyAndUsagePenalty(item) + Math.random() * 20,
      }))
      sampled.sort((a, b) => b.score - a.score)
      return sampled.slice(0, limit)
    }

    const runScoring = (pool: StickerRecord[]): ScoredSticker[] => {
      const scored: ScoredSticker[] = []
      for (const item of pool) {
        let relevance = 0
        const itemMood = item.mood.toLowerCase()
        const itemName = item.name.toLowerCase()
        const itemCaption = item.caption.toLowerCase()
        const itemScene = item.scene.toLowerCase()
        const itemCat = item.category.toLowerCase()
        const itemTags = item.tags.map(t => t.toLowerCase())

        if (mood) {
          if (itemMood === mood) relevance += 20
          else if (itemMood.includes(mood) || itemTags.some(t => t.includes(mood))) relevance += 10
          else if (itemScene.includes(mood) || itemName.includes(mood)) relevance += 4
          else if (!options.softMood || !terms.length) continue
        }

        if (terms.length) {
          let termHits = 0
          for (const term of terms) {
            let hit = 0
            if (itemTags.some(t => t === term)) hit += 15
            else if (itemTags.some(t => t.includes(term) || (t.length >= 2 && term.includes(t)))) hit += 9
            if (itemMood && (itemMood === term || itemMood.includes(term))) hit += 12
            if (itemName.includes(term)) hit += 10
            if (itemCaption.includes(term)) hit += 9
            if (itemScene.includes(term)) hit += 7
            if (itemCat && itemCat.includes(term)) hit += 6
            if (hit > 0) {
              // Single-character terms (e.g. "哦", "呆", "猫") are noisy; halve their weight when multi-char terms exist
              const weight = term.length === 1 ? 0.5 : 1
              termHits++
              relevance += hit * weight
            }
          }
          if (termHits === 0) continue
          if (terms.length >= 2 && termHits >= 2) relevance += termHits * 6
          if (termHits === terms.length) relevance += 8
        }

        if (options.minScore !== undefined && relevance < options.minScore) continue

        let score = relevance
        if (diversify) {
          score -= recencyAndUsagePenalty(item)
          score += Math.random() * 10
        } else if (item.lastUsedAt > 0 && now - item.lastUsedAt < 600_000) {
          score -= 3
        }
        scored.push({ item: { ...item, tags: [...item.tags] }, relevance, score })
      }
      if (diversify) {
        scored.sort((a, b) => b.score - a.score)
      } else {
        scored.sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
      }
      return scored.slice(0, limit)
    }

    if (excludeSet) {
      const preferred = candidates.filter(item => !excludeSet.has(item.id))
      if (preferred.length) {
        const result = runScoring(preferred)
        if (result.length) return result
      }
    }
    return runScoring(candidates)
  }

  private async save(): Promise<void> {
    const payload: IndexFile = { version: 1, items: this.items }
    const data = JSON.stringify(payload, null, 2)
    this.saving = this.saving.then(() => writeFile(this.indexFile, data, 'utf8')).catch(() => {})
    await this.saving
  }
}
