# 把旧记忆搬进「勿忘我」

适用于：以前用 aurabot 的 `memories.json`、或任何有 `{ items: [...] }` / 纯文本数组的旧记忆。

## 1. 装插件

```powershell
dsh plugin --profile desktop add @zitayita/dsh-forgetmenot
```

profile 名不是 `desktop` 就换成你自己的。装完重启 DSH 生效。

> 如果报 404：npm 镜像（npmmirror）还没同步刚发布的包，等几分钟再试；或直接用 tarball 地址装：
>
> ```powershell
> dsh plugin --profile desktop add https://registry.npmjs.org/@zitayita/dsh-forgetmenot/-/dsh-forgetmenot-0.1.2.tgz
> ```

## 2. 转旧记忆

aurabot 的条目里 importance 是 0~1、命中时间叫 `lastHit`，和勿忘我（1~5、`lastHitAt`）不同，所以先转一遍：

```powershell
node node_modules\@zitayita\dsh-forgetmenot\docs\from-aurabot.mjs `
  "$env:USERPROFILE\.dsh\plugins-data\aurabot\memories.json" 旧记忆.json
```

（或者直接下载本仓库的 `docs/from-aurabot.mjs` 跑。）它会跳过空文本和重复文本，把 importance 映射到 1~5，`aboutName` 当作「关于谁」，`lastHit` 搬到 `lastHitAt`。

## 3. 导入

在 DSH 会话里说一句「把 `旧记忆.json` 导入勿忘我」（它会调 `memory_import`），或者自己发：

```
memory_import { "path": "C:\\...\\旧记忆.json" }
```

导入结果会告诉你导了多少、跳过多少重复；之后 `memory_list` / `memory_recall` 就能查到。

## 4. 核对与备份

- `memory_list` 看条数和内容；
- `memory_export` 随时导出一份 JSON 备份（默认写进插件数据目录的 `exports/`）；
- 数据文件在 `%USERPROFILE%\.dsh\plugins-data\forgetmenot\memories.json`，卸载/升级都不会删；同目录 `backups/` 每天写一份快照（默认留 14 天）。

## 注意

- **别用 0.1.0**：那一版自动召回会往会话里注入缺少 `source` 的消息，旧版 DSH 加载这种会话会报 `SessionFormatError`。0.1.1 起已改成系统提示动态上下文，不会再写对话消息。
- 一个 DSH 里只装一个记忆插件，别让 aurabot 和勿忘我同时往同一批会话里写记忆，免得两边各记各的。
- 朋友那边如果还是 aurabot：同一时间开一个就够；等勿忘我验完再决定要不要全切。
