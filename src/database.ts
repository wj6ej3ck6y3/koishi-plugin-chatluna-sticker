import { Context } from 'koishi'

declare module 'koishi' {
  interface Tables {
    sticker_occurrence: StickerOccurrence
    sticker_meta: StickerMeta
  }
}

export interface StickerOccurrence {
  pHash: string
  count: number
  status: string
  firstSeenAt: number
  lastSeenAt: number
  judgeError: string
  judgeStartedAt: number
  judgeToken: string
}

export interface StickerMeta {
  pHash: string
  tags: string[]
  description: string
  usageHint: string
  useCount: number
  lastUsedAt: number
  collectedAt: number
  // ── 新增：向量相关字段，直接内嵌在 meta 中 ──
  /** Float32Array 序列化后的 base64 文本；空串表示尚无向量 */
  embedding: string
  /** 生成该向量的 embedding 模型标识；与当前配置不一致时该向量视为失效 */
  embeddingModel: string
  /** 向量维度，用于反序列化校验 */
  embeddingDim: number
  /** 生成向量时的文本内容 SHA-256；文本变更后自动触发重算 */
  embeddingTextHash: string
}

export const name = 'auto-sticker-database'

export function apply(ctx: Context) {
  ctx.model.extend('sticker_occurrence', {
    pHash: 'string',
    count: 'unsigned',
    status: 'string',
    firstSeenAt: 'unsigned',
    lastSeenAt: 'unsigned',
    judgeError: 'string',
    judgeStartedAt: 'unsigned',
    judgeToken: 'string',
  }, { primary: 'pHash' })

  ctx.model.extend('sticker_meta', {
    pHash: 'string',
    tags: 'list',
    description: 'string',
    usageHint: 'string',
    useCount: 'unsigned',
    lastUsedAt: 'unsigned',
    collectedAt: 'unsigned',
    // 向量字段（按大字段处理）
    embedding: { type: 'text', length: 16777215 },
    embeddingModel: 'string(64)',
    embeddingDim: 'unsigned',
    embeddingTextHash: 'string(64)',
  }, { primary: 'pHash' })
}