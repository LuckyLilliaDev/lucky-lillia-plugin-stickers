import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { AiModelSelection } from './config.js'
import { normalizeTags } from './store.js'

const MAX_AI_IMAGE_BYTES = 3_600_000

interface AiLike {
  list?(): Array<{ name: string; models?: string[] }>
  chat?(
    messages: Array<{ role: string; content: string | Array<{ type: 'text'; text: string } | { type: 'image'; url: string }> }>,
    options?: { ai?: string; model?: string; reasoningEffort?: string; signal?: AbortSignal },
  ): Promise<{ text: string }>
}

export interface SuggestedTags {
  name: string
  mood: string
  tags: string[]
  caption: string
  scene: string
}

const TAGGING_PROMPT = [
  '你是表情包打标助手。请观察这张聊天表情包图片，为它生成简洁、精准的中文检索标签。',
  '只输出一个合法的 JSON 对象，不要包含 Markdown 代码块或多余解释，字段如下：',
  '{',
  '  "name": "简短名称（4-12字，如 猫猫无语凝视）",',
  '  "mood": "核心情绪（2-4字，如 开心、无语、震惊、生气、委屈、嘲讽、疑惑、卖萌、点赞、躺平）",',
  '  "tags": ["3到8个中文关键词，含角色/动物/动作/梗/情绪"],',
  '  "caption": "图片自带文字（没有文字就填空字符串）",',
  '  "scene": "适合在什么聊天语境下发这张图（15-40字）"',
  '}',
].join('\n')

export function hasAiService(ctx: Context): boolean {
  const ai = ctx.get('ai' as never) as AiLike | undefined
  if (!ai || typeof ai.chat !== 'function') return false
  if (typeof ai.list === 'function') return ai.list().length > 0
  return true
}

export async function suggestStickerTags(
  ctx: Context,
  buffer: Buffer,
  mime: string,
  selection: AiModelSelection,
): Promise<SuggestedTags> {
  const ai = ctx.get('ai' as never) as AiLike | undefined
  if (!ai || typeof ai.chat !== 'function') {
    throw new Error('未检测到 AI 服务插件，请手动打标或先启用 AI 服务')
  }
  if (buffer.length > MAX_AI_IMAGE_BYTES) {
    throw new Error(`图片体积较大（${(buffer.length / (1024 * 1024)).toFixed(1)} MB），超出视觉模型单图限制，请手动打标`)
  }
  const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`
  const result = await ai.chat(
    [
      { role: 'system', content: TAGGING_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: '请为这张表情包打标：' },
          { type: 'image', url: dataUrl },
        ],
      },
    ],
    {
      ai: selection.ai || undefined,
      model: selection.model || undefined,
      reasoningEffort: 'low',
      signal: AbortSignal.timeout(45_000),
    },
  )

  const cleaned = result.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw new Error('AI 返回格式不是有效 JSON，请重试或手动打标')
  }
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
  return {
    name: typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 40) : '',
    mood: typeof parsed.mood === 'string' ? parsed.mood.trim().slice(0, 20) : '',
    tags: normalizeTags(parsed.tags as string[] | string | undefined),
    caption: typeof parsed.caption === 'string' ? parsed.caption.trim().slice(0, 200) : '',
    scene: typeof parsed.scene === 'string' ? parsed.scene.trim().slice(0, 240) : '',
  }
}
