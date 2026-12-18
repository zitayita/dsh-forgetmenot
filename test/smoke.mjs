// 本地冒烟测试：不依赖 DSH 宿主，用假 ctx 跑一遍插件的全部路径。
// 运行：node test/smoke.mjs
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert'

const dir = mkdtempSync(join(tmpdir(), 'forgetmenot-'))
const state = { tools: new Map(), section: null, context: null, handlers: [], logs: [] }
const ctx = {
  logger(name) {
    return {
      info: (m) => state.logs.push('info ' + m),
      warn: (m) => state.logs.push('warn ' + m)
    }
  },
  systemPrompt: {
    section: (s) => { state.section = s },
    context: (c) => { state.context = c }
  },
  tools: { register: (def) => state.tools.set(def.name, def) },
  on: (event, fn) => { state.handlers.push({ event, fn }) }
}

const mod = await import('../index.js')
assert.ok(Array.isArray(mod.inject) && mod.inject.includes('tools'), 'export inject')
assert.ok(mod.inject.includes('systemPrompt'), 'export inject systemPrompt')
mod.apply(ctx, { dataDir: dir, autoRecall: true, autoCapture: true })

// 1. 规则 + 工具
assert.ok(state.section && state.section.text.includes('memory_remember'), '规则已注册')
assert.strictEqual(state.tools.size, 6, '6 个工具')
for (const name of ['memory_remember', 'memory_recall', 'memory_list', 'memory_forget', 'memory_export', 'memory_import']) {
  assert.ok(state.tools.has(name), '缺少工具 ' + name)
}

const tool = (name) => state.tools.get(name).execute

// 2. 记 + 去重
let r = await tool('memory_remember')({ text: '主人喜欢吃草莓', about: '主人', tags: '饮食,喜好', importance: 4 })
assert.ok(r.ok && r.duplicate === false && r.id, '记住成功')
r = await tool('memory_remember')({ text: '主人喜欢吃草莓' })
assert.ok(r.duplicate === true, '重复合并')
r = await tool('memory_remember')({ text: '主人的猫叫汤圆' })
assert.ok(r.ok && r.duplicate === false, '第二条')
r = await tool('memory_remember')({ text: '' })
assert.ok(r.ok === false, '空文本拒绝')

// 3. 召回
r = await tool('memory_recall')({ query: '我喜欢吃什么' })
assert.ok(r.found >= 1 && r.items[0].text.includes('草莓'), '关键词召回命中：' + JSON.stringify(r.items))
console.log('recall:', r.items.map((i) => i.text + ' (' + i.score + ')').join(' | '))

// 4. 列表
r = await tool('memory_list')({})
assert.ok(r.total === 2 && r.items.length === 2, '列表 2 条')

// 5. 动态上下文：自动召回（静默进系统提示，不往会话里写任何消息）
assert.ok(state.context && state.context.name === 'forgetmenot:recall', '召回上下文已注册')
assert.strictEqual(typeof state.context.text, 'function', '上下文按需求值')
const say = (text) => state.context.text({ session: { deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text }] }] } })
const auto = say('你还记得我喜欢吃什么吗')
assert.ok(auto.includes('草莓'), '动态召回命中：' + auto.slice(0, 60))
assert.ok(auto.startsWith('【勿忘我'), '带标记')
console.log('context:', auto.slice(0, 120).replace(/\n/g, ' '))
assert.strictEqual(say('今天天气不错'), '', '不相关的话不召回')
assert.strictEqual(state.context.text({}), '', '没有会话时不召回')
const hitsBefore = JSON.parse(readFileSync(join(dir, 'memories.json'), 'utf8')).items.find((i) => i.text.includes('草莓')).hits
say('你还记得我喜欢吃什么吗')
const hitsAfter = JSON.parse(readFileSync(join(dir, 'memories.json'), 'utf8')).items.find((i) => i.text.includes('草莓')).hits
assert.strictEqual(hitsAfter, hitsBefore, '同一内容不重复记命中')

// 6. pre-step：只做自动写入「记住…」，绝不往会话里注入消息
const preStep = state.handlers.find((h) => h.event === 'agent/pre-step').fn
let nextCalled = 0
let injectedCount = 0
await preStep({ messages: [{ role: 'user', content: [{ type: 'text', text: '记住：我生日是农历八月十五' }] }], agent: { id: 'agent-2', inject: async () => { injectedCount += 1 } } }, () => { nextCalled += 1 })
assert.strictEqual(nextCalled, 1, 'next 被调用')
assert.strictEqual(injectedCount, 0, 'pre-step 不再往会话里注入消息')
r = await tool('memory_list')({})
assert.ok(r.total === 3, '自动写入 1 条，共 3 条')
assert.ok(r.items.some((i) => i.text.includes('八生日') || i.text.includes('我生日是农历八月十五')), '自动写入内容')

// 7. 忘：按关键词（多条匹配 → 先列候选，不删）
r = await tool('memory_forget')({ query: '主人' })
assert.ok(r.ok === false && r.candidates.length === 2, '多条匹配列候选')
// 按 id 删
const id = r.candidates[0].id
r = await tool('memory_forget')({ id })
assert.ok(r.ok === true && r.deleted === 1 && r.total === 2, '按 id 删除')

// 8. 导出 + 导入（新目录）
const exported = await tool('memory_export')({ path: join(dir, 'backup.json') })
assert.ok(exported.ok && existsSync(exported.path), '导出')
const dir2 = mkdtempSync(join(tmpdir(), 'forgetmenot2-'))
const state2 = { tools: new Map(), handlers: [], inject: null }
mod.apply({
  logger: () => ({ info() {}, warn() {} }),
  systemPrompt: { section() {} },
  tools: { register: (def) => state2.tools.set(def.name, def) },
  on: () => {}
}, { dataDir: dir2, autoRecall: false, autoCapture: false })
const imported = await state2.tools.get('memory_import').execute({ path: exported.path })
assert.ok(imported.ok && imported.imported === 2, '导入 2 条：' + JSON.stringify(imported))
const importedAgain = await state2.tools.get('memory_import').execute({ path: exported.path })
assert.ok(importedAgain.ok && importedAgain.imported === 0 && importedAgain.skipped === 2, '重复导入跳过')

// 9. 文件落盘 + 快照
const raw = JSON.parse(readFileSync(join(dir, 'memories.json'), 'utf8'))
assert.ok(raw.version === 1 && Array.isArray(raw.items), '文件结构')
assert.ok(existsSync(join(dir, 'backups')), 'backups 目录存在')
assert.ok(readFileSync(join(dir, 'memories.json'), 'utf8').length > 0, '文件可读')

console.log('全部通过 ✓  日志样本：', state.logs.slice(0, 3).join(' / '))
rmSync(dir, { recursive: true, force: true })
rmSync(dir2, { recursive: true, force: true })
