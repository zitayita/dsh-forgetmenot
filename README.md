# 勿忘我（@zitayita/dsh-forgetmenot）

## 它解决什么

任何 DSH 会话都只有一次对话那么长的记性。换个会话、重启一次、重装一遍，之前聊过的就全没了。
对「养一只 AI 陪着自己」的人来说，那不是不方便，是**它不记得你了**。

这个插件给任意 DSH 会话一个跨会话的长期记忆：存下来、找得回、丢不了。

## 安装

```powershell
dsh plugin --profile desktop add @zitayita/dsh-forgetmenot
```

装完重启 DSH（或在「插件」里重新启用一次）生效。数据默认在 `%USERPROFILE%\.dsh\plugins-data\forgetmenot\`，不随卸载或升级删除。

旧记忆（比如 aurabot 的 `memories.json`）怎么搬进来见 [docs/MIGRATE.md](docs/MIGRATE.md)。

## 它做了什么

| 能力 | 形式 | 说明 |
|---|---|---|
| 常驻规则 | system prompt section，order 12050 | 告诉模型：什么该记、什么不该记、什么时候先查再答、查不到就直说 |
| `memory_remember` | 参数 `text` / `about` / `tags` / `importance` | 存一条完整句子；同一句话重复存会自动合并 |
| `memory_recall` | 参数 `query` / `limit` | 按关键词（中文二元切词 + 英文词）打分找回，带命中计数 |
| `memory_list` | 参数 `limit` / `query` | 看自己到底记得什么（不编造的前提） |
| `memory_forget` | 参数 `id` 或 `query` | 删掉用户要求忘掉的、或记错的；多条匹配会先列出来让你指定 |
| `memory_export` / `memory_import` | 参数可选 `path` / 必填 `path` | 导出成 JSON、在另一台机器导入（按文本去重） |
| 自动召回 | `systemPrompt.context`（动态上下文） | 装配系统提示时拿用户这句话去翻记忆，沾边的把几条相关记忆放进系统提示的动态上下文里（标着「【勿忘我·想起的事】」）；**不会产生对话消息**，聊天记录里看不到，也不会写进会话日志 |
| 自动写入 | `agent/pre-step` | 用户说「记住 / 记一下 / 别忘了」时把这句话存下来（重要度 4，标签「自动」） |

## 怎么做到「丢不了」

- **数据在 `DSH_HOME` 里**：默认 `%USERPROFILE%\.dsh\plugins-data\forgetmenot\memories.json`，不在安装目录、不在临时目录，升级或重装 DSH 不会动它。
- **每日快照**：每次写入时，如果当天还没做过快照，就把整份数据存进 `backups\memories-YYYY-MM-DD.json`；默认保留最近 14 份。
- **原子写入**：先写 `memories.json.tmp` 再改名，写到一半断电也不会留下半个文件。
- **随时可搬**：`memory_export` 出 JSON，`memory_import` 进新机器；一份文件就是全部。

## 配置

写在 `cordis.patch.yml` 的 `config` 下，全部可选：

```yaml
- insert:
    - id: forgetmenot
      name: "@zitayita/dsh-forgetmenot"
      config:
        autoRecall: true          # 自动召回开关
        autoCapture: true         # 自动记「记住…」类消息
        maxItems: 500             # 最多保留多少条，超出按重要度/时间淘汰
        autoRecallCount: 3        # 每轮最多想起几条
        autoRecallThreshold: 1.5  # 自动召回门槛；问「还记得…」类问题时自动放宽
        snapshotKeep: 14          # 每日快照保留份数
        promptRule: true          # 是否注入常驻规则
        dataDir: ''               # 自定义数据目录；留空用默认
```

## 使用

装好后正常对话即可。也可以显式地要求：

- 「记住：我喜欢吃草莓」
- 「你还记得我喜欢吃什么吗」
- 「忘掉关于草莓的那条」

## 边界与限制

- **召回是关键词打分，不是向量检索**：中文按二元切词、英文按词，够用、零依赖、可解释；但它不会「理解近义词」。以后要升级成向量，数据结构已留好扩展位。
- **自动写入只认「记住 / 记一下 / 别忘了」这类明确说法**，不会偷偷把每句话都存下来；要更聪明地提炼需要再接一层 LLM 调用，本版本不做。
- **自动召回是提醒不是答案**：注入的「想起的事」是给你参考的，模型仍可能忽略或记错；要准确的答复请用 `memory_recall`。
- **自动召回不写对话**：0.1.1 起改为系统提示里的动态上下文——DSH 会把它按自带的 `<system-reminder>` 通道交给模型（和它自己的工作目录/时间提醒同一条路），不会多出一条聊天消息，也不会打断你（旧版会往会话里注入一条带「【勿忘我」前缀的用户消息，已移除）。
- 记忆是**全局的**，不分会话；需要分项目请用 `about` / `tags` 自己区分，或改 `dataDir` 另开一份。
- 不联网、不上传；任何内部异常只写日志，不影响宿主进程。

## 许可

MIT
