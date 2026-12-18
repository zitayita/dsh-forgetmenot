/**
 * dsh-forgetmenot — 「勿忘我」
 *
 * 给任何 DSH 会话一个跨会话的长期记忆：记得住、找得回、丢不了。
 *
 * 它做四件事：
 *   1. 一条常驻提示词规则：什么时候该记、怎么查、别编。
 *   2. 六个工具：memory_remember / memory_recall / memory_list /
 *      memory_forget / memory_export / memory_import。
 *   3. 自动召回：每一步装配系统提示时，拿用户这句话去记忆里翻一翻，
 *      有沾边的就把几条相关记忆放进【系统提示的动态上下文】里
 *      （只提醒，不替他回答；不产生任何对话消息，所以不会污染会话日志）。
 *   4. 自动写入：用户说了「记住 / 记一下 / 别忘了」时，把那句话存下来。
 *
 * 为「丢记忆」而生的设计：
 *   - 数据在 DSH_HOME 里（不在安装目录、不在临时目录），升级/重装都不动。
 *   - 每次写入前按天做快照（backups/），默认留 14 份。
 *   - 写入走临时文件 + 改名，断电不会写坏一半。
 *   - 可以随时 export 成 JSON，换机器 import 回来。
 *
 * 原则：任何异常只写日志，绝不让宿主进程挂掉；不联网、不硬编码路径。
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

const RULE = `## 勿忘我（你的长期记忆）

你有一套跨会话的长期记忆，记下来就能在以后的会话里想起来。它不会自动全知，要靠你主动维护：

- **该记**：用户告诉你关于他自己的事（名字、身份、关系、喜好、忌口、生日、考试/工作安排），你们之间的约定，他明确让你「记住」的事，或任何以后还用得上的结论 —— 调用 \`memory_remember\` 记下来。text 写成一句完整的话（如「主人喜欢吃草莓」），不要只写几个词；about 写这件事关于谁/什么；importance 1~5（3 普通，5 很重要）。
- **不该记**：一次性的闲聊、当时的情绪、你刚说了什么、用户问了什么这种过程性内容。不要记流水账，也不要每轮都记。
- **该查**：用户问到你「之前」可能听他说过的事，或你自己想不起来时，先 \`memory_recall\` 查一下再回答。查不到就直说记不得，别编。
- **该忘**：用户说「忘掉/删掉 X」时调用 \`memory_forget\`；记错了就删掉重记。
- 记忆里没有的信息，不要假装记得。引用记忆时用自然的口吻，不要逐条念档案。`

const AB_PREFIX = '【勿忘我'
const RECALL_HINT = /(记得|记住|记一下|还记得|忘|上次|之前|以前|说过|我是谁|我叫|我喜欢|我习惯|我讨厌|你了解我|我的|我们)/
const CAPTURE_HINT = /(记住|记一下|记着|别忘了|不要忘|别忘)/

function safeLog(ctx, level, message) {
  try {
    if (ctx && typeof ctx.logger === 'function') {
      const logger = ctx.logger('forgetmenot')
      if (logger && typeof logger[level] === 'function') {
        logger[level](message)
        return
      }
    }
  } catch { /* 日志失败不能影响主流程 */ }
  try { console.log('[forgetmenot] ' + message) } catch { /* ignore */ }
}

function textOfMessage(message) {
  try {
    const content = message && message.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .filter((part) => part && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n')
    }
  } catch { /* ignore */ }
  return ''
}

function tokenize(text) {
  const out = new Set()
  try {
    const s = String(text || '').toLowerCase()
    const words = s.match(/[a-z0-9_]{2,}/g) || []
    for (const w of words) out.add(w)
    const cjk = s.replace(/[^\u4e00-\u9fff]/g, '')
    for (let i = 0; i + 1 < cjk.length; i += 1) out.add(cjk.slice(i, i + 2))
  } catch { /* ignore */ }
  return [...out]
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

export const inject = ['systemPrompt', 'tools']

export function apply(ctx, config) {
  const cfg = Object.assign({
    dataDir: '',
    maxItems: 500,
    snapshotKeep: 14,
    autoRecall: true,
    autoRecallCount: 3,
    autoRecallThreshold: 1.5,
    autoCapture: true,
    promptRule: true,
    ruleOrder: 12050,
    recallOrder: 11500
  }, config || {})

  const dataDir = cfg.dataDir ? String(cfg.dataDir) : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugins-data', 'forgetmenot')
  const storePath = join(dataDir, 'memories.json')
  const backupDir = join(dataDir, 'backups')
  const exportDir = join(dataDir, 'exports')

  const state = {
    items: [],
    updatedAt: 0,
    lastSnapshot: '',
    lastHitSig: '', // 上次为自动召回记过命中的内容签名
    writes: 0
  }

  function ensureDir(dir) {
    try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
  }

  function safeRead() {
    try {
      if (!existsSync(storePath)) return null
      const raw = readFileSync(storePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && Array.isArray(parsed.items)) return parsed
    } catch (error) {
      safeLog(ctx, 'warn', '读取记忆失败：' + (error && error.message))
    }
    return null
  }

  function save() {
    try {
      ensureDir(dataDir)
      ensureDir(backupDir)
      const now = Date.now()
      state.updatedAt = now
      const body = JSON.stringify({ version: 1, updatedAt: now, items: state.items })
      const tmp = storePath + '.tmp'
      writeFileSync(tmp, body, 'utf8')
      try { renameSync(tmp, storePath) } catch { writeFileSync(storePath, body, 'utf8') }
      state.writes += 1
      const day = new Date(now).toISOString().slice(0, 10)
      if (day !== state.lastSnapshot) {
        state.lastSnapshot = day
        try {
          writeFileSync(join(backupDir, 'memories-' + day + '.json'), body, 'utf8')
          const files = readdirSync(backupDir).filter((name) => name.startsWith('memories-') && name.endsWith('.json')).sort()
          while (files.length > cfg.snapshotKeep) {
            const stale = files.shift()
            try { unlinkSync(join(backupDir, stale)) } catch { /* ignore */ }
          }
        } catch (error) {
          safeLog(ctx, 'warn', '快照失败：' + (error && error.message))
        }
      }
    } catch (error) {
      safeLog(ctx, 'warn', '保存记忆失败：' + (error && error.message))
    }
  }

  // ---- 载入 ------------------------------------------------------------
  try {
    ensureDir(dataDir)
    const loaded = safeRead()
    if (loaded) {
      state.items = loaded.items.filter((item) => item && typeof item.text === 'string' && item.text.trim())
      state.updatedAt = Number(loaded.updatedAt) || 0
      const today = new Date().toISOString().slice(0, 10)
      try {
        const names = readdirSync(backupDir).filter((name) => name.startsWith('memories-'))
        state.lastSnapshot = names.some((n) => n.includes(today)) ? today : ''
      } catch { state.lastSnapshot = '' }
      safeLog(ctx, 'info', '已载入 ' + state.items.length + ' 条记忆：' + storePath)
    } else {
      safeLog(ctx, 'info', '还没有记忆文件，将在第一次写入时创建：' + storePath)
    }
  } catch (error) {
    safeLog(ctx, 'warn', '初始化记忆失败：' + (error && error.message))
  }

  // ---- 工具函数 --------------------------------------------------------
  function findDuplicate(text) {
    const needle = String(text || '').trim()
    if (!needle) return null
    return state.items.find((item) => item.text.trim() === needle) || null
  }

  function capItems() {
    while (state.items.length > cfg.maxItems) {
      let dropIndex = 0
      let dropScore = Number.POSITIVE_INFINITY
      for (let i = 0; i < state.items.length; i += 1) {
        const item = state.items[i]
        const score = (Number(item.importance) || 3) * 1e12 + (Number(item.at) || 0)
        if (score < dropScore) { dropScore = score; dropIndex = i }
      }
      state.items.splice(dropIndex, 1)
    }
  }

  function addMemory(input, source) {
    const text = String((input && input.text) || '').trim().slice(0, 600)
    if (!text) return { ok: false, reason: 'empty-text' }
    const dup = findDuplicate(text)
    if (dup) {
      if (input && input.importance !== undefined) dup.importance = clampInt(input.importance, 1, 5, Number(dup.importance) || 3)
      if (input && input.about) dup.about = String(input.about).slice(0, 80)
      if (input && input.tags) dup.tags = normalizeTags(input.tags)
      dup.at = Date.now()
      save()
      return { ok: true, id: dup.id, duplicate: true, total: state.items.length }
    }
    const item = {
      id: randomBytes(5).toString('hex'),
      text,
      about: String((input && input.about) || '').slice(0, 80),
      tags: normalizeTags(input && input.tags),
      importance: clampInt(input && input.importance, 1, 5, 3),
      source: source || 'tool',
      at: Date.now(),
      hits: 0,
      lastHitAt: 0
    }
    state.items.push(item)
    capItems()
    save()
    return { ok: true, id: item.id, duplicate: false, total: state.items.length }
  }

  function normalizeTags(tags) {
    if (!tags) return []
    const raw = Array.isArray(tags) ? tags.join(',') : String(tags)
    return raw.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean).slice(0, 8)
  }

  function scoreItem(item, tokens, queryText) {
    let score = 0
    const hay = (item.text + ' ' + (item.about || '') + ' ' + (item.tags || []).join(' ')).toLowerCase()
    for (const token of tokens) {
      if (token && hay.includes(token)) score += 1
    }
    if (queryText && (item.about || '') && queryText.includes(item.about)) score += 0.5
    score += ((Number(item.importance) || 3) / 5) * 0.4
    score += Math.min(0.3, (Number(item.hits) || 0) * 0.05)
    return score
  }

  function search(query, limit, minScore) {
    const tokens = tokenize(query)
    if (!tokens.length) return []
    const scored = state.items
      .map((item) => ({ item, score: scoreItem(item, tokens, query) }))
      .filter((entry) => entry.score >= minScore)
      .sort((a, b) => b.score - a.score || (Number(b.item.at) || 0) - (Number(a.item.at) || 0))
    return scored.slice(0, limit)
  }

  function markHit(items) {
    const now = Date.now()
    for (const item of items) {
      item.hits = (Number(item.hits) || 0) + 1
      item.lastHitAt = now
    }
  }

  function exportTo(filePath) {
    ensureDir(exportDir)
    const target = filePath || join(exportDir, 'forgetmenot-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json')
    ensureDir(dirname(target))
    const payload = { version: 1, exportedAt: new Date().toISOString(), items: state.items }
    writeFileSync(target, JSON.stringify(payload, null, 2), 'utf8')
    return target
  }

  // ---- 1. 常驻规则 ----------------------------------------------------
  try {
    if (cfg.promptRule && ctx && ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      ctx.systemPrompt.section({ name: 'forgetmenot:rule', order: cfg.ruleOrder, text: RULE })
    } else {
      safeLog(ctx, 'warn', 'systemPrompt 不可用，跳过提示词规则')
    }
  } catch (error) {
    safeLog(ctx, 'warn', '注册提示词规则失败：' + (error && error.message))
  }

  // ---- 1.5 动态上下文：自动召回（静默，进系统提示，不产生对话消息）------
  try {
    if (cfg.autoRecall && ctx && ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
      ctx.systemPrompt.context({
        name: 'forgetmenot:recall',
        order: cfg.recallOrder,
        interpolate: false,
        text: (assembleContext) => {
          try {
            const session = assembleContext && assembleContext.session
            const messages = session && typeof session.deriveMessages === 'function' ? session.deriveMessages() : []
            const userText = lastUserText(messages)
            if (!userText) return ''
            const recall = recallBlock(userText)
            if (!recall) return ''
            if (state.lastHitSig !== recall.block) {
              state.lastHitSig = recall.block
              markHit(recall.items)
              save()
            }
            return recall.block
          } catch (error) {
            safeLog(ctx, 'warn', '动态召回失败：' + (error && error.message))
            return ''
          }
        }
      })
    } else if (cfg.autoRecall) {
      safeLog(ctx, 'warn', 'systemPrompt.context 不可用，自动召回不可用（仍可用 memory_recall 工具手动查）')
    }
  } catch (error) {
    safeLog(ctx, 'warn', '注册动态召回失败：' + (error && error.message))
  }

  // ---- 2. 工具 --------------------------------------------------------
  const toolDefinitions = [
    {
      name: 'memory_remember',
      description: 'Save a long-term memory: a fact about the user, a preference, a promise, or a conclusion worth keeping across sessions. Write text as one complete sentence (e.g. "主人喜欢吃草莓"). Do not log trivia or process chatter.',
      parameters: {
        text: { type: 'string', required: true, description: 'The memory itself, one complete sentence.' },
        about: { type: 'string', description: 'Who or what it is about, e.g. "主人", "工作", "朋友的猫".' },
        tags: { type: 'string', description: 'Comma-separated tags, e.g. "饮食,喜好".' },
        importance: { type: 'integer', description: '1-5, 3 = normal, 5 = very important.' }
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            id: { type: 'string' },
            duplicate: { type: 'boolean' },
            total: { type: 'integer' }
          },
          additionalProperties: true
        },
        render: (_args, value) => [{ type: 'text', text: value && value.ok ? '记下了（' + (value.duplicate ? '和已有的合并了' : '新的') + '，共 ' + String(value.total) + ' 条）' : '没记下：' + String((value && value.reason) || '未知原因') }]
      },
      execute(args) {
        const result = addMemory(args, 'tool')
        if (result.ok) safeLog(ctx, 'info', '记住：' + String((args && args.text) || '').slice(0, 80))
        return result
      }
    },
    {
      name: 'memory_recall',
      description: 'Search your long-term memories for something the user said or you decided earlier. Call this before answering questions about the user, the past, or "do you remember".',
      parameters: {
        query: { type: 'string', required: true, description: 'What you are trying to remember.' },
        limit: { type: 'integer', description: 'How many matches to return, default 5.' }
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            found: { type: 'integer' },
            items: { type: 'array', items: { type: 'object', additionalProperties: true } }
          },
          additionalProperties: true
        },
        render: (_args, value) => {
          const items = (value && value.items) || []
          if (!items.length) return [{ type: 'text', text: '没翻到相关的记忆。' }]
          const lines = items.map((item) => '- [' + item.id + '] ' + item.text + (item.about ? '（关于' + item.about + '）' : ''))
          return [{ type: 'text', text: lines.join('\n') }]
        }
      },
      execute(args) {
        const query = String((args && args.query) || '')
        const limit = clampInt(args && args.limit, 1, 20, 5)
        const hits = search(query, limit, 0.9)
        markHit(hits.map((h) => h.item))
        if (hits.length) save()
        return {
          query,
          found: hits.length,
          items: hits.map(({ item, score }) => ({ id: item.id, text: item.text, about: item.about, tags: item.tags, importance: item.importance, at: item.at, score: Math.round(score * 100) / 100 }))
        }
      }
    },
    {
      name: 'memory_list',
      description: 'List recent or all long-term memories. Use it to see what you actually remember (and what you do not).',
      parameters: {
        limit: { type: 'integer', description: 'How many to list, default 20.' },
        query: { type: 'string', description: 'Optional filter keyword.' }
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            total: { type: 'integer' },
            items: { type: 'array', items: { type: 'object', additionalProperties: true } }
          },
          additionalProperties: true
        },
        render: (_args, value) => {
          const items = (value && value.items) || []
          if (!items.length) return [{ type: 'text', text: '一条记忆都没有。' }]
          const lines = items.map((item) => '- [' + item.id + '] ' + item.text + '（' + (item.about || '未标注') + '，重要度 ' + String(item.importance) + '，' + new Date(Number(item.at) || 0).toISOString().slice(0, 10) + '）')
          return [{ type: 'text', text: lines.join('\n') }]
        }
      },
      execute(args) {
        const limit = clampInt(args && args.limit, 1, 100, 20)
        const query = String((args && args.query) || '').trim()
        let items = [...state.items]
        if (query) {
          const tokens = tokenize(query)
          items = items.filter((item) => tokens.some((t) => (item.text + ' ' + (item.about || '') + ' ' + (item.tags || []).join(' ')).toLowerCase().includes(t)))
        }
        items.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
        return {
          total: state.items.length,
          items: items.slice(0, limit).map((item) => ({ id: item.id, text: item.text, about: item.about, tags: item.tags, importance: item.importance, at: item.at }))
        }
      }
    },
    {
      name: 'memory_forget',
      description: 'Delete a memory the user asked to forget, or a wrong one. Give id if known, otherwise query (text keyword).',
      parameters: {
        id: { type: 'string', description: 'Memory id, from memory_recall or memory_list.' },
        query: { type: 'string', description: 'Text keyword when the id is unknown.' }
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            deleted: { type: 'integer' },
            candidates: { type: 'array', items: { type: 'object', additionalProperties: true } },
            total: { type: 'integer' }
          },
          additionalProperties: true
        },
        render: (_args, value) => {
          if (value && value.deleted > 0) return [{ type: 'text', text: '删掉了 ' + String(value.deleted) + ' 条，还剩 ' + String(value.total) + ' 条。' }]
          const c = (value && value.candidates) || []
          if (c.length) return [{ type: 'text', text: '没删，因为匹配到多条，请用 id 指定：\n' + c.map((item) => '- [' + item.id + '] ' + item.text).join('\n') }]
          return [{ type: 'text', text: '没找到要删的记忆。' }]
        }
      },
      execute(args) {
        const id = String((args && args.id) || '').trim()
        const query = String((args && args.query) || '').trim()
        let index = -1
        if (id) index = state.items.findIndex((item) => item.id === id)
        if (index < 0 && query) {
          const matches = state.items.map((item, i) => ({ item, i })).filter(({ item }) => item.text.includes(query))
          if (matches.length === 1) index = matches[0].i
          else if (matches.length > 1) {
            return { ok: false, deleted: 0, total: state.items.length, candidates: matches.map(({ item }) => ({ id: item.id, text: item.text })) }
          }
        }
        if (index < 0) return { ok: false, deleted: 0, total: state.items.length, candidates: [] }
        const removed = state.items.splice(index, 1)[0]
        save()
        safeLog(ctx, 'info', '忘掉：' + removed.text.slice(0, 80))
        return { ok: true, deleted: 1, total: state.items.length, candidates: [] }
      }
    },
    {
      name: 'memory_export',
      description: 'Export all memories to a JSON file for backup or moving to another machine.',
      parameters: {
        path: { type: 'string', description: 'Target file path; default goes under the plugin data directory exports/.' }
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            path: { type: 'string' },
            count: { type: 'integer' }
          },
          additionalProperties: true
        },
        render: (_args, value) => [{ type: 'text', text: value && value.ok ? '导出 ' + String(value.count) + ' 条到：' + value.path : '导出失败：' + String((value && value.reason) || '未知原因') }]
      },
      execute(args) {
        try {
          const filePath = exportTo(args && args.path ? String(args.path) : '')
          return { ok: true, path: filePath, count: state.items.length }
        } catch (error) {
          return { ok: false, reason: error && error.message }
        }
      }
    },
    {
      name: 'memory_import',
      description: 'Import memories from a JSON file produced by memory_export (or an array of strings). Existing identical texts are skipped.',
      parameters: {
        path: { type: 'string', required: true, description: 'Path to the JSON file.' }
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            imported: { type: 'integer' },
            skipped: { type: 'integer' },
            total: { type: 'integer' }
          },
          additionalProperties: true
        },
        render: (_args, value) => [{ type: 'text', text: value && value.ok ? '导入 ' + String(value.imported) + ' 条（跳过重复 ' + String(value.skipped) + ' 条），共 ' + String(value.total) + ' 条' : '导入失败：' + String((value && value.reason) || '未知原因') }]
      },
      execute(args) {
        try {
          const filePath = String((args && args.path) || '')
          if (!filePath || !existsSync(filePath)) return { ok: false, imported: 0, skipped: 0, total: state.items.length, reason: '文件不存在' }
          const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
          const incoming = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : [])
          let imported = 0
          let skipped = 0
          for (const entry of incoming) {
            const text = typeof entry === 'string' ? entry : (entry && entry.text)
            if (!text || !String(text).trim()) { skipped += 1; continue }
            if (findDuplicate(String(text))) { skipped += 1; continue }
            const item = typeof entry === 'object' ? entry : { text }
            state.items.push({
              id: randomBytes(5).toString('hex'),
              text: String(text).trim().slice(0, 600),
              about: String((item && item.about) || '').slice(0, 80),
              tags: normalizeTags(item && item.tags),
              importance: clampInt(item && item.importance, 1, 5, 3),
              source: 'import',
              at: Number(item && item.at) || Date.now(),
              hits: Number(item && item.hits) || 0,
              lastHitAt: Number(item && item.lastHitAt) || 0
            })
            imported += 1
          }
          if (imported) { capItems(); save() }
          return { ok: true, imported, skipped, total: state.items.length }
        } catch (error) {
          return { ok: false, imported: 0, skipped: 0, total: state.items.length, reason: error && error.message }
        }
      }
    }
  ]

  try {
    if (ctx && ctx.tools && typeof ctx.tools.register === 'function') {
      for (const definition of toolDefinitions) {
        try { ctx.tools.register(definition) } catch (error) {
          safeLog(ctx, 'warn', '注册工具 ' + definition.name + ' 失败：' + (error && error.message))
        }
      }
    } else {
      safeLog(ctx, 'warn', 'tools 不可用，跳过工具注册')
    }
  } catch (error) {
    safeLog(ctx, 'warn', '工具注册整体失败：' + (error && error.message))
  }

  // ---- 3. 自动写入（agent/pre-step）-----------------------------------
  function lastUserText(messages) {
    if (!Array.isArray(messages)) return ''
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]
      if (!message || message.role !== 'user') continue
      const text = textOfMessage(message).trim()
      if (!text) continue
      if (text.startsWith(AB_PREFIX)) continue
      if (text.startsWith('<system-reminder>')) continue
      return text
    }
    return ''
  }

  function recallBlock(userText, excludeIds) {
    const hint = RECALL_HINT.test(userText)
    const minScore = hint ? cfg.autoRecallThreshold * 0.7 : cfg.autoRecallThreshold
    let hits = search(userText, cfg.autoRecallCount, minScore)
    if (excludeIds && excludeIds.size) hits = hits.filter(({ item }) => !excludeIds.has(item.id))
    if (!hits.length) return null
    const lines = hits.map(({ item }) => '- ' + item.text + (item.about ? '（关于' + item.about + '）' : ''))
    return {
      block: AB_PREFIX + '·想起的事】下面是你记忆里与当前话题相关的条目。仅供参考，不要逐条复述，也不要说「我记得你…」；不确定的就先查 memory_recall：\n' + lines.join('\n'),
      items: hits.map(({ item }) => item)
    }
  }

  try {
    if (cfg.autoCapture && ctx && typeof ctx.on === 'function') {
      ctx.on('agent/pre-step', function forgetmenotPreStep(decision, next) {
        try {
          const messages = (decision && decision.messages) || []
          const userText = lastUserText(messages)
          if (userText && CAPTURE_HINT.test(userText) && userText.length <= 400) {
            if (!findDuplicate(userText)) {
              const saved = addMemory({ text: userText, about: '', tags: '自动', importance: 4 }, 'auto')
              if (saved && saved.id) safeLog(ctx, 'info', '自动记下：' + userText.slice(0, 60))
            }
          }
        } catch (error) {
          safeLog(ctx, 'warn', 'pre-step 处理失败：' + (error && error.message))
        }
        return typeof next === 'function' ? next() : undefined
      })
    }
  } catch (error) {
    safeLog(ctx, 'warn', '挂载 pre-step 失败：' + (error && error.message))
  }

  safeLog(ctx, 'info', '勿忘我就绪：' + state.items.length + ' 条记忆，数据在 ' + storePath)
}
