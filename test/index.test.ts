import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.js'

interface RegisteredTool {
  name: string
  readonly?: boolean
  policy?: string
  execute: (args: any, call: { session?: any; signal: AbortSignal; progress: (t: string) => void }) => Promise<{ content: string; isError?: boolean }>
}

const PNG_A = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])

const GIF_B = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x02, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00,
])

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn()
  }
})

async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error('waitFor timed out')
}

async function setupEnv(config: Partial<plugin.Config> = {}) {
  const app: TestApp = await createTestApp()
  cleanups.push(() => app.dispose())
  const tools = new Map<string, RegisteredTool>()
  let apiFetch: ((req: Request) => Promise<Response>) | undefined

  const hostTools = app.ctx.get('tools' as any) as { register(def: RegisteredTool): () => void } | undefined
  if (hostTools) {
    const orig = hostTools.register.bind(hostTools)
    vi.spyOn(hostTools, 'register').mockImplementation((def: RegisteredTool) => {
      tools.set(def.name, def)
      const dispose = orig(def)
      return () => { tools.delete(def.name); dispose() }
    })
  } else {
    app.ctx.provide('tools' as any, {
      register(def: RegisteredTool) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    })
  }
  app.ctx.provide('webuiServer' as any, {
    route(_prefix: string, handler: { fetch: (req: Request) => Promise<Response> }) {
      apiFetch = handler.fetch
    },
  })

  await app.ctx.plugin(plugin, config)
  await waitFor(() => tools.has('sticker_search') && tools.has('sticker_send') && !!apiFetch)

  const api = async (method: string, route: string, body?: unknown) => {
    const init: RequestInit = { method }
    if (body instanceof FormData) init.body = body
    else if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    const resp = await apiFetch!(new Request(`http://localhost/api/stickers${route}`, init))
    return resp
  }

  return { app, tools, api }
}

describe('@luckylillia-dev/plugin-stickers', () => {
  it('uploads via WebUI API, deduplicates, supports manual tagging, and serves sticker files', async () => {
    const env = await setupEnv()

    // Upload PNG + GIF via FormData
    const form = new FormData()
    form.append('files', new Blob([PNG_A], { type: 'image/png' }), '猫猫_无语.png')
    form.append('files', new Blob([GIF_B], { type: 'image/gif' }), '44acd8cb3abf6d929f58.gif')
    const upResp = await env.api('POST', '/upload', form)
    const upJson = await upResp.json() as any
    expect(upJson.success).toBe(true)
    expect(upJson.data.added).toHaveLength(2)
    expect(upJson.data.duplicates).toBe(0)

    const catItem = upJson.data.added.find((x: any) => x.mime === 'image/png')
    const gifItem = upJson.data.added.find((x: any) => x.mime === 'image/gif')
    expect(catItem.tags).toEqual(expect.arrayContaining(['猫猫', '无语']))
    expect(gifItem.taggedBy).toBe('filename')

    // Re-uploading exact same PNG is deduplicated
    const dupForm = new FormData()
    dupForm.append('files', new Blob([PNG_A], { type: 'image/png' }), 'copy.png')
    const dupJson = await (await env.api('POST', '/upload', dupForm)).json() as any
    expect(dupJson.data.added).toHaveLength(0)
    expect(dupJson.data.duplicates).toBe(1)

    // Manual tagging via PUT /api/stickers/item/:id
    const putResp = await env.api('PUT', `/item/${gifItem.id}`, {
      name: '奶龙得意摇摆',
      mood: '嘲讽',
      tags: '奶龙, 得意, 跳舞, 嚣张',
      caption: '就这？',
      scene: '胜利炫耀或调侃群友时发',
      category: '奶龙',
    })
    const putJson = await putResp.json() as any
    expect(putJson.success).toBe(true)
    expect(putJson.data.item).toMatchObject({
      name: '奶龙得意摇摆',
      mood: '嘲讽',
      tags: ['奶龙', '得意', '跳舞', '嚣张'],
      caption: '就这？',
      taggedBy: 'manual',
    })

    // File endpoint serves raw GIF bytes
    const fileResp = await env.api('GET', `/file/${gifItem.id}`)
    expect(fileResp.status).toBe(200)
    expect(fileResp.headers.get('content-type')).toBe('image/gif')
    expect(Buffer.from(await fileResp.arrayBuffer()).equals(GIF_B)).toBe(true)

    // List endpoint filters by mood and query
    const listJson = await (await env.api('GET', '/list?mood=' + encodeURIComponent('嘲讽'))).json() as any
    expect(listJson.data.items).toHaveLength(1)
    expect(listJson.data.items[0].id).toBe(gifItem.id)

    // Harness tools: sticker_search + sticker_send (using native sendMedia)
    const searchRes = await env.tools.get('sticker_search')!.execute(
      { query: '炫耀 就这' },
      { signal: new AbortController().signal, progress: vi.fn() },
    )
    expect(searchRes.isError).toBeFalsy()
    expect(searchRes.content).toContain(`[${gifItem.id}] 奶龙得意摇摆`)
    expect(searchRes.content).toContain('GIF动图')

    const sentMedia: unknown[] = []
    const sendRes = await env.tools.get('sticker_send')!.execute(
      { id: gifItem.id },
      {
        session: {
          chat: 'qq:1/g1',
          sendMedia: async (frag: unknown) => { sentMedia.push(frag) },
        },
        signal: new AbortController().signal,
        progress: vi.fn(),
      },
    )
    expect(sendRes.isError).toBeFalsy()
    expect(sendRes.content).toContain('已发送表情包「奶龙得意摇摆」')
    expect(sentMedia).toHaveLength(1)
    expect((sentMedia[0] as any).type).toBe('img')
    expect((sentMedia[0] as any).attrs.src).toContain('data:image/gif;base64,')

    // Delete item
    const delJson = await (await env.api('DELETE', `/item/${catItem.id}`)).json() as any
    expect(delJson.success).toBe(true)
    const afterList = await (await env.api('GET', '/list')).json() as any
    expect(afterList.data.total).toBe(1)
  })

  it('scans extraDirs recursively and preserves manual tags when running AI batch tagging', async () => {
    const extraDir = await mkdtemp(path.join(os.tmpdir(), 'stickers-extra-'))
    cleanups.push(() => rm(extraDir, { recursive: true, force: true }))
    await writeFile(path.join(extraDir, 'shocked.png'), PNG_A)

    const env = await setupEnv({ extraDirs: [extraDir] })
    const listBefore = await (await env.api('GET', '/list')).json() as any
    expect(listBefore.data.total).toBe(1)
    const item = listBefore.data.items[0]

    // Mock optional ctx.ai for single & batch AI prefill
    env.app.ctx.provide('ai' as any, {
      list: () => [{ name: 'Gemini', models: ['gemini-4-hydrogen'] }],
      chat: vi.fn(async () => ({
        text: JSON.stringify({
          name: '震惊猫猫',
          mood: '震惊',
          tags: ['猫猫', '震惊', '瞳孔地震'],
          caption: '啊？',
          scene: '看到离谱消息时表示震惊',
        }),
      })),
    })

    const aiSuggest = await (await env.api('POST', `/ai-tag/${item.id}`, { apply: false })).json() as any
    expect(aiSuggest.success).toBe(true)
    expect(aiSuggest.data.suggested).toMatchObject({ name: '震惊猫猫', mood: '震惊' })

    const batchJson = await (await env.api('POST', '/ai-tag-batch', { limit: 5 })).json() as any
    expect(batchJson.success).toBe(true)
    expect(batchJson.data.tagged).toBe(1)
  })

  it('diversifies AI search, excludes untagged placeholders, allows soft mood fallback, and blocks consecutive duplicate sends', async () => {
    const env = await setupEnv()
    const makePng = (byte: number) => Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, byte,
    ])

    const form = new FormData()
    form.append('files', new Blob([makePng(1)], { type: 'image/png' }), 'collected.png')
    form.append('files', new Blob([makePng(2)], { type: 'image/png' }), 's1.png')
    form.append('files', new Blob([makePng(3)], { type: 'image/png' }), 's2.png')
    form.append('files', new Blob([makePng(4)], { type: 'image/png' }), 's3.png')
    const uploaded = (await (await env.api('POST', '/upload', form)).json() as any).data.added
    const [untagged, s1, s2, s3] = uploaded

    await env.api('PUT', `/item/${s1.id}`, { name: '无语猫A', mood: '无语', tags: '无语,冷淡', scene: '觉得离谱无语时' })
    await env.api('PUT', `/item/${s2.id}`, { name: '无语猫B', mood: '无语', tags: '无语,叹气', scene: '觉得离谱无语时' })
    await env.api('PUT', `/item/${s3.id}`, { name: '委屈大哭', mood: '委屈', tags: '哭泣,亏麻了', scene: '亏麻了想哭时' })

    const callCtx = {
      session: { chat: 'qq:1/g1#u:100', sendMedia: async () => {} },
      signal: new AbortController().signal,
      progress: vi.fn(),
    }

    // Untagged placeholder is excluded when tagged stickers exist
    const allRes = await env.tools.get('sticker_search')!.execute({ limit: 8 }, callCtx)
    expect(allRes.content).not.toContain(`[${untagged.id}]`)

    // Soft mood: asking mood=无语 + query=亏麻了 still finds the 委屈 sticker instead of 0 hits
    const softRes = await env.tools.get('sticker_search')!.execute({ mood: '无语', query: '亏麻了' }, callCtx)
    expect(softRes.content).toContain(`[${s3.id}] 委屈大哭`)

    // Empty sticker_send without id/query/mood is rejected
    const emptySend = await env.tools.get('sticker_send')!.execute({}, callCtx)
    expect(emptySend.isError).toBe(true)

    // Sending s1 works once, then immediate back-to-back duplicate in the same group (even from another user) is blocked
    const firstSend = await env.tools.get('sticker_send')!.execute({ id: s1.id }, callCtx)
    expect(firstSend.isError).toBeFalsy()
    const dupSend = await env.tools.get('sticker_send')!.execute({ id: s1.id }, {
      ...callCtx,
      session: { chat: 'qq:1/g1#u:200', sendMedia: async () => {} },
    })
    expect(dupSend.isError).toBe(true)
    expect(dupSend.content).toContain('刚在当前聊天发过')

    // Subsequent sticker_search rotates away from just-sent s1 in favor of s2
    const nextSearch = await env.tools.get('sticker_search')!.execute({ mood: '无语', query: '无语', limit: 1 }, callCtx)
    expect(nextSearch.content).toContain(`[${s2.id}] 无语猫B`)
  })

  it('supports sticker_add (auto-rename + auto-tag from session image), sticker_update (auto-rename on disk), and sticker_delete', async () => {
    const env = await setupEnv()
    expect(env.tools.has('sticker_add')).toBe(true)
    expect(env.tools.has('sticker_update')).toBe(true)
    expect(env.tools.has('sticker_delete')).toBe(true)

    // Mock AI service for auto-fill of missing fields
    env.app.ctx.provide('ai' as any, {
      list: () => [{ name: 'Gemini', models: ['gemini-4-hydrogen'] }],
      chat: vi.fn(async () => ({
        text: JSON.stringify({
          name: '黑发猫娘摊手',
          mood: '无语',
          tags: ['猫娘', '无语', '摊手'],
          caption: '那咋了',
          scene: '群友说出离谱言论时表示无语',
        }),
      })),
    })

    const dataUrl = `data:image/gif;base64,${GIF_B.toString('base64')}`
    const ownerCtx = {
      session: {
        chat: 'qq:1/g1#u:10',
        byOwner: true,
        events: [{ type: 'user', content: [{ type: 'text', text: '收进表情包' }, { type: 'image', url: dataUrl }] }],
      },
      signal: new AbortController().signal,
      progress: vi.fn(),
    }

    // Add without passing source or tags -> grabs from session.events, auto-tags with AI, and auto-renames filename
    const addRes = await env.tools.get('sticker_add')!.execute({}, ownerCtx)
    expect(addRes.isError).toBeFalsy()
    expect(addRes.content).toContain('名称: 黑发猫娘摊手')
    expect(addRes.content).toContain('情绪: 无语')
    expect(addRes.content).toMatch(/文件名: 黑发猫娘摊手-[0-9a-f]{8}\.gif/)

    const idMatch = addRes.content.match(/ID: ([0-9a-f]+)/)
    expect(idMatch).toBeTruthy()
    const addedId = idMatch![1]

    // Update name, mood, tags, scene, category -> renames managed file on disk and keeps file endpoint working
    const updRes = await env.tools.get('sticker_update')!.execute(
      {
        id: addedId,
        name: '摆烂猫猫',
        mood: '搞笑',
        tags: ['摆烂', '猫猫', '躺平'],
        caption: '爱咋咋地',
        scene: '不想努力直接躺平时发',
        category: '猫猫',
      },
      ownerCtx,
    )
    expect(updRes.isError).toBeFalsy()
    expect(updRes.content).toContain('名称: 摆烂猫猫')
    expect(updRes.content).toContain('情绪: 搞笑')
    expect(updRes.content).toMatch(/文件名: 猫猫\/摆烂猫猫-[0-9a-f]{8}\.gif/)

    const fileResp = await env.api('GET', `/file/${addedId}`)
    expect(fileResp.status).toBe(200)
    expect(Buffer.from(await fileResp.arrayBuffer()).equals(GIF_B)).toBe(true)

    // Delete via sticker_delete
    const delRes = await env.tools.get('sticker_delete')!.execute({ id: addedId }, ownerCtx)
    expect(delRes.isError).toBeFalsy()
    const afterList = await (await env.api('GET', '/list')).json() as any
    expect(afterList.data.total).toBe(0)
  })
})
