import { Context } from 'koishi'
import * as fs from 'fs/promises'
import * as path from 'path'
import imghash from 'imghash'
import { createHash } from 'crypto'
import { Config } from './config'
import { StickerOccurrence, type StickerMeta } from './database'

const HASH_BITS = 8           // imghash 网格边长 → 8×8 = 64 bit
const HASH_LENGTH = 16        // 64-bit = 16 个十六进制字符

/** 单张图判断结果：skipped 为被占用/状态不符/无记录；vision_unsupported 表示模型不支持图片 */
export type JudgeOutcome =
  | 'collected'
  | 'rejected'
  | 'failed'
  | 'skipped'
  | 'vision_unsupported'

export interface JudgeBatchSummary {
  total: number
  collected: number
  rejected: number
  failed: number
  skipped: number
  aborted: boolean
}

export interface OccurrenceResult {
  canonicalHash: string
  count: number
  status: string
  isNew: boolean
}

// 简易信号量，限制并发数
class Semaphore {
  private tasks: (() => void)[] = []
  private count: number
  constructor(count: number) { this.count = count }
  async acquire() {
    if (this.count > 0) { this.count--; return }
    await new Promise<void>(resolve => this.tasks.push(resolve))
  }
  release() {
    this.count++
    if (this.tasks.length > 0) {
      this.count--
      const next = this.tasks.shift()
      next?.()
    }
  }
}

// ── 向量序列化（Float32Array ⇄ base64） ─────────────────
function serializeVector(vec: number[]): string {
  const f32 = new Float32Array(vec)
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64')
}

function deserializeVector(s: string, expectDim?: number): Float32Array | null {
  if (!s) return null
  try {
    const buf = Buffer.from(s, 'base64')
    if (buf.byteLength % 4 !== 0) return null
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    const f32 = new Float32Array(ab)
    if (expectDim != null && f32.length !== expectDim) return null
    return f32
  } catch { return null }
}

// ── 文本哈希（用于检测描述变更、复用向量） ────────────────
/** 暂态网络错误（连接被重置等），值得重试 */
function isTransientNetError(msg: string): boolean {
  return /ECONNRESET|fetch failed|socket hang up/i.test(msg)
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32)
}

// ── 纯 JS 内存向量索引 ─────────────────────────────────
// 所有操作同步原子；无 WASM 状态；swap-remove O(1) 删除；
// 归一化向量点积即余弦相似度。
class MemoryVectorIndex {
  private ids: string[] = []
  private vectors: Float32Array[] = []
  private pos: Map<string, number> = new Map()
  private dim = 0

  get size() { return this.ids.length }
  get dimension() { return this.dim }

  has(pHash: string): boolean {
    return this.pos.has(pHash)
  }

  getAllIds(): string[] {
    return this.ids.slice()
  }

  add(pHash: string, vector: number[] | Float32Array): boolean {
    const v = vector instanceof Float32Array
      ? this.normalizeF32(vector)
      : this.normalizeArr(vector)
    if (!v) return false
    if (this.dim === 0) this.dim = v.length
    else if (v.length !== this.dim) return false

    const existing = this.pos.get(pHash)
    if (existing !== undefined) {
      this.vectors[existing] = v
      return true
    }
    this.ids.push(pHash)
    this.vectors.push(v)
    this.pos.set(pHash, this.ids.length - 1)
    return true
  }

  remove(pHash: string): boolean {
    const idx = this.pos.get(pHash)
    if (idx === undefined) return false
    const last = this.ids.length - 1
    if (idx !== last) {
      this.ids[idx] = this.ids[last]
      this.vectors[idx] = this.vectors[last]
      this.pos.set(this.ids[idx], idx)
    }
    this.ids.pop()
    this.vectors.pop()
    this.pos.delete(pHash)
    if (this.ids.length === 0) this.dim = 0
    return true
  }

  clear() {
    this.ids = []
    this.vectors = []
    this.pos.clear()
    this.dim = 0
  }

  /** 返回按余弦相似度（归一化后即点积）降序的前 topK 条 */
  search(query: number[], topK: number): Array<{ pHash: string; score: number }> {
    if (!this.ids.length || !query.length) return []
    if (this.dim && query.length !== this.dim) return []
    const q = this.normalizeArr(query)
    if (!q) return []
    const n = this.vectors.length
    const scores = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const v = this.vectors[i]
      let dot = 0
      for (let j = 0; j < q.length; j++) dot += q[j] * v[j]
      scores[i] = dot
    }
    const idxs = Array.from({ length: n }, (_, i) => i)
    idxs.sort((a, b) => scores[b] - scores[a])
    const k = Math.min(topK, n)
    const out: Array<{ pHash: string; score: number }> = []
    for (let i = 0; i < k; i++) {
      out.push({ pHash: this.ids[idxs[i]], score: scores[idxs[i]] })
    }
    return out
  }

  private normalizeArr(vec: number[]): Float32Array | null {
    let norm = 0
    for (const v of vec) norm += v * v
    norm = Math.sqrt(norm)
    if (!norm) return null
    const out = new Float32Array(vec.length)
    for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm
    return out
  }

  private normalizeF32(vec: Float32Array): Float32Array | null {
    let norm = 0
    for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i]
    norm = Math.sqrt(norm)
    if (!norm) return null
    const out = new Float32Array(vec.length)
    for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm
    return out
  }
}

export class StickerLibrary {
  private judgeModelRef: any = null
  private judgeSemaphore: Semaphore
  private judging = new Set<string>()
  private rejudging = false

  private embeddingModelRef: any = null
  private embeddingSemaphore: Semaphore
  private semanticReady = false

  private vectorIndex = new MemoryVectorIndex()
  private vectorIndexReady = false
  private embeddingPending = new Set<string>()

  constructor(private ctx: Context, private config: Config) {
    this.embeddingSemaphore = new Semaphore(this.config.embeddingConcurrency ?? 3)
    this.judgeSemaphore = new Semaphore(this.config.judgeConcurrency ?? 3)
    ctx.on('ready', async () => {
      try {
        this.judgeModelRef = await ctx.chatluna.createChatModel(config.judgeModel)
        ctx.logger.info(`[sticker] 判断模型已就绪: ${config.judgeModel}`)
      } catch (e) {
        ctx.logger.error(
          `[sticker] 无法创建 Chatluna 模型引用（${config.judgeModel}）：` +
          `${(e as Error)?.message ?? e}。请确认 judgeModel 配置正确、模型已加载。`
        )
      }

      await this.initEmbedding()

      // 快速从 DB 恢复已有向量（不调用模型），并统计待补条目
      const { skipped } = await this.loadVectorIndexFromDB()

      // 仅当存在缺失/失效条目时才后台补齐；正常重启不触发重建
      if (this.semanticReady && skipped > 0) {
        this.rebuildVectorIndex().catch(e =>
          ctx.logger.error('[sticker] 向量索引补齐失败:', e)
        )
      }

      this.recoverStuckJudges().catch(e =>
        ctx.logger.error('[sticker] 恢复超时判断失败:', e)
      )
      this.pruneStaleOccurrences().catch(e =>
        ctx.logger.error('[sticker] occurrence 清理失败:', e)
      )
      ctx.setInterval(() => {
        this.recoverStuckJudges().catch(e =>
          ctx.logger.error('[sticker] 恢复超时判断失败:', e)
        )
        this.pruneStaleOccurrences().catch(e =>
          ctx.logger.error('[sticker] occurrence 清理失败:', e)
        )
      }, 60 * 60 * 1000)
    })
  }

  // ── pHash 计算 ────────────────────────────────────────
  async computePHash(buf: Buffer): Promise<string | null> {
    try {
      const hash = await imghash.hash(buf, HASH_BITS)
      if (typeof hash !== 'string' || hash.length !== HASH_LENGTH) {
        this.ctx.logger.warn(
          `[sticker] imghash 返回非法哈希 (length=${hash?.length}): ${hash}`
        )
        return null
      }
      return hash.toLowerCase()
    } catch (e) {
      this.ctx.logger.warn('[sticker] pHash 计算失败:', e)
      return null
    }
  }

  private hammingDistance(a: string, b: string): number {
    const len = Math.min(a.length, b.length)
    let dist = 0
    for (let i = 0; i < len; i++) {
      let xor = parseInt(a[i], 16) ^ parseInt(b[i], 16)
      while (xor) {
        dist += xor & 1
        xor >>= 1
      }
    }
    dist += Math.abs(a.length - b.length) * 4
    return dist
  }

  // ── 记录出现（全局统计） ──────────────────────────────
  async recordOccurrence(pHash: string): Promise<OccurrenceResult> {
    const threshold = this.config.phashThreshold

    let matched = (await this.ctx.database.get('sticker_occurrence', { pHash }))[0]

    if (!matched) {
      const all = await this.ctx.database.get('sticker_occurrence', {})
      for (const row of all) {
        if (this.hammingDistance(pHash, row.pHash) <= threshold) {
          matched = row
          break
        }
      }
    }

    if (matched) {
      const canonicalHash = matched.pHash
      const newCount = matched.count + 1
      let newStatus = matched.status
      if (newCount >= this.config.judgeThreshold && matched.status === 'new') {
        newStatus = 'pending_review'
      }
      await this.ctx.database.set(
        'sticker_occurrence',
        { pHash: canonicalHash },
        { count: newCount, lastSeenAt: Date.now(), status: newStatus }
      )
      return { canonicalHash, count: newCount, status: newStatus, isNew: false }
    }

    await this.ctx.database.create('sticker_occurrence', {
      pHash,
      count: 1,
      status: 'new',
      firstSeenAt: Date.now(),
      lastSeenAt: Date.now(),
      judgeError: '',
    })
    return { canonicalHash: pHash, count: 1, status: 'new', isNew: true }
  }

  // ── 图片文件存取 ──────────────────────────────────────
  filePath(pHash: string) {
    return path.join(this.config.storageDir, pHash.slice(0, 2), pHash + '.png')
  }

  async saveImage(pHash: string, buf: Buffer) {
    const fp = this.filePath(pHash)
    try {
      await fs.access(fp)
      return
    } catch { }
    await fs.mkdir(path.dirname(fp), { recursive: true })
    await fs.writeFile(fp, buf)
  }

  async readImage(pHash: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(this.filePath(pHash))
    } catch {
      return null
    }
  }

  private async removeImageFile(pHash: string) {
    try {
      await fs.unlink(this.filePath(pHash))
    } catch { }
  }

  // ── 模型判断入口 ──────────────────────────────────────
  get judgeReady(): boolean {
    return !!this.judgeModelRef?.value
  }

  async handlePending(pHash: string): Promise<JudgeOutcome> {
    if (!this.judgeModelRef?.value) {
      this.ctx.logger.error(
        `[sticker] 模型 ${this.config.judgeModel} 不可用，跳过对 ${pHash} 的判断。` +
        `请检查 judgeModel 配置与 Chatluna 模型加载状态。`
      )
      return 'skipped'
    }
    const rows = await this.ctx.database.get('sticker_occurrence', { pHash })
    if (!rows.length) return 'skipped'
    if (rows[0].status !== 'pending_review') return 'skipped'

    const buf = await this.readImage(pHash)
    if (!buf) {
      this.ctx.logger.error(`[sticker] 无法读取图片文件 ${pHash}，跳过判断`)
      return 'skipped'
    }

    return this.judgeByModel(pHash, buf)
  }

  /**
   * 批量判断：每批张数即 judgeConcurrency，批内 Promise.all 并发；每批后输出进度。
   * 模型不支持图片时中止剩余批次。
   */
  private async runJudgeBatches(
    hashes: string[],
    worker: (pHash: string) => Promise<JudgeOutcome>,
    label: string
  ): Promise<JudgeBatchSummary> {
    const summary: JudgeBatchSummary = {
      total: hashes.length, collected: 0, rejected: 0, failed: 0, skipped: 0, aborted: false,
    }
    const batchSize = Math.max(1, this.config.judgeConcurrency ?? 3)
    for (let i = 0; i < hashes.length; i += batchSize) {
      const batch = hashes.slice(i, i + batchSize)
      const results = await Promise.all(batch.map(async h => {
        try {
          return await worker(h)
        } catch (e) {
          this.ctx.logger.error(`[sticker] ${label} ${h} 失败:`, e)
          return 'failed' as JudgeOutcome
        }
      }))
      for (const r of results) {
        if (r === 'collected') summary.collected++
        else if (r === 'rejected') summary.rejected++
        else if (r === 'skipped') summary.skipped++
        else {
          summary.failed++
          if (r === 'vision_unsupported') summary.aborted = true
        }
      }
      if (hashes.length > batchSize) {
        this.ctx.logger.info(
          `[sticker] ${label}进度: ${Math.min(i + batchSize, hashes.length)}/${hashes.length}`
        )
      }
      if (summary.aborted) {
        this.ctx.logger.error(`[sticker] ${label}：判断模型不支持图片输入，已中止剩余批次`)
        break
      }
    }
    return summary
  }

  /**
   * 重判全部已收藏表情（后台批量）。已有任务进行中返回 null。
   * done 在全部批次结束后 resolve 汇总；被判不合适的会从收藏库移除。
   */
  async startRejudgeAll(): Promise<{ total: number; done: Promise<JudgeBatchSummary> } | null> {
    if (this.rejudging) return null
    this.rejudging = true // 同步占位，避免并发启动
    try {
      const metas = await this.ctx.database.get('sticker_meta', {})
      const hashes = metas.map(m => m.pHash)
      if (!hashes.length) {
        this.rejudging = false
        return {
          total: 0,
          done: Promise.resolve({ total: 0, collected: 0, rejected: 0, failed: 0, skipped: 0, aborted: false }),
        }
      }
      this.ctx.logger.info(`[sticker] 开始重判全部已收藏表情：${hashes.length} 张`)
      const done = this.runJudgeBatches(hashes, async h => {
        const r = await this.rejudgeOne(h)
        return r === 'missing' || r === 'busy' ? 'skipped' : r
      }, '全部重判')
        .then(s => {
          this.ctx.logger.info(
            `[sticker] 全部重判完成：保留 ${s.collected}，移除 ${s.rejected}，` +
            `失败 ${s.failed}，跳过 ${s.skipped}` + (s.aborted ? '（已中止）' : '')
          )
          return s
        })
        .finally(() => { this.rejudging = false })
      return { total: hashes.length, done }
    } catch (e) {
      this.rejudging = false
      throw e
    }
  }

  private async tryAcquireJudge(pHash: string): Promise<string | null> {
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

    await this.ctx.database.set(
      'sticker_occurrence',
      { pHash, status: 'pending_review' },
      {
        status: 'judging',
        judgeStartedAt: Date.now(),
        judgeToken: token,
        judgeError: '',
      }
    )

    const rows = await this.ctx.database.get('sticker_occurrence', { pHash })
    if (rows[0]?.status === 'judging' && rows[0]?.judgeToken === token) {
      return token
    }
    return null
  }

  private async releaseJudge(
    pHash: string,
    token: string,
    update: Partial<StickerOccurrence>
  ) {
    await this.ctx.database.set(
      'sticker_occurrence',
      { pHash, status: 'judging', judgeToken: token },
      { ...update, judgeToken: '', judgeStartedAt: 0 }
    )
  }

  // ── 模型判断 ──────────────────────────────────────────
  private async judgeByModel(pHash: string, buf: Buffer): Promise<JudgeOutcome> {
    if (this.judging.has(pHash)) return 'skipped'

    const token = await this.tryAcquireJudge(pHash)
    if (!token) {
      this.ctx.logger.debug(`[sticker] ${pHash} 已被占用或状态不符，跳过`)
      return 'skipped'
    }

    this.judging.add(pHash)
    let outcome: JudgeOutcome = 'failed'

    try {
      await this.judgeSemaphore.acquire()
      try {
        const model = this.judgeModelRef.value
        // 与向量请求一致：先错开 20ms，再对暂态网络错误最多重试 3 次
        await new Promise(resolve => setTimeout(resolve, 20))
        const messages = [
          {
            role: 'system',
            content:
              '你是表情包收藏助手。判断这张在群聊中反复出现的图片是否适合收藏为表情包。\n' +
              '适合：有趣、有梗、能表达情绪、可复用。\n' +
              '不适合：低俗、色情、性暗示、纯截图、文字图、低质量、现实照片。\n' +
              '一旦有符合的不适合条件则忽略合适部分\n' +
              '字符串内容中不要使用英文双引号，需要引用文字时请用「」。\n' +
              '只回复 JSON，不要解释：{"collect": true/false, "tags": ["标签1","标签2"], "description": "简短描述", "usageHint": "适合什么场景用"}',
          },
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: {
                  url: `data:image/png;base64,${buf.toString('base64')}`,
                },
              },
              { type: 'text', text: '这张图是否值得收藏为表情包？' },
            ],
          },
        ]
        let result: any
        for (let attempt = 0; ; attempt++) {
          try {
            result = await model.invoke(messages)
            break
          } catch (e: any) {
            if (attempt >= 2 || !isTransientNetError(String(e?.message ?? e))) throw e
            await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)))
          }
        }

        const text =
          typeof result.content === 'string'
            ? result.content
            : Array.isArray(result.content)
              ? result.content
                .map((c: any) => (typeof c === 'string' ? c : c?.text || ''))
                .join('')
              : String(result.content)

        const parsed = this.parseJson(text)

        if (parsed.collect) {
          const desc = String(parsed.description || '')
          const hint = String(parsed.usageHint || '')
          const tags = Array.isArray(parsed.tags) ? parsed.tags.map(String) : []

          const embText = this.buildEmbeddingText({ description: desc, usageHint: hint, tags })
          const textHash = hashText(embText)

          let embFields: Partial<StickerMeta> = {
            embedding: '',
            embeddingModel: '',
            embeddingDim: 0,
            embeddingTextHash: '',
          }
          if (this.semanticReady && embText) {
            const vec = await this.generateEmbedding(embText)
            if (vec && vec.length) {
              embFields = {
                embedding: serializeVector(vec),
                embeddingModel: this.config.embeddingModel,
                embeddingDim: vec.length,
                embeddingTextHash: textHash,
              }
            } else {
              this.ctx.logger.warn(
                `[sticker] ${pHash} 向量生成失败，本次不写向量，rebuild 时会补`
              )
            }
          }

          // 重判已收藏图片时保留原使用次数与收藏时间
          const prev = (await this.ctx.database.get('sticker_meta', { pHash }))[0]

          // 向量随 meta 原子写入数据库
          await this.ctx.database.upsert('sticker_meta', [{
            pHash,
            tags,
            description: desc,
            usageHint: hint,
            useCount: prev?.useCount ?? 0,
            collectedAt: prev?.collectedAt || Date.now(),
            ...embFields,
          }])

          // 同步内存索引
          if (embFields.embedding) {
            const f32 = deserializeVector(embFields.embedding, embFields.embeddingDim)
            if (f32) this.vectorIndex.add(pHash, f32)
            else this.vectorIndex.remove(pHash)
          } else {
            this.vectorIndex.remove(pHash)
          }

          await this.releaseJudge(pHash, token, { status: 'collected' })
          this.ctx.logger.info(
            `[sticker] 模型已收藏 ${pHash}: ${desc || '(无描述)'}` +
            (embFields.embedding ? '（已入库向量）' : '（无向量，待 rebuild 补）')
          )
          await this.enforceLibraryLimit()
          outcome = 'collected'
        } else {
          const wasCollected = await this.evictFromCollection(pHash)
          await this.releaseJudge(pHash, token, { status: 'rejected' })
          this.ctx.logger.info(
            `[sticker] 模型拒绝 ${pHash}` +
            (wasCollected ? '（已从收藏库移除）' : '（已清理本地文件）')
          )
          outcome = 'rejected'
        }
      } catch (e: any) {
        const errMsg = String(e?.message ?? e ?? '未知错误')
        const visionUnsupported = this.isVisionUnsupportedError(errMsg)

        if (visionUnsupported) {
          this.ctx.logger.error(
            `[sticker] 模型 ${this.config.judgeModel} 不支持多模态图片输入，` +
            `已跳过后续判断。请更换为支持图片的模型后重启插件。\n` +
            `原始错误: ${errMsg}`
          )
        } else {
          this.ctx.logger.error(
            `[sticker] 模型判断失败 pHash=${pHash}: ${errMsg}`
          )
        }
        // 已在收藏库中的图片（重判）失败时保持 collected，避免可发送图状态错乱
        const stillCollected =
          (await this.ctx.database.get('sticker_meta', { pHash })).length > 0
        await this.releaseJudge(pHash, token, {
          status: stillCollected ? 'collected' : 'judge_failed',
          judgeError: errMsg.slice(0, 500),
        })
        outcome = visionUnsupported ? 'vision_unsupported' : 'failed'
      } finally {
        this.judgeSemaphore.release()
      }
    } finally {
      this.judging.delete(pHash)
    }
    return outcome
  }

  private isVisionUnsupportedError(msg: string): boolean {
    const lower = msg.toLowerCase()
    return (
      /(does not support|unsupported).{0,40}(image|vision|multimodal)/.test(lower) ||
      /(image|vision|multimodal).{0,40}(not supported|unsupported)/.test(lower) ||
      /invalid[_ ]?content[_ ]?type/.test(lower) ||
      /不支持.{0,10}(图片|图像|多模态)/.test(msg) ||
      /(图片|图像|多模态).{0,10}不支持/.test(msg)
    )
  }

  // ── 语义匹配 ─────────────────────────────────────────
  private async initEmbedding() {
    if (!this.config.enableSemanticMatch) {
      this.ctx.logger.info('[sticker] 语义匹配未启用')
      return
    }
    if (!this.config.embeddingModel) {
      this.ctx.logger.warn('[sticker] 启用了语义匹配但未配置 embeddingModel，跳过')
      return
    }
    try {
      this.embeddingModelRef = await this.ctx.chatluna.createEmbeddings(this.config.embeddingModel)
      this.semanticReady = !!this.embeddingModelRef?.value
      if (this.semanticReady) {
        this.ctx.logger.info(`[sticker] Embedding 模型已就绪: ${this.config.embeddingModel}`)
      } else {
        this.ctx.logger.error(`[sticker] Embedding 模型引用为空: ${this.config.embeddingModel}`)
      }
    } catch (e) {
      this.ctx.logger.error(
        `[sticker] 无法创建 Embedding 模型引用（${this.config.embeddingModel}）：` +
        `${(e as Error)?.message ?? e}`
      )
    }
  }

  async generateEmbedding(text: string): Promise<number[] | null> {
    if (!this.semanticReady || !this.embeddingModelRef?.value || !text) return null

    await this.embeddingSemaphore.acquire()
    try {
      await new Promise(resolve => setTimeout(resolve, 20))

      for (let i = 0; i <= 2; i++) {
        try {
          const vec = await this.embeddingModelRef.value.embedQuery(text)
          return Array.isArray(vec) && vec.length ? (vec as number[]) : null
        } catch (e: any) {
          const msg = String(e?.message ?? e)
          const isTransient = isTransientNetError(msg)

          if (!isTransient || i === 2) {
            this.ctx.logger.warn('[sticker] embedding 生成失败:', e)
            return null
          }
          await new Promise(resolve => setTimeout(resolve, 20 * (i + 1)))
        }
      }
      return null
    } finally {
      this.embeddingSemaphore.release()
    }
  }

  private buildEmbeddingText(m: { description?: string; usageHint?: string; tags?: string[] }): string {
    return [m.description || '', m.usageHint || '', ...(m.tags || [])].filter(Boolean).join(' ')
  }

  /**
   * 从 sticker_meta 读取所有已持久化的向量，加载进内存索引。
   * 拉取全表是为了准确统计“待补齐”的条目数（含从未生成过向量的）。
   *
   * @returns { loaded, skipped } — skipped 为 0 时无需触发 rebuild。
   */
  private async loadVectorIndexFromDB(): Promise<{ loaded: number; skipped: number }> {
    this.vectorIndex.clear()
    this.vectorIndexReady = false
    if (!this.semanticReady) {
      this.ctx.logger.info('[sticker] Embedding 未就绪，跳过向量索引加载')
      return { loaded: 0, skipped: 0 }
    }
    const metas = await this.ctx.database.get('sticker_meta', {})
    let loaded = 0, skipped = 0
    for (const m of metas) {
      const canLoad =
        !!m.embedding &&
        m.embeddingModel === this.config.embeddingModel &&
        m.embeddingDim > 0
      if (!canLoad) { skipped++; continue }
      const f32 = deserializeVector(m.embedding, m.embeddingDim)
      if (!f32 || !this.vectorIndex.add(m.pHash, f32)) {
        skipped++; continue
      }
      loaded++
    }
    this.vectorIndexReady = loaded > 0
    this.ctx.logger.info(
      `[sticker] 向量索引已加载：${loaded} 条（跳过 ${skipped} 条待补齐）`
    )
    return { loaded, skipped }
  }

  /**
   * 增量补齐向量索引：
   *   - canReuse 为 true 的条目跳过（若索引中缺失则补 add）
   *   - canReuse 为 false 的条目生成新向量 → 写回 DB → 覆盖索引中的旧向量
   *   - 结束后清理索引中已不在 sticker_meta 的残留条目
   *
   * 因为是增量而非“清空后重建”，整个过程中索引始终可用，
   * 且不会因为 rebuild 期间的新收藏而丢失向量。
   *
   * @returns 结束时索引内的总条数
   */
  async rebuildVectorIndex(): Promise<number> {
    if (!this.semanticReady) return 0
    const metas = await this.ctx.database.get('sticker_meta', {})
    if (!metas.length) {
      this.vectorIndex.clear()
      this.vectorIndexReady = false
      return 0
    }

    const expectedModel = this.config.embeddingModel
    let reused = 0
    let regenerated = 0
    let failed = 0

    const BATCH = 10
    for (let i = 0; i < metas.length; i += BATCH) {
      const batch = metas.slice(i, i + BATCH)
      await Promise.all(batch.map(async m => {
        const text = this.buildEmbeddingText(m)
        if (!text) { failed++; return }
        const textHash = hashText(text)

        const canReuse =
          !!m.embedding &&
          m.embeddingModel === expectedModel &&
          m.embeddingTextHash === textHash &&
          m.embeddingDim > 0

        if (canReuse) {
          if (!this.vectorIndex.has(m.pHash)) {
            const f32 = deserializeVector(m.embedding, m.embeddingDim)
            if (f32) this.vectorIndex.add(m.pHash, f32)
          }
          reused++
          return
        }

        if (this.embeddingPending.has(m.pHash)) return
        this.embeddingPending.add(m.pHash)
        try {
          const vec = await this.generateEmbedding(text)
          if (!vec || !vec.length) { failed++; return }
          const fields: Partial<StickerMeta> = {
            embedding: serializeVector(vec),
            embeddingModel: expectedModel,
            embeddingDim: vec.length,
            embeddingTextHash: textHash,
          }
          await this.ctx.database.set('sticker_meta', { pHash: m.pHash }, fields)
          this.vectorIndex.add(m.pHash, vec)
          regenerated++
        } finally {
          this.embeddingPending.delete(m.pHash)
        }
      }))
      if (metas.length > BATCH) {
        this.ctx.logger.info(
          `[sticker] 向量索引补齐进度: ${Math.min(i + BATCH, metas.length)}/${metas.length}`
        )
      }
    }

    // 清理已不在 sticker_meta 中的残留条目
    const validHashes = new Set(metas.map(m => m.pHash))
    let removed = 0
    for (const id of this.vectorIndex.getAllIds()) {
      if (!validHashes.has(id)) {
        this.vectorIndex.remove(id)
        removed++
      }
    }

    if (this.vectorIndex.size > 0) this.vectorIndexReady = true
    this.ctx.logger.info(
      `[sticker] 向量索引就绪：复用 ${reused}，重算 ${regenerated}，失败 ${failed}，` +
      `清理残留 ${removed}，索引内共 ${this.vectorIndex.size} 条`
    )
    return this.vectorIndex.size
  }

  async searchBySemantic(
    intent: string,
    topK: number,
    minScore: number
  ): Promise<Array<{ meta: StickerMeta; score: number }> | null> {
    if (!this.semanticReady || !this.vectorIndexReady || !this.vectorIndex.size) {
      return null
    }
    const queryVec = await this.generateEmbedding(intent)
    if (!queryVec) return null

    // 同步搜索，无锁、无 await —— 天然原子
    const hits = this.vectorIndex.search(queryVec, topK)
    const filtered = hits.filter(h => h.score >= minScore)
    if (!filtered.length) return []

    const metas = await this.ctx.database.get('sticker_meta', {
      pHash: { $in: filtered.map(h => h.pHash) },
    })
    const map = new Map(metas.map(m => [m.pHash, m]))
    const out: Array<{ meta: StickerMeta; score: number }> = []
    for (const h of filtered) {
      const m = map.get(h.pHash)
      if (m) out.push({ meta: m, score: h.score })
    }
    return out
  }

  // ── 手动重试判断 ──────────────────────────────────────
  async retryJudge(pHash: string): Promise<boolean> {
    const r = await this.rejudgeOne(pHash)
    return r !== 'missing' && r !== 'busy'
  }

  /** 重置为待审并立即判断；missing=图片文件不存在，busy=正在判断中 */
  private async rejudgeOne(pHash: string): Promise<JudgeOutcome | 'missing' | 'busy'> {
    const buf = await this.readImage(pHash)
    if (!buf) return 'missing'

    const rows = await this.ctx.database.get('sticker_occurrence', { pHash })
    if (rows[0]?.status === 'judging') {
      this.ctx.logger.warn(`[sticker] ${pHash} 正在判断中，忽略本次重试`)
      return 'busy'
    }

    await this.ctx.database.set(
      'sticker_occurrence',
      { pHash },
      { status: 'pending_review', judgeError: '' }
    )
    return this.judgeByModel(pHash, buf)
  }

  async recoverStuckJudges(): Promise<number> {
    const timeoutMs = this.config.judgeTimeoutMinutes * 60 * 1000
    const deadline = Date.now() - timeoutMs

    const stuck = await this.ctx.database.get('sticker_occurrence', {
      status: 'judging',
      judgeStartedAt: { $lt: deadline },
    })

    let recovered = 0
    const recoveredHashes: string[] = []
    for (const row of stuck) {
      await this.ctx.database.set(
        'sticker_occurrence',
        {
          pHash: row.pHash,
          status: 'judging',
          judgeToken: row.judgeToken,
        },
        {
          status: 'pending_review',
          judgeError: '',
          judgeToken: '',
          judgeStartedAt: 0,
        }
      )

      recovered++
      this.ctx.logger.warn(
        `[sticker] 检测到超时判断 ${row.pHash}` +
        `（超过 ${this.config.judgeTimeoutMinutes} 分钟），已重置并重新提交`
      )

      recoveredHashes.push(row.pHash)
    }

    // 统一走批处理（分批并发 + 进度），后台执行不阻塞扫描
    if (recoveredHashes.length) {
      this.runJudgeBatches(recoveredHashes, h => this.handlePending(h), '超时恢复判断')
        .catch(e => this.ctx.logger.error('[sticker] 恢复判断批处理失败:', e))
    }

    if (recovered) {
      this.ctx.logger.info(
        `[sticker] 共恢复 ${recovered} 条超时判断记录` +
        `（超时阈值 ${this.config.judgeTimeoutMinutes} 分钟）`
      )
    }
    return recovered
  }

  async clearAllJudgeFailures(): Promise<number> {
    const failed = await this.ctx.database.get('sticker_occurrence', {
      status: 'judge_failed',
    })
    for (const row of failed) {
      await this.ctx.database.set(
        'sticker_occurrence',
        { pHash: row.pHash },
        { status: 'pending_review', judgeError: '' }
      )
    }
    return failed.length
  }

  // ── 已收藏列表 ────────────────────────────────────────
  async listCollected(limit = 20) {
    return this.ctx.database.get('sticker_meta', {}, {
      sort: { useCount: 'desc' },
      limit,
    })
  }

  async getMeta(pHash: string): Promise<StickerMeta[]> {
    return this.ctx.database.get('sticker_meta', { pHash })
  }

  async sampleCollected(limit: number) {
    const rows = await this.ctx.database.get('sticker_meta', {})
    if (!rows.length) return rows

    const n = Math.min(limit, rows.length)
    const copy = rows.slice()

    for (let i = 0; i < n; i++) {
      const j = i + Math.floor(Math.random() * (copy.length - i))
      if (i !== j) {
        const tmp = copy[i]
        copy[i] = copy[j]
        copy[j] = tmp
      }
    }

    return copy.slice(0, n)
  }

  async markUsed(pHash: string) {
    const rows = await this.ctx.database.get('sticker_meta', { pHash })
    if (rows.length) {
      await this.ctx.database.set('sticker_meta', { pHash }, {
        useCount: (rows[0].useCount || 0) + 1,
        lastUsedAt: Date.now(),
      })
    }
  }

  private async evictFromCollection(pHash: string): Promise<boolean> {
    const meta = await this.ctx.database.get('sticker_meta', { pHash })
    if (meta.length) {
      await this.ctx.database.remove('sticker_meta', { pHash })
      this.vectorIndex.remove(pHash)
    }
    await this.removeImageFile(pHash)

    if (meta.length) {
      this.ctx.logger.info(
        `[sticker] 重新判定为不合适，已从收藏库移除 ${pHash}` +
        `（原描述: ${meta[0].description || '无'}）`
      )
    }
    return meta.length > 0
  }

  // ── 定时清理 ──────────────────────────────────────────
  async pruneStaleOccurrences(): Promise<number> {
    const ttlMs = this.config.occurrenceTtlDays * 24 * 60 * 60 * 1000
    const deadline = Date.now() - ttlMs

    const targets = await this.ctx.database.get('sticker_occurrence', {
      status: { $ne: 'collected' },
      lastSeenAt: { $lt: deadline }
    })

    if (!targets.length) return 0

    const hashes = targets.map(r => r.pHash)

    const BATCH = 500
    for (let i = 0; i < hashes.length; i += BATCH) {
      const batch = hashes.slice(i, i + BATCH)
      await this.ctx.database.remove('sticker_occurrence', {
        pHash: { $in: batch },
      })
      for (const h of batch) await this.removeImageFile(h)
    }

    this.ctx.logger.info(
      `[sticker] 已清理 ${targets.length} 条未收藏且超过 ${this.config.occurrenceTtlDays} 天未出现的记录及其本地图片`
    )
    return targets.length
  }

  // ── 可发送图淘汰（最久未使用优先） ────────────────────
  private async enforceLibraryLimit() {
    const all = await this.ctx.database.get('sticker_meta', {})
    if (all.length <= this.config.maxSendableImages) return

    const activityTime = (m: typeof all[number]) =>
      m.lastUsedAt || m.collectedAt || 0

    const sorted = all.sort((a, b) => activityTime(a) - activityTime(b))
    const removeCount = all.length - this.config.maxSendableImages
    const toRemove = sorted.slice(0, removeCount)

    for (const m of toRemove) {
      await this.ctx.database.remove('sticker_meta', { pHash: m.pHash })
      await this.ctx.database.remove('sticker_occurrence', { pHash: m.pHash })
      this.vectorIndex.remove(m.pHash)
      await this.removeImageFile(m.pHash)
    }

    this.ctx.logger.info(
      `[sticker] 可发送图上限 ${this.config.maxSendableImages} 触发，` +
      `已淘汰 ${toRemove.length} 张最久未使用的收藏表情（含记录与本地文件）`
    )
  }

  // ── 工具方法 ──────────────────────────────────────────
  private parseJson(text: string): any {
    const fail = { collect: false }
    const cleaned = text.replace(/```(?:json)?/gi, '')
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start < 0 || end <= start) {
      this.ctx.logger.warn(`[sticker] 判圖回覆無 JSON：${text.slice(0, 200)}`)
      return fail
    }
    const raw = cleaned.slice(start, end + 1)

    // 層 1：標準解析
    try { return JSON.parse(raw) } catch { /* fallthrough */ }

    // 層 2：修復字串內未跳脫的引號 / 原始換行
    try { return JSON.parse(this.repairJson(raw)) } catch { /* fallthrough */ }

    // 層 3：正則抽欄位保底
    const collectM = raw.match(/"collect"\s*:\s*(true|false)/i)
    if (collectM) {
      const tagsM = raw.match(/"tags"\s*:\s*\[([\s\S]*?)\]\s*,\s*"description"/)
      const tags = tagsM
        ? [...tagsM[1].matchAll(/"([^"]+)"/g)].map((x) => x[1])
        : []
      const descM = raw.match(/"description"\s*:\s*"([\s\S]*?)"\s*,\s*"usageHint"/)
      const hintM = raw.match(/"usageHint"\s*:\s*"([\s\S]*)"\s*\}\s*$/)
      return {
        collect: collectM[1].toLowerCase() === 'true',
        tags,
        description: descM ? descM[1] : '',
        usageHint: hintM ? hintM[1] : '',
      }
    }

    this.ctx.logger.warn(`[sticker] 判圖 JSON 解析失敗：${text.slice(0, 200)}`)
    return fail
  }

  /** 修復 LLM 輸出的近似 JSON：字串內的英文雙引號僅在結構位置才視為結尾，其餘跳脫 */
  private repairJson(s: string): string {
    const nextNonWs = (from: number) => {
      let j = from
      while (j < s.length && /\s/.test(s[j])) j++
      return j
    }
    const stack: string[] = []
    let out = ''
    let inStr = false
    let isKey = false
    let prevSig = '' // 字串外最近一個有意義字元

    for (let i = 0; i < s.length; i++) {
      const ch = s[i]
      if (!inStr) {
        out += ch
        if (ch === '"') {
          inStr = true
          isKey = stack[stack.length - 1] === '{' && (prevSig === '{' || prevSig === ',')
        } else if (ch === '{' || ch === '[') {
          stack.push(ch)
          prevSig = ch
        } else if (ch === '}' || ch === ']') {
          stack.pop()
          prevSig = ch
        } else if (!/\s/.test(ch)) {
          prevSig = ch
        }
        continue
      }

      if (ch === '\\') {
        out += ch + (s[i + 1] ?? '')
        i++
        continue
      }
      if (ch === '\n' || ch === '\r') { out += '\\n'; continue }
      if (ch === '\t') { out += ' '; continue }
      if (ch !== '"') { out += ch; continue }

      // 遇到引號：判斷是否為結構性結尾
      const j = nextNonWs(i + 1)
      const nx = s[j]
      let closing = false
      if (j >= s.length) closing = true
      else if (isKey) closing = nx === ':'
      else if (nx === '}' || nx === ']') closing = true
      else if (nx === ',') {
        const k = nextNonWs(j + 1)
        closing = k >= s.length || s[k] === '"' || s[k] === '}' || s[k] === ']'
      }

      if (closing) {
        out += '"'
        inStr = false
        prevSig = '"'
      } else {
        out += '\\"'
      }
    }
    return out
  }
}