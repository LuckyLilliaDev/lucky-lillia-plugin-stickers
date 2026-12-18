import type { Context } from '@luckylillia-dev/plugin-sdk'
import { createStickersApiHandler } from './api.js'
import { Config, normalizeConfig } from './config.js'
import { StickerStore } from './store.js'
import { registerStickerTools } from './tools.js'

export { Config }
export type { StickerPatch, StickerRecord, TagSource } from './store.js'
export { inferFromFilename, normalizeTags, sniffImageMime, StickerStore } from './store.js'

export const name = 'stickers'
export const inject = ['bots'] as const

export async function apply(ctx: Context, rawConfig?: Partial<Config>): Promise<void> {
  const state = { current: normalizeConfig(rawConfig) }
  let disposed = false
  ctx.effect(() => () => { disposed = true })

  const dataDir = await ctx.storage.dir()
  if (disposed) return

  const store = new StickerStore(dataDir)
  await store.init()
  if (disposed) return

  await store.scanDirectories(state.current.extraDirs)
  if (disposed) return

  ctx.on('internal/update', (next: Partial<Config>) => {
    state.current = normalizeConfig(next)
    void store.scanDirectories(state.current.extraDirs).catch(() => {})
  })

  // Optional WebUI API for visual browsing, uploading, and manual/AI tagging
  const apiHandler = createStickersApiHandler(ctx, store, state)
  ctx.inject(['webuiServer' as never], (scope) => {
    const server = (scope as any).webuiServer ?? scope.get('webuiServer' as never)
    if (server && typeof server.route === 'function') {
      server.route('/api/stickers', { fetch: apiHandler })
    }
  })

  // Optional Harness tools: sticker_search, sticker_send, sticker_add, sticker_update, sticker_delete
  registerStickerTools(ctx, store, state)
}
