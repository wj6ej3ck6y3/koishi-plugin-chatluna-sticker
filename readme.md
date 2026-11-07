# koishi-plugin-chatluna-sticker

[![npm](https://img.shields.io/npm/v/koishi-plugin-chatluna-sticker?style=flat-square)](https://www.npmjs.com/package/koishi-plugin-chatluna-sticker)

ChatLuna 扩展插件，让模型自主判断、收藏、发送群聊表情包。支持 pHash 去重、多模态模型判断、本地文件存储，以及可选的 embedding 语义匹配。

## 功能

- **自动追踪**：监听群聊中的图片/表情，用 64-bit pHash 去重，全局累计出现次数
- **自动收藏**：一张图出现次数达到阈值后，由 ChatLuna 多模态模型判断是否值得收藏为表情包
- **本地库**：图片按 pHash 前两位分桶存本地文件系统，元数据存数据库，不依赖 QQ 收藏夹
- **自主发送**：注册 ChatLuna 工具 `sticker_send`，AI 根据表达意图自主选图并发送
- **语义匹配（可选）**：用 ChatLuna embedding 模型把 `intent` 和表情包描述编码成向量，向量持久化在数据库 `sticker_meta` 表内，启动时加载到纯 JS 内存索引做余弦相似度检索；未启用、模型不可用或未命中时自动回退到关键词匹配
- **过期淘汰**：
  - 未被收藏的追踪记录超过 `occurrenceTtlDays`（默认 10 天）未再出现 → 清理记录与本地图片
  - 已收藏超过 `maxSendableImages`（默认 1000 张）→ 按最后使用时间淘汰最久未使用的
- **崩溃恢复**：判断过程带占用令牌与超时检测，进程崩溃残留的 `judging` 记录会在下次启动或定时扫描时自动重置并重新判断

## 安装

```bash
npm install koishi-plugin-chatluna koishi-plugin-chatluna-sticker
```

## 向量索引设计说明

本插件的语义向量方案参考了 [chatluna-stickerpro](https://github.com/Star-Hikari/chatluna-stickerpro/tree/master) 仓库的设计思路，关键点：

- **向量与元数据同表存储**：每个表情的 embedding 直接作为 `sticker_meta` 表的一行字段（Float32 序列化为 base64）持久化，避免整库快照的一致性问题，单行崩溃不影响其它条目
- **按内容哈希复用**：结合 `embeddingModel` / `embeddingDim` / `embeddingTextHash` 三个字段判断已有向量是否可复用，仅在描述变更或模型切换时重新计算，大幅减少对 embedding 模型的调用
- **纯 JS 内存索引**：进程内用一个纯 JavaScript 实现的向量索引做相似度检索，无 WASM 依赖，天然规避 Rust WASM 的借用冲突
- **增量维护 + 启动零重建**：重启时先从数据库加载已有向量到内存（数千条通常毫秒级完成），仅对缺失或失效的条目后台异步补齐，索引全程可用；正常重启不触发任何模型调用

## 数据持久化

- **图片文件**：按 pHash 前两位分桶存储在本地文件系统（`storageDir` 配置项）
- **表情元数据 + 向量**：数据库 `sticker_meta` 表（`embedding` / `embeddingModel` / `embeddingDim` / `embeddingTextHash` 四个字段）
- **追踪记录**：数据库 `sticker_occurrence` 表

## 关于并发与隔离

本插件**不再依赖任何 WASM 向量库**（如 `luna-vdb`），所有向量操作都是同步的纯 JavaScript 调用，在 Node.js 单线程模型下天然原子，**不再存在** Rust WASM 的借用冲突（`recursive use of an object detected which would lead to unsafe aliasing in rust`）问题，因此今後**无需**安装 `koishi-plugin-isolate-loader`，也**无需**把插件放入独立的 isolated 分组运行。

## 从旧版本升级

如果你从使用 `luna-vdb` 的旧版本升级：

1. **无需手动迁移**：旧的 `sticker_vdb_snapshot` 表会被新代码忽略，可自行删除
2. **首次启动自动补齐**：所有 `sticker_meta` 条目的向量字段为空，插件会在后台异步为已有收藏表情生成向量（受 `embeddingConcurrency` 限制，通常几分钟内完成）
3. **补齐期间语义检索逐步可用**：向量陆续加入内存索引，未命中的请求会自动回退到关键词匹配