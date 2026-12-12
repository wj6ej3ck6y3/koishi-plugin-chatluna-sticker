import { Context, h } from 'koishi'
import { Config } from './config'
import { StickerLibrary } from './library'

export function apply(ctx: Context, config: Config, library: StickerLibrary) {
  const cmd = ctx.command('sticker', '表情包管理').alias('表情包')

  cmd
    .subcommand('.list', '查看待审 / 已收藏列表')
    .alias('.列表')
    .option('pending', '-p 只看待审')
    .option('collected', '-c 只看已收藏')
    .option('failed', '-f 只看判断失败')
    .action(async ({ options }) => {
      if (options?.pending) {
        const rows = await ctx.database.get('sticker_occurrence', {
          status: 'pending_review',
        })
        if (!rows.length) return '没有待审图片'
        return (
          '待审图片：\n' +
          rows.map(r => `${r.pHash}  出现 ${r.count} 次`).join('\n')
        )
      }
      if (options?.collected) {
        const rows = await library.listCollected(50)
        if (!rows.length) return '本地库为空'
        return (
          '已收藏：\n' +
          rows
            .map(
              r =>
                `${r.pHash}  |  ${r.description || '无描述'}  |  用过 ${r.useCount || 0} 次`
            )
            .join('\n')
        )
      }
      if (options?.failed) {
        const rows = await ctx.database.get('sticker_occurrence', {
          status: 'judge_failed',
        })
        if (!rows.length) return '没有判断失败的图片'
        return (
          '判断失败：\n' +
          rows
            .map(r => `${r.pHash}  错误：${(r.judgeError || '未知').slice(0, 80)}`)
            .join('\n') +
          '\n\n可用 sticker.retry <pHash> 重试，或 sticker.retry.error 全部重试'
        )
      }
      return '请用 -p / -c / -f 指定查看类型'
    })

  cmd
    .subcommand('.send <pHash:string>', '手动发送指定指定 pHash 的表情')
    .alias('.發送', '.发送')
    .action(async ({ session }, pHash) => {
      if (!session) return
      const buf = await library.readImage(pHash)
      if (!buf) return '图片不存在'
      await session.send(h.image(`data:image/png;base64,${buf.toString('base64')}`))
      await library.markUsed(pHash)
      return ''
    })

  cmd
    .subcommand(
      '.retry <pHash:string>',
      '重试对指定图片的模型判断；参数 all 重判全部已收藏表情（需 4 级权限）',
      { authority: 3 }
    )
    .alias('.重判')
    .userFields(['authority'])
    .action(async ({ session }, pHash) => {
      if (!session) return
      if (pHash.trim().toLowerCase() === 'all') {
        // 全部重判耗算力大，指令内单独要求 4 级以上权限
        if ((session.user?.authority ?? 0) < 4) {
          return '重判全部已收藏表情需要 4 级以上权限'
        }
        if (!library.judgeReady) return '判断模型不可用，请检查 judgeModel 配置'
        const job = await library.startRejudgeAll()
        if (!job) return '已有全部重判任务在进行中，请稍候'
        if (!job.total) return '收藏库为空，无需重判'
        job.done
          .then(s =>
            session.send(
              `全部重判完成：保留 ${s.collected}，移除 ${s.rejected}，失败 ${s.failed}，` +
              `跳过 ${s.skipped}` + (s.aborted ? '（模型不支持图片，已中止）' : '')
            )
          )
          .catch(e => ctx.logger.warn('[sticker] 发送重判汇总失败:', e))
        return `已开始重判 ${job.total} 张已收藏表情，进度见日志`
      }
      const ok = await library.retryJudge(pHash)
      return ok ? `已重新判断 ${pHash}，请查看日志` : '图片不存在'
    })

  cmd
    .subcommand('.retry.error', '重试所有判断失败的图片', { authority: 4 })
    .alias('.錯誤', '.错误')
    .action(async ({ session }) => {
      if (!session) return
      const count = await library.clearAllJudgeFailures()
      return `已清除 ${count} 条失败记录，将在图片再次出现时重新判断`
    })
  cmd
    .subcommand('.prune', '手动清理未收藏且超期的记录及其本地图片', { authority: 3 })
    .alias('.清理')
    .action(async () => {
      const n = await library.pruneStaleOccurrences()
      return `清理完成，共移除 ${n} 条记录及其本地图片`
    })
  cmd.subcommand('.stat', '查看本地库统计').alias('.統計', '.统计').action(async () => {
    // 【优化】按状态分别查询，避免一次性拉取全表
    const statuses = ['collected', 'pending_review', 'rejected', 'evicted', 'judge_failed']
    const counts: Record<string, number> = {}

    for (const status of statuses) {
      const rows = await ctx.database.get('sticker_occurrence', { status })
      counts[status] = rows.length
    }

    // 追踪中总数 = 所有状态之和
    const total = Object.values(counts).reduce((a, b) => a + b, 0)

    return [
      `追踪中: ${total}`,
      `已收藏: ${counts['collected'] || 0}`,
      `待审: ${counts['pending_review'] || 0}`,
      `已拒绝: ${counts['rejected'] || 0}`,
      `已淘汰: ${counts['evicted'] || 0}`,
      `判断失败: ${counts['judge_failed'] || 0}`,
      `可发送上限: ${config.maxSendableImages}`,
      `判断超时: ${config.judgeTimeoutMinutes} 分钟`,   // 新增
    ].join('\n')
  })
  cmd.subcommand('.rebuild-vdb', '重建向量索引', { authority: 4 })
    .alias('.向量重建')
    .action(async () => {
      if (!config.enableSemanticMatch) return '语义匹配未启用，无需重建'
      if (!config.embeddingModel) return '未配置 embeddingModel，无法重建'
      const n = await library.rebuildVectorIndex()
      if (n === 0) return '重建完成，但当前收藏库为空（sticker_meta 无记录）'
      return `已重建，共 ${n} 条向量（详情见日志）`
    })
}