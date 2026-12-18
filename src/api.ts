import type { Context } from '@luckylillia-dev/plugin-sdk'
import { hasAiService, suggestStickerTags } from './autotag.js'
import type { Config } from './config.js'
import type { StickerPatch, StickerRecord, StickerStore } from './store.js'

const ok = (data: unknown) => Response.json({ success: true, data })
const bad = (message: string, status = 400) => Response.json({ success: false, message }, { status })

function decodeId(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw).trim() || undefined
  } catch {
    return undefined
  }
}

export function createStickersApiHandler(
  ctx: Context,
  store: StickerStore,
  state: { current: Config },
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const pathname = url.pathname
    const method = request.method.toUpperCase()

    // GET /api/stickers/list?q=&mood=&untagged=1
    if (pathname === '/api/stickers/list' && method === 'GET') {
      const q = url.searchParams.get('q') ?? undefined
      const mood = url.searchParams.get('mood') ?? undefined
      const untaggedOnly = url.searchParams.get('untagged') === '1'
      const all = store.list()
      const untaggedCount = all.filter(item => item.taggedBy === 'filename' || (!item.mood && !item.tags.length && !item.scene)).length
      const items = store.search({ query: q, mood, untaggedOnly, limit: 200 })
      return ok({
        items,
        moods: store.moods(),
        total: all.length,
        untaggedCount,
        hasAi: hasAiService(ctx),
        stickersDir: store.stickersDir,
      })
    }

    // GET /api/stickers/file/:id
    if (pathname.startsWith('/api/stickers/file/') && method === 'GET') {
      const id = decodeId(pathname.slice('/api/stickers/file/'.length))
      if (!id) return bad('missing id', 400)
      try {
        const loaded = await store.readBytes(id)
        if (!loaded) return bad('sticker not found', 404)
        return new Response(new Uint8Array(loaded.buffer), {
          status: 200,
          headers: {
            'Content-Type': loaded.mime,
            'Cache-Control': 'private, max-age=86400',
          },
        })
      } catch {
        return bad('sticker file missing', 404)
      }
    }

    // POST /api/stickers/upload (multipart/form-data or JSON base64)
    if (pathname === '/api/stickers/upload' && method === 'POST') {
      const contentType = request.headers.get('content-type') ?? ''
      const added: StickerRecord[] = []
      let duplicates = 0
      const errors: string[] = []

      const maybeAutoTag = async (record: StickerRecord, buffer: Buffer, mime: string): Promise<StickerRecord> => {
        if (!state.current.autoTagOnAdd || !hasAiService(ctx)) return record
        try {
          const suggested = await suggestStickerTags(ctx, buffer, mime, state.current.aiModel)
          const updated = await store.update(record.id, { ...suggested, taggedBy: 'ai' })
          return updated ?? record
        } catch {
          return record
        }
      }

      if (contentType.includes('multipart/form-data')) {
        const form = await request.formData()
        const category = typeof form.get('category') === 'string' ? String(form.get('category')).trim() : ''
        const mood = typeof form.get('mood') === 'string' ? String(form.get('mood')).trim() : ''
        const tags = typeof form.get('tags') === 'string' ? String(form.get('tags')).trim() : ''
        const files = form.getAll('files')
        if (!files.length) {
          const single = form.get('file')
          if (single) files.push(single)
        }
        if (!files.length) return bad('请选择至少一张图片')
        for (const item of files) {
          if (typeof item === 'string') continue
          try {
            const buf = Buffer.from(await item.arrayBuffer())
            const res = await store.addBuffer(buf, item.name || 'sticker.png', { category, mood, tags })
            if (res.duplicate) {
              duplicates++
            } else {
              added.push(await maybeAutoTag(res.record, buf, res.record.mime))
            }
          } catch (err) {
            errors.push(`${item.name || '文件'}: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
        return ok({ added, duplicates, errors })
      }

      const payload = await request.json().catch(() => undefined) as {
        name?: string
        filename?: string
        dataUrl?: string
        category?: string
        mood?: string
        tags?: string[] | string
        caption?: string
        scene?: string
      } | undefined
      if (!payload?.dataUrl || typeof payload.dataUrl !== 'string') return bad('dataUrl is required')
      const match = /^data:image\/[a-z0-9+.-]+;base64,([\s\S]+)$/i.exec(payload.dataUrl.trim())
      if (!match) return bad('无效的图片 dataUrl')
      try {
        const buf = Buffer.from(match[1], 'base64')
        const res = await store.addBuffer(buf, payload.filename || payload.name || 'sticker.png', {
          name: payload.name,
          category: payload.category,
          mood: payload.mood,
          tags: payload.tags,
          caption: payload.caption,
          scene: payload.scene,
        })
        if (res.duplicate) return ok({ added: [], duplicates: 1, errors: [] })
        const finalRecord = await maybeAutoTag(res.record, buf, res.record.mime)
        return ok({ added: [finalRecord], duplicates: 0, errors: [] })
      } catch (err) {
        return bad(err instanceof Error ? err.message : String(err))
      }
    }

    // PUT /api/stickers/item/:id (manual tagging save)
    if (pathname.startsWith('/api/stickers/item/') && method === 'PUT') {
      const id = decodeId(pathname.slice('/api/stickers/item/'.length))
      if (!id) return bad('missing id')
      const body = await request.json().catch(() => undefined) as StickerPatch | undefined
      if (!body || typeof body !== 'object') return bad('invalid JSON body')
      const updated = await store.update(id, {
        name: body.name,
        mood: body.mood,
        tags: body.tags,
        caption: body.caption,
        scene: body.scene,
        category: body.category,
        taggedBy: 'manual',
      })
      if (!updated) return bad('找不到该表情包', 404)
      return ok({ item: updated })
    }

    // DELETE /api/stickers/item/:id
    if (pathname.startsWith('/api/stickers/item/') && method === 'DELETE') {
      const id = decodeId(pathname.slice('/api/stickers/item/'.length))
      if (!id) return bad('missing id')
      const removed = await store.remove(id)
      if (!removed) return bad('找不到该表情包', 404)
      return ok({ removed: true, id })
    }

    // POST /api/stickers/scan
    if (pathname === '/api/stickers/scan' && method === 'POST') {
      const result = await store.scanDirectories(state.current.extraDirs)
      return ok(result)
    }

    // POST /api/stickers/ai-tag/:id (suggest tags for one sticker; does not overwrite unless apply: true)
    if (pathname.startsWith('/api/stickers/ai-tag/') && method === 'POST') {
      const id = decodeId(pathname.slice('/api/stickers/ai-tag/'.length))
      if (!id) return bad('missing id')
      const body = await request.json().catch(() => ({})) as { apply?: boolean }
      const loaded = await store.readBytes(id).catch(() => undefined)
      if (!loaded) return bad('找不到表情包文件', 404)
      try {
        const suggested = await suggestStickerTags(ctx, loaded.buffer, loaded.mime, state.current.aiModel)
        if (body?.apply) {
          const item = await store.update(id, { ...suggested, taggedBy: 'ai' })
          return ok({ suggested, item })
        }
        return ok({ suggested })
      } catch (err) {
        return bad(err instanceof Error ? err.message : String(err), 502)
      }
    }

    // POST /api/stickers/ai-tag-batch (tags untagged stickers only; never overwrites manual tags)
    if (pathname === '/api/stickers/ai-tag-batch' && method === 'POST') {
      if (!hasAiService(ctx)) return bad('未配置可用的 AI 服务，请先在「AI 服务」添加视觉模型', 400)
      const body = await request.json().catch(() => ({})) as { limit?: number }
      const limit = Math.min(30, Math.max(1, Number(body?.limit) || 10))
      const targets = store.search({ untaggedOnly: true, limit })
      let tagged = 0
      const errors: string[] = []
      for (const item of targets) {
        if (item.taggedBy === 'manual') continue
        try {
          const loaded = await store.readBytes(item.id)
          if (!loaded) continue
          const suggested = await suggestStickerTags(ctx, loaded.buffer, loaded.mime, state.current.aiModel)
          await store.update(item.id, { ...suggested, taggedBy: 'ai' })
          tagged++
        } catch (err) {
          errors.push(`${item.name}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      return ok({ tagged, attempted: targets.length, errors })
    }

    return bad('not found', 404)
  }
}
