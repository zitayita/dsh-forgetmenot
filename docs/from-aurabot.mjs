#!/usr/bin/env node
/**
 * 把 aurabot 旧记忆（~/.dsh/plugins-data/aurabot/memories.json）转成勿忘我能导入的格式。
 *
 * 用法：node from-aurabot.mjs <aurabot 的 memories.json> [输出.json]
 * 之后在会话里让它调用 memory_import { path: "<输出.json>" } 即可。
 */
import { readFileSync, writeFileSync } from 'node:fs'

const [, , input, output] = process.argv
if (!input) {
  console.error('用法: node from-aurabot.mjs <aurabot 的 memories.json> [输出.json]')
  process.exit(1)
}

const parsed = JSON.parse(readFileSync(input, 'utf8'))
const items = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : [])
const out = { version: 1, exportedAt: Date.now(), items: [] }
const seen = new Set()
let skipped = 0

for (const it of items) {
  const text = String((it && it.text) || '').trim()
  if (!text || seen.has(text)) { skipped += 1; continue }
  seen.add(text)
  const rawImp = Number(it.importance)
  const imp = Number.isFinite(rawImp) ? Math.round(rawImp <= 1 ? rawImp * 5 : rawImp) : 3
  out.items.push({
    text: text.slice(0, 600),
    about: String((it && (it.aboutName || it.about)) || '').slice(0, 80),
    tags: Array.isArray(it.tags) ? it.tags : (typeof it.tags === 'string' ? it.tags.split(/[,，]/).filter(Boolean) : []),
    importance: Math.max(1, Math.min(5, imp || 3)),
    at: Number(it.at) || Date.now(),
    hits: Number(it.hits) || 0,
    lastHitAt: Number(it.lastHit || it.lastHitAt) || 0
  })
}

const outPath = output || 'memories-for-import.json'
writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8')
console.log('读入 ' + items.length + ' 条，导出 ' + out.items.length + ' 条（跳过空/重复 ' + skipped + ' 条）→ ' + outPath)
