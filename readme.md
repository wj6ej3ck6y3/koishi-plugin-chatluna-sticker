# koishi-plugin-chatluna-sticker

[![npm](https://img.shields.io/npm/v/koishi-plugin-chatluna-sticker?style=flat-square)](https://www.npmjs.com/package/koishi-plugin-chatluna-sticker)

更新记录见 [更新日志](./更新日志.md)。

ChatLuna 扩展插件，让模型自主判断、收藏、发送群聊表情包。支持 pHash 去重、多模态模型判断、本地文件存储，以及可选的 embedding 语义匹配。

## 功能

- **自动追踪**：监听群聊中的图片/表情（开启 `collectPrivate` 后也包括私聊），用 64-bit pHash 去重，全局累计出现次数
- **自动收藏**：一张图出现次数达到阈值后，由 ChatLuna 多模态模型判断是否值得收藏为表情包
- **本地库**：图片按 pHash 前两位分桶存本地文件系统，元数据存数据库，不依赖 QQ 收藏夹
- **自主发送**：注册 ChatLuna 工具，AI 根据表达意图自主选图并发送
  - 默认单步模式：`sticker_send(intent)` 直接选图发送
  - 两步模式（开启 `preLLMSelection` 且未启用语义匹配）：先用 `sticker_search(intent)` 取候选，再用 `sticker_send(pHash)` 发送；启用语义匹配时忽略 `preLLMSelection`
  - 工具须以函数调用方式使用，在回复正文里写工具名或参数不会发送任何图片；预设提示词中建议写明这一点
- **语义匹配（可选）**：用 ChatLuna embedding 模型把 `intent` 和表情包描述编码成向量，向量持久化在数据库 `sticker_meta` 表内，启动时加载到纯 JS 内存索引做余弦相似度检索；未启用、模型不可用或未命中时自动回退到关键词匹配
- **过期淘汰**：
  - 未被收藏的追踪记录超过 `occurrenceTtlDays`（默认 10 天）未再出现 → 清理记录与本地图片
  - 已收藏超过 `maxSendableImages`（默认 1000 张）→ 按最后使用时间淘汰最久未使用的
- **崩溃恢复**：判断过程带占用令牌与超时检测，进程崩溃残留的 `judging` 记录会在下次启动或定时扫描时自动重置并重新判断

## 安装

```bash
npm install koishi-plugin-chatluna koishi-plugin-chatluna-sticker
```

插件依赖 `database` 与 `chatluna` 服务。

## 指令

根指令 `sticker` 也可写作 `表情包`；子指令的中文别名可接在 `sticker.` 或 `表情包.` 之后（如 `表情包.統計`）。

| 指令 | 别名 | 说明 | 权限 |
|---|---|---|---|
| `sticker.list -p / -c / -f` | `.列表` | 查看待审 / 已收藏 / 判断失败列表 | 默认 |
| `sticker.send <pHash>` | `.發送` `.发送` | 手动发送指定表情 | 默认 |
| `sticker.stat` | `.統計` `.统计` | 查看本地库统计 | 默认 |
| `sticker.retry <pHash>` | `.重判` | 重试对指定图片的模型判断 | 3 |
| `sticker.retry all`（或 `All`） | `.重判 all` | 后台分批重判全部已收藏表情；被判不合适的会从收藏库移除；保留原使用次数与收藏时间 | 4（在指令内判断） |
| `sticker.prune` | `.清理` | 清理未收藏且超期的记录及其本地图片 | 3 |
| `sticker.retry.error` | `.重判.錯誤` `.重判.错误` | 清除所有判断失败状态，图片再次出现时重新判断 | 4 |
| `sticker.rebuild-vdb` | `.向量重建` | 重建向量索引（需启用语义匹配） | 4 |

> 带参数的指令（如 `retry`）用空格分隔时，后面的词会被当作参数；子指令请用点号连接，例如 `sticker.retry.error`、`表情包.重判.錯誤`。

## 主要配置

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `storageDir` | `data/sticker-library` | 本地图片库目录 |
| `judgeModel` | 无 | 判断是否收藏的 ChatLuna 模型，须支持图片输入 |
| `collectPrivate` | `false` | 是否同时收集私聊图片；开启后私聊图片也可能被收藏并在群聊中发出 |
| `judgeThreshold` | `5` | 图片出现次数达到此值后提交模型判断 |
| `judgeTimeoutMinutes` | `10` | 单次判断超时时间（分钟） |
| `judgeConcurrency` | `3` | 模型判断的最大并发数；批量判断每批张数即此值 |
| `phashThreshold` | `5` | pHash 汉明距离不超过该值视为同一张图 |
| `maxSendableImages` | `1000` | 已收藏图片数量上限 |
| `occurrenceTtlDays` | `10` | 未收藏记录的保留天数 |
| `enableSemanticMatch` | `false` | 是否启用 embedding 语义匹配 |
| `embeddingModel` | 无 | 生成向量的 ChatLuna embedding 模型 |
| `embeddingConcurrency` | `3` | 生成向量的最大并发数 |
| `minSemanticSimilarity` | `0.3` | 余弦相似度最低阈值 |
| `sendCandidatePoolSize` | `100` | 发送时的候选池大小 |
| `preLLMSelection` | `false` | 是否使用两步模式（语义匹配启用时忽略） |
| `preLLMSelectionTopK` | `5` | 两步模式返回的候选数量上限 |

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