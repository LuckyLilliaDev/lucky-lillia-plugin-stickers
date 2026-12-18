import { Schema } from '@luckylillia-dev/plugin-sdk'

export interface AiModelSelection {
  ai: string
  model: string
}

export interface Config {
  extraDirs: string[]
  aiModel: AiModelSelection
  autoTagOnAdd: boolean
}

export const Config: Schema<Config> = Schema.object({
  extraDirs: Schema.array(Schema.string()).default([]).description('额外扫描的本地表情包目录（支持子目录作为分类）'),
  aiModel: Schema.object({
    ai: Schema.string().default(''),
    model: Schema.string().default(''),
  }).role('ai-model').description('视觉打标模型（可选：用于 WebUI 一键 AI 识别预填与 Harness 添加表情包自动补全打标）'),
  autoTagOnAdd: Schema.boolean().default(false).description('WebUI 上传图片时自动调用视觉模型预填标签（默认关闭，以人工打标为主）'),
})

export function normalizeConfig(raw?: Partial<Config>): Config {
  const defaults = Config()
  return {
    extraDirs: Array.isArray(raw?.extraDirs)
      ? raw.extraDirs.filter((d): d is string => typeof d === 'string' && !!d.trim()).map(d => d.trim())
      : defaults.extraDirs,
    aiModel: {
      ai: typeof raw?.aiModel?.ai === 'string' ? raw.aiModel.ai.trim() : '',
      model: typeof raw?.aiModel?.model === 'string' ? raw.aiModel.model.trim() : '',
    },
    autoTagOnAdd: typeof raw?.autoTagOnAdd === 'boolean' ? raw.autoTagOnAdd : defaults.autoTagOnAdd,
  }
}
