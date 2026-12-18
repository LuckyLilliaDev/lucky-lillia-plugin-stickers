import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { h, Schema, type Context, type Http } from '@luckylillia-dev/plugin-sdk'
import { hasAiService, suggestStickerTags } from './autotag.js'
import type { Config } from './config.js'
import { MAX_STICKER_BYTES, normalizeTags, sniffImageMime, type StickerPatch, type StickerRecord, type StickerStore } from './store.js'

interface HarnessSessionLike {
  chat?: string
  workspace?: string
  byOwner?: boolean
  userId?: string
  origin?: {
    botSid?: string
    channelId?: string
  }
  events?: Array<{
    type?: string
    content?: string | Array<{ type?: string; url?: string }>
  }>
  sendMedia?(fragment: h.Fragment): Promise<void>
}

interface HarnessToolContext {
  session?: HarnessSessionLike
  signal: AbortSignal
  progress(text: string): void
}

interface HarnessToolResult {
  content: string
  details?: unknown
  isError?: boolean
}

interface HarnessToolDefinition<A = any> {
  name: string
  description: string
  parameters: Schema<any, A>
  policy?: 'allow' | 'ask' | 'deny'
  readonly?: boolean
  timeout?: number
  needsApproval?(args: A, call: HarnessToolContext): boolean | Promise<boolean>
  preview?(args: A, call: HarnessToolContext): string | Promise<string>
  execute(args: A, call: HarnessToolContext): Promise<HarnessToolResult>
}

interface HarnessToolsService {
  register<A>(tool: HarnessToolDefinition<A>): () => void
}

const RECENT_WINDOW_MS = 30 * 60 * 1000
const CONSECUTIVE_GUARD_MS = 5 * 60 * 1000
const CHANNEL_IMAGE_WINDOW_MS = 10 * 60 * 1000
const MAX_RECENT_PER_CHANNEL = 6
const MAX_IMAGES_PER_CHANNEL = 12

const fail = (content: string): HarnessToolResult => ({ content, isError: true })
const ownerOnly = (_args: unknown, call: HarnessToolContext) => call.session?.byOwner !== true

function formatCandidate(item: StickerRecord, recentlyUsed: boolean): string {
  const parts = [`[${item.id}] ${item.name || '未命名'}`]
  if (item.mood) parts.push(`情绪:${item.mood}`)
  if (item.tags.length) parts.push(`标签:${item.tags.join('/')}`)
  if (item.caption) parts.push(`配字:"${item.caption}"`)
  if (item.scene) parts.push(`场景:${item.scene}`)
  if (item.mime === 'image/gif') parts.push('GIF动图')
  if (recentlyUsed) parts.push('近期发过')
  return `- ${parts.join(' | ')}`
}

function formatRecordDetail(item: StickerRecord): string {
  const lines = [
    `ID: ${item.id}`,
    `名称: ${item.name || '未命名'}`,
    `文件名: ${item.file}`,
    `情绪: ${item.mood || '未设置'}`,
    `标签: ${item.tags.length ? item.tags.join('、') : '无'}`,
  ]
  if (item.caption) lines.push(`配字: ${item.caption}`)
  if (item.scene) lines.push(`适用场景: ${item.scene}`)
  if (item.category) lines.push(`分类: ${item.category}`)
  return lines.join('\n')
}

function parseChatKey(chat?: string): { botSid?: string; channelId?: string } {
  if (!chat) return {}
  const base = chat.includes('#u:') ? chat.slice(0, chat.indexOf('#u:')) : chat
  const slash = base.indexOf('/')
  if (slash < 0) return { botSid: base || undefined }
  return { botSid: base.slice(0, slash) || undefined, channelId: base.slice(slash + 1) || undefined }
}

function channelKeyOf(session?: HarnessSessionLike): string {
  const parsed = parseChatKey(session?.chat)
  const botSid = session?.origin?.botSid || parsed.botSid || ''
  const channelId = session?.origin?.channelId || parsed.channelId || ''
  return `${botSid}/${channelId}`
}

function collectImageUrls(elements: readonly h[]): string[] {
  const out: string[] = []
  const walk = (list: readonly h[]) => {
    for (const el of list) {
      if (el.type === 'img' || el.type === 'image') {
        const src = el.attrs.src ?? el.attrs.url
        if (typeof src === 'string' && src.trim()) out.push(src.trim())
      }
      if (el.children?.length) walk(el.children)
    }
  }
  walk(elements)
  return out
}

function extractSessionImages(session?: HarnessSessionLike): string[] {
  const events = session?.events
  if (!Array.isArray(events)) return []
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type !== 'user' || !Array.isArray(ev.content)) continue
    const urls = ev.content
      .filter(part => part?.type === 'image' && typeof part.url === 'string' && part.url.trim())
      .map(part => part.url!.trim())
    if (urls.length) return urls
  }
  return []
}

async function loadImageFromSource(
  ctx: Context,
  source: string,
  workspace?: string,
  signal?: AbortSignal,
): Promise<{ buffer: Buffer; originalName: string }> {
  const trimmed = source.trim()
  if (trimmed.startsWith('data:')) {
    const match = /^data:image\/([a-z0-9+.-]+);base64,([\s\S]+)$/i.exec(trimmed)
    if (!match) throw new Error('无法解析 data:image Base64 数据')
    const buffer = Buffer.from(match[2], 'base64')
    if (!buffer.length || buffer.length > MAX_STICKER_BYTES) throw new Error('图片为空或超过 20 MB 上限')
    const ext = match[1].toLowerCase().replace('jpeg', 'jpg')
    return { buffer, originalName: `sticker.${ext}` }
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const http = ctx.get('http') as Http | undefined
    const timeoutSignal = AbortSignal.timeout(20_000)
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const init: RequestInit = { signal: combined }
    const resp = http ? await http.fetch(trimmed, init) : await fetch(trimmed, init)
    if (!resp.ok) throw new Error(`下载图片失败（HTTP ${resp.status}）`)
    const buffer = Buffer.from(await resp.arrayBuffer())
    if (!buffer.length || buffer.length > MAX_STICKER_BYTES) throw new Error('图片为空或超过 20 MB 上限')
    let base = 'sticker.png'
    try {
      const parsed = new URL(trimmed)
      const name = path.basename(parsed.pathname)
      if (name && /\.[a-z0-9]{2,5}$/i.test(name)) base = name
    } catch {}
    return { buffer, originalName: base }
  }

  const resolved = path.isAbsolute(trimmed)
    ? trimmed
    : workspace
      ? path.resolve(workspace, trimmed)
      : path.resolve(trimmed)
  const buffer = await readFile(resolved)
  if (!buffer.length || buffer.length > MAX_STICKER_BYTES) throw new Error('图片为空或超过 20 MB 上限')
  return { buffer, originalName: path.basename(resolved) }
}

/**
 * Registers Harness tools: `sticker_search`, `sticker_send`, `sticker_add`, `sticker_update`, `sticker_delete`.
 */
export function registerStickerTools(ctx: Context, store: StickerStore, state: { current: Config }): void {
  // Remember recent inbound images per channel so `sticker_add` can auto-grab an image when `source` is omitted
  const recentChannelImages = new Map<string, Array<{ url: string; userId?: string; at: number }>>()

  ctx.on('bot/session', (session) => {
    if (session.type !== 'message-created' || !session.channelId) return
    const urls: string[] = []
    const quote = session.event?.message?.quote as { content?: string } | undefined
    if (typeof quote?.content === 'string' && quote.content.trim()) {
      urls.push(...collectImageUrls(h.parse(quote.content)))
    }
    const elements = session.elements?.length ? session.elements : (session.content ? h.parse(session.content) : [])
    urls.push(...collectImageUrls(elements))
    const unique = [...new Set(urls)]
    if (!unique.length) return

    const key = `${session.bot.sid}/${session.channelId}`
    const cutoff = Date.now() - CHANNEL_IMAGE_WINDOW_MS
    const list = (recentChannelImages.get(key) ?? []).filter(entry => entry.at >= cutoff)
    const now = Date.now()
    for (const url of unique) {
      list.unshift({ url, userId: session.userId, at: now })
    }
    if (list.length > MAX_IMAGES_PER_CHANNEL) list.length = MAX_IMAGES_PER_CHANNEL
    recentChannelImages.set(key, list)
  })

  ctx.inject(['tools' as never], (scope) => {
    const tools = ((scope as any).tools ?? scope.get('tools' as never)) as HarnessToolsService | undefined
    if (!tools || typeof tools.register !== 'function') return

    // Channel-scoped memory of recently sent stickers to avoid repeating the same sticker back-to-back
    const recentByChannel = new Map<string, Array<{ id: string; at: number }>>()

    const getRecent = (channelKey: string): Array<{ id: string; at: number }> => {
      const list = recentByChannel.get(channelKey)
      if (!list?.length) return []
      const cutoff = Date.now() - RECENT_WINDOW_MS
      const fresh = list.filter(entry => entry.at >= cutoff)
      if (fresh.length !== list.length) {
        if (fresh.length) recentByChannel.set(channelKey, fresh)
        else recentByChannel.delete(channelKey)
      }
      return fresh
    }

    const rememberSent = (channelKey: string, id: string) => {
      const list = getRecent(channelKey).filter(entry => entry.id !== id)
      list.unshift({ id, at: Date.now() })
      if (list.length > MAX_RECENT_PER_CHANNEL) list.length = MAX_RECENT_PER_CHANNEL
      recentByChannel.set(channelKey, list)
    }

    const resolveFallbackImages = (session?: HarnessSessionLike): string[] => {
      const fromSession = extractSessionImages(session)
      if (fromSession.length) return fromSession
      const key = channelKeyOf(session)
      const cutoff = Date.now() - CHANNEL_IMAGE_WINDOW_MS
      const list = (recentChannelImages.get(key) ?? []).filter(entry => entry.at >= cutoff)
      if (!list.length) return []
      // Prefer images sent/quoted by the current turn's user when available
      const byUser = session?.userId ? list.filter(entry => entry.userId === session.userId) : []
      return (byUser.length ? byUser : list).map(entry => entry.url)
    }

    const add = <A>(def: HarnessToolDefinition<A>) => {
      const dispose = tools.register(def)
      scope.effect(() => () => dispose())
    }

    add({
      name: 'sticker_search',
      description: '从表情包库中按关键词、情绪或适用场景检索合适的表情包，返回候选 ID、名称、标签、图上配字和适用场景。候选已按贴合度结合防重复多样性随机排序；挑中真正贴合的再用 sticker_send 发送，若都不贴合不要硬发。',
      parameters: Schema.object({
        query: Schema.string().max(100).description('检索关键词（角色、梗、动作、图上文字或聊天场景，空格分隔；建议用 2 字以上具体词）'),
        mood: Schema.string().max(30).description('可选：按情绪筛选或加权（例如 开心、无语、震惊、嘲讽、委屈、卖萌、搞笑）'),
        limit: Schema.natural().min(1).max(20).default(8).description('最多返回几条候选，默认 8'),
      }),
      readonly: true,
      policy: 'allow',
      async execute({ query, mood, limit }, call) {
        const all = store.list()
        if (!all.length) return { content: '表情包库目前为空，请先上传或用 sticker_add 收录图片。' }
        const recent = getRecent(channelKeyOf(call.session))
        const recentIds = recent.map(entry => entry.id)
        const recentSet = new Set(recentIds)
        const matches = store.searchScored({
          query,
          mood,
          limit: limit ?? 8,
          excludeUntagged: true,
          softMood: true,
          diversify: true,
          excludeIds: recentIds.slice(0, 3),
        })
        if (!matches.length) {
          const moods = store.moods()
          const hint = moods.length ? `当前库内已有情绪分类：${moods.slice(0, 12).join('、')}。` : ''
          return { content: `没有匹配到符合条件的表情包。${hint}可以换个更贴合的词再搜，或直接用文字回复。` }
        }
        const now = Date.now()
        const lines = [
          `找到 ${matches.length} 个候选表情包（已结合贴合度与多样性随机排序，用 sticker_send 传 id 发送；若都不贴合当前语境请勿硬发，直接文字回复）：`,
          ...matches.map(({ item }) => formatCandidate(item, recentSet.has(item.id) || (item.lastUsedAt > 0 && now - item.lastUsedAt < RECENT_WINDOW_MS))),
        ]
        return { content: lines.join('\n') }
      },
    })

    add({
      name: 'sticker_send',
      description: '往当前聊天发送一张原生表情包/GIF 动图（不走 Markdown，GIF 保持动态）。建议先用 sticker_search 选出最贴合的 id；也可传 query/mood 从高分贴合且近期未发过的候选中随机选一张发送。',
      parameters: Schema.object({
        id: Schema.string().description('表情包 ID（来自 sticker_search）；省略时按 query/mood 自动挑选高分贴合候选'),
        query: Schema.string().max(100).description('可选：未传 id 时按关键词自动匹配发送'),
        mood: Schema.string().max(30).description('可选：未传 id 时按情绪筛选'),
      }),
      readonly: true,
      policy: 'allow',
      async execute({ id, query, mood }, call) {
        const channelKey = channelKeyOf(call.session)
        const recent = getRecent(channelKey)
        let targetId = id?.trim()

        if (targetId) {
          const last = recent[0]
          if (last && last.id === targetId && Date.now() - last.at < CONSECUTIVE_GUARD_MS && store.list().length > 1) {
            return fail('这张表情包刚在当前聊天发过，为避免连发重复已拦截。请换一张不同的表情包（可重新用 sticker_search 获取其他候选）或直接用文字回复。')
          }
        } else {
          if (!query?.trim() && !mood?.trim()) {
            return fail('请提供 id，或至少提供 query / mood 参数以便匹配合适的表情包。')
          }
          const scored = store.searchScored({
            query,
            mood,
            limit: 8,
            excludeUntagged: true,
            softMood: true,
            diversify: true,
            excludeIds: recent.map(entry => entry.id),
            minScore: 10,
          })
          if (!scored.length) {
            return fail('没有找到足够贴合的表情包，请换关键词用 sticker_search 查看或直接用文字回复。')
          }
          // Only pick randomly among genuinely strong matches close to the top relevance
          const topRelevance = Math.max(...scored.map(entry => entry.relevance))
          const topPool = scored.filter(entry => entry.relevance >= topRelevance - 8)
          const pick = topPool[Math.floor(Math.random() * topPool.length)]
          targetId = pick.item.id
        }

        const loaded = await store.readBytes(targetId).catch(() => undefined)
        if (!loaded) return fail(`找不到表情包 ${targetId} 或文件已丢失`)

        const fragment = h.image(loaded.buffer, loaded.mime)
        try {
          if (typeof call.session?.sendMedia === 'function') {
            await call.session.sendMedia(fragment)
          } else {
            const parsed = parseChatKey(call.session?.chat)
            const botSid = call.session?.origin?.botSid || parsed.botSid
            const channelId = call.session?.origin?.channelId || parsed.channelId
            const bot = botSid ? ctx.bots.get(botSid) : [...ctx.bots][0]
            if (!bot || !channelId) return fail('无法确定当前会话目标，发送表情包失败')
            await bot.sendMessage(channelId, fragment)
          }
          rememberSent(channelKey, loaded.record.id)
          await store.markUsed(loaded.record.id)
          return {
            content: `已发送表情包「${loaded.record.name}」(${loaded.record.id})`,
            details: { id: loaded.record.id, name: loaded.record.name, mime: loaded.mime },
          }
        } catch (err) {
          return fail(`发送表情包失败：${err instanceof Error ? err.message : String(err)}`)
        }
      },
    })

    add({
      name: 'sticker_add',
      description: '将一张图片/GIF 收录到表情包库，自动按名称重命名磁盘文件名，并补全名称、情绪、标签、配字与适用场景打标。若用户当前消息或引用消息里已经带图，可省略 source 自动提取该图片；如果你已看到图片内容，建议直接填入精准的 name、mood、tags、caption、scene（缺失字段会按 autoTag 自动调视觉模型补全）。非主人调用需主人确认。',
      parameters: Schema.object({
        source: Schema.string().description('可选：图片 URL、data:image Base64 或本地/开发区路径；省略则自动取当前消息/引用消息或群内刚出现的图片'),
        imageIndex: Schema.natural().default(0).description('当消息包含多张图片时取第几张（从 0 开始，默认 0）'),
        name: Schema.string().max(60).description('表情包简短名称（4-12字，同时用于自动重命名文件名）'),
        mood: Schema.string().max(24).description('核心情绪（如 开心、无语、震惊、生气、委屈、嘲讽、疑惑、卖萌、搞笑）'),
        tags: Schema.array(Schema.string()).description('中文检索标签列表（3-8个关键词，含角色/动作/梗/情绪）'),
        caption: Schema.string().max(200).description('图片上自带的文字（没有就留空）'),
        scene: Schema.string().max(240).description('适用聊天语境/场景说明'),
        category: Schema.string().max(40).description('可选：分类子目录名'),
        autoTag: Schema.boolean().default(true).description('当 name/mood/tags/scene 存在缺失时，是否自动调用视觉模型补全（默认 true）'),
      }),
      policy: 'ask',
      needsApproval: ownerOnly,
      preview: ({ name, mood, source }) =>
        `添加表情包${name ? `「${name}」` : ''}${mood ? `（情绪：${mood}）` : ''}${source ? `，来源：${source.slice(0, 80)}` : '（自动提取当前消息图片）'}`,
      async execute({ source, imageIndex = 0, name, mood, tags, caption, scene, category, autoTag = true }, call) {
        let resolvedSource = source?.trim()
        if (!resolvedSource) {
          const candidates = resolveFallbackImages(call.session)
          resolvedSource = candidates[imageIndex] ?? candidates[0]
        }
        if (!resolvedSource) {
          return fail('未找到可收录的图片：请传 source（图片 URL / 文件路径），或让用户附带/引用图片后再收录。')
        }

        let buffer: Buffer
        let originalName: string
        try {
          const loaded = await loadImageFromSource(ctx, resolvedSource, call.session?.workspace, call.signal)
          buffer = loaded.buffer
          originalName = loaded.originalName
        } catch (err) {
          return fail(`读取图片失败：${err instanceof Error ? err.message : String(err)}`)
        }

        const mime = sniffImageMime(buffer)
        if (!mime) return fail('仅支持 PNG / JPG / GIF / WebP 格式图片')

        let finalName = name?.trim() ?? ''
        let finalMood = mood?.trim() ?? ''
        let finalTags = normalizeTags(tags)
        let finalCaption = caption?.trim() ?? ''
        let finalScene = scene?.trim() ?? ''
        let usedAi = false

        const needsAiFill = autoTag && (!finalName || !finalMood || !finalTags.length || !finalScene)
        if (needsAiFill && hasAiService(ctx)) {
          try {
            const suggested = await suggestStickerTags(ctx, buffer, mime, state.current.aiModel)
            if (!finalName && suggested.name) finalName = suggested.name
            if (!finalMood && suggested.mood) finalMood = suggested.mood
            if (!finalTags.length && suggested.tags.length) finalTags = suggested.tags
            if (!finalCaption && suggested.caption) finalCaption = suggested.caption
            if (!finalScene && suggested.scene) finalScene = suggested.scene
            usedAi = true
          } catch {
            // Fall back to provided metadata when vision tagging is unavailable or image exceeds vision limit
          }
        }

        try {
          const hasExplicit = !!(name?.trim() || mood?.trim() || (tags && tags.length) || caption?.trim() || scene?.trim())
          const added = await store.addBuffer(buffer, originalName, {
            name: finalName || undefined,
            mood: finalMood || undefined,
            tags: finalTags,
            caption: finalCaption,
            scene: finalScene,
            category: category?.trim() || undefined,
            taggedBy: hasExplicit ? 'manual' : (usedAi ? 'ai' : undefined),
          })

          if (added.duplicate) {
            return {
              content: `这张表情包已在库中（未重复入库），如需修改标签/名称请调用 sticker_update：\n${formatRecordDetail(added.record)}`,
              details: { duplicate: true, item: added.record },
            }
          }

          return {
            content: `已收录表情包并自动重命名文件：\n${formatRecordDetail(added.record)}`,
            details: { duplicate: false, item: added.record },
          }
        } catch (err) {
          return fail(`收录表情包失败：${err instanceof Error ? err.message : String(err)}`)
        }
      },
    })

    add({
      name: 'sticker_update',
      description: '修改表情包库中已有表情包的名称、情绪、标签、配字、适用场景或分类，或触发 AI 重新视觉打标。修改名称/分类时会自动同步重命名受管磁盘文件名。非主人调用需主人确认。',
      parameters: Schema.object({
        id: Schema.string().required().min(1).description('要修改的表情包 ID（可通过 sticker_search 查到）'),
        name: Schema.string().max(60).description('新名称（受管表情包会同步自动重命名磁盘文件）'),
        mood: Schema.string().max(24).description('新情绪（如 开心、无语、震惊、生气、委屈、嘲讽、卖萌、搞笑）'),
        tags: Schema.array(Schema.string()).description('新标签列表（替换原有标签）'),
        caption: Schema.string().max(200).description('新图上配字（传空字符串可清空）'),
        scene: Schema.string().max(240).description('新适用场景说明'),
        category: Schema.string().max(40).description('新分类子目录名（传空字符串移回根目录）'),
        retagWithAi: Schema.boolean().default(false).description('true 时调用视觉模型重新识别并补全未手动传入的字段'),
      }),
      policy: 'ask',
      needsApproval: ownerOnly,
      preview: ({ id, name, mood, retagWithAi }) =>
        `修改表情包 ${id}${name ? `（改名为「${name}」）` : ''}${mood ? `（情绪：${mood}）` : ''}${retagWithAi ? '（含 AI 重新打标）' : ''}`,
      async execute({ id, name, mood, tags, caption, scene, category, retagWithAi = false }) {
        const existing = store.get(id)
        if (!existing) return fail(`找不到表情包 ${id}`)

        const patch: StickerPatch = {}
        let usedAi = false
        if (retagWithAi) {
          if (!hasAiService(ctx)) return fail('未检测到可用 AI 视觉服务，无法执行 retagWithAi')
          const loaded = await store.readBytes(id).catch(() => undefined)
          if (!loaded) return fail(`无法读取表情包 ${id} 的图片文件`)
          try {
            const suggested = await suggestStickerTags(ctx, loaded.buffer, loaded.mime, state.current.aiModel)
            if (suggested.name) patch.name = suggested.name
            if (suggested.mood) patch.mood = suggested.mood
            if (suggested.tags.length) patch.tags = suggested.tags
            patch.caption = suggested.caption
            if (suggested.scene) patch.scene = suggested.scene
            usedAi = true
          } catch (err) {
            return fail(`AI 重新打标失败：${err instanceof Error ? err.message : String(err)}`)
          }
        }

        const hasManual = name !== undefined || mood !== undefined || tags !== undefined
          || caption !== undefined || scene !== undefined || category !== undefined
        if (name !== undefined) patch.name = name
        if (mood !== undefined) patch.mood = mood
        if (tags !== undefined) patch.tags = tags
        if (caption !== undefined) patch.caption = caption
        if (scene !== undefined) patch.scene = scene
        if (category !== undefined) patch.category = category
        if (!hasManual && !usedAi) {
          return fail('请至少提供一个要修改的字段（name / mood / tags / caption / scene / category）或设置 retagWithAi: true')
        }
        patch.taggedBy = hasManual ? 'manual' : 'ai'

        const updated = await store.update(id, patch)
        if (!updated) return fail(`更新表情包 ${id} 失败`)
        return {
          content: `已更新表情包：\n${formatRecordDetail(updated)}`,
          details: { item: updated },
        }
      },
    })

    add({
      name: 'sticker_delete',
      description: '从表情包库中删除指定 ID 的表情包（受管文件会一并删除）。非主人调用需主人确认。',
      parameters: Schema.object({
        id: Schema.string().required().min(1).description('要删除的表情包 ID'),
      }),
      policy: 'ask',
      needsApproval: ownerOnly,
      preview: ({ id }) => {
        const found = store.get(id)
        return found ? `删除表情包「${found.name}」(${id})` : `删除表情包 ${id}`
      },
      async execute({ id }) {
        const found = store.get(id)
        if (!found) return fail(`找不到表情包 ${id}`)
        const removed = await store.remove(id)
        if (!removed) return fail(`删除表情包 ${id} 失败`)
        return {
          content: `已删除表情包「${found.name}」(${id})`,
          details: { id, name: found.name },
        }
      },
    })
  })
}
