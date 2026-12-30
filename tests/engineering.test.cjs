'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { check } = require('../scripts/check.cjs')

const original = 'EverDot-项目完整形态-v1.md'
const workflow = '.github/workflows/engineering.yml'
const ui = '.agents/skills/code-review/agents/openai.yaml'
const version = process.versions.node
const { spawnSync } = require('node:child_process')
const { tmpdir } = require('node:os')

// Model a checkout with no access to the private document, even on its owner's PC.
function checkout(file) {
  assert.notEqual(path.posix.normalize(file).toLowerCase(), original.toLowerCase(),
    '公共检查试图读取私有原文')
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n')
}

function changed(file, from, to) {
  const before = checkout(file)
  const after = before.replace(from, to)
  assert.notEqual(after, before, '模拟变更未命中 ' + file)
  return name => name === file ? after : checkout(name)
}

test('公共检查只需要共享基线，不能读取私有原文', () => {
  assert.doesNotThrow(() => check(checkout, version))
  assert.throws(() => check(f => f === 'docs/architecture.md' ? null : checkout(f), version),
    /共享架构基线/)
  assert.throws(() => check(changed('README.md', 'docs/architecture.md', original), version),
    /README.md 引用无效/)
})

test('在读取前拒绝原文的大小写变体和归一化后的相对路径', () => {
  for (const target of [original.toLowerCase(), original.toUpperCase(), 'docs/../'+original.toLowerCase()+'#section']) {
    const read = changed('README.md', /$/, '\n[原文]('+target+')')
    assert.throws(() => check(read, version), /README.md 引用无效/)
  }
})

test('私有原文必须由项目规则实际忽略，后续反向规则不能抵消保护', () => {
  const removed = changed('.gitignore', '/'+original, '')
  assert.throws(() => check(removed, version), /缺少忽略项/)
  for (const exception of ['!*.md', '!/'+original]) {
    const read = changed('.gitignore', /$/, '\n'+exception+'\n')
    assert.throws(() => check(read, version), /私有原文未被 Git 忽略/)
  }
  const restored = changed('.gitignore', /$/, '\n!*.md\n/'+original+'\n')
  assert.doesNotThrow(() => check(restored, version))
})

test('缺少任一核心 Skill 时工程检查失败', () => {
  for (const name of ['feature-development', 'code-review']) {
    const missing = '.agents/skills/' + name + '/SKILL.md'
    assert.throws(() => check(f => f === missing ? null : checkout(f), version), /缺少或为空/)
  }
})

test('审查策略必须由入口直接引用且内容可读', () => {
  const skill = '.agents/skills/code-review/'
  assert.throws(() => check(changed(skill+'SKILL.md', '(references/review-policy.md)', ''), version),
    /缺少审查路由 review-policy/)
  assert.throws(() => check(f => f === skill+'references/review-policy.md' ? null : checkout(f), version),
    /缺失引用 references\/review-policy.md/)
})

const reviewSkill = '.agents/skills/code-review/SKILL.md'
const checklist = '.agents/skills/code-review/references/review-checklist.md'
const sections = ['业务逻辑','安全性','并发与一致性','性能','异常处理','架构合理性']

test('审查清单必须存在且内容可读', () => {
  assert.throws(() => check(f => f === checklist ? null : checkout(f), version), /缺失引用 references\/review-checklist\.md/)
  assert.throws(() => check(f => f === checklist ? '' : checkout(f), version), /审查清单章节缺失/)
})

test('审查清单必须保留全部六个精确章节及条款', () => {
  for (const title of sections) {
    assert.throws(() => check(changed(checklist, '## '+title+'\n', '### '+title+'\n'), version),
      /审查清单章节缺失/)
    assert.throws(() => check(changed(checklist, '## '+title+'\n', '## '+title+'\n## '+title+'\n'), version),
      /审查清单章节缺失或重复/)
  }
  assert.throws(() => check(changed(checklist, /(?<=^## 性能\n)[\s\S]*?(?=^## 异常处理)/m, '\n'), version),
    /缺少审查清单条款 性能/)
})

test('审查入口必须直接路由各精确风险标题', () => {
  for (const title of sections) {
    const route = '(references/review-checklist.md#'+title+')'
    assert.throws(() => check(changed(reviewSkill, route, ''), version), /审查清单章节路由/)
    assert.throws(() => check(changed(reviewSkill, route, '(references/review-checklist.md#'+sections.find(s=>s!==title)+')'), version),
      /审查清单章节路由/)
  }
  for (const replacement of ['<!-- $1 -->', '<!--\n$1\n-->', '```md\n$1\n```', '~~~\n$1\n~~~', '    $1', '`$1`']) {
    const missing = changed(reviewSkill, /^(\| .*\[性能\].*\|)$/m, replacement)
    assert.throws(() => check(missing, version), /审查清单章节路由/)
  }
})

test('审查入口允许不同标题、顺序与有效列表路由', () => {
  const contents = checkout(reviewSkill)
  const rows = contents.split('\n').filter(line => line.includes('](references/review-checklist.md#'))
  const moved = contents.replace(/^## .*$/gm, '## 自定义章节')
    .split('\n').filter(line => !rows.includes(line)).join('\n') +
    '\n## 独立参考索引\n' + rows.reverse().map(line => '- ' + line.split('|')[2].trim()).join('\n')
  assert.doesNotThrow(() => check(f => f === reviewSkill ? moved : checkout(f), version))
})
test('审查入口拒绝仅出现在代码、注释或图片中的策略引用', () => {
  const line = /^(.*\]\(references\/review-policy\.md\).*)$/m
  for (const replacement of ['<!-- $1 -->', '```md\n$1\n```']) {
    assert.throws(() => check(changed(reviewSkill, line, replacement), version), /缺少审查路由 review-policy/)
  }
  assert.throws(() => check(changed(reviewSkill, /\[([^\]\n]+)\]\(references\/review-policy\.md\)/, '![$1](references/review-policy.md)'), version), /缺少审查路由 review-policy/)
})

test('本地原文校验独立核对版本，缺失或版本不匹配均失败', () => {
  assert.doesNotThrow(() => check(f => f === original ? '# EverDot 项目完整形态 v1.5' : null, version, true))
  assert.throws(() => check(() => null, version, true), /缺少或为空/)
  assert.throws(() => check(() => '# EverDot 项目完整形态 v1.4', version, true), /原文版本/)
})

for (const [scenario, from, to] of [
  ['删除 PR 触发器', '  pull_request:', ''],
  ['删除锁版安装', /^      - run: npm ci .*$/m, ''],
  ...['run format','run lint','run typecheck','run build','test'].map(cmd =>
    ['跳过 npm '+cmd, '      - run: npm '+cmd, '      - run: npm '+cmd+' || true']),
  ['关闭整个任务', '  structure:', '  structure:\n    if: false'],
  ['关闭检查步骤', /^      - run: +node scripts\/check\.cjs/m, '$&\n        if: false'],
  ['忽略失败并使用额外空格', '  structure:', '  structure:\n    continue-on-error:  true'],
  ['注释伪装只读权限', /^  contents: +read/m, '  contents: write # contents: read'],
  ['单独扩大任务权限', '  structure:', '  structure:\n    permissions: write-all'],
  ['注释替代检查命令', /^      - run: +node scripts\/check\.cjs/m, '      # $&'],
  ['删除回归测试', /^      - run: +node --test tests\/engineering\.test\.cjs/m, '']
]) {
  test('CI 拒绝' + scenario, () => {
    const read = changed(workflow, from, to)
    assert.throws(() => check(read, version), /CI 配置/)
  })
}

test('拒绝用空命令替换应用测试', () => {
  assert.throws(() => check(changed('package.json', 'node scripts/app-test.mjs', 'echo ok'), version),
    /应用门禁/)
})

test('应用门禁拒绝零用例、失败、跳过或待办', () => {
  const cwd = fs.mkdtempSync(path.join(tmpdir(), 'everdot-gate-'))
  try {
    const dir = path.join(cwd, 'tests/app')
    fs.mkdirSync(dir, { recursive: true })
    // The gate is a separate test runner. Inheriting this marks it as a test child.
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const run = () => spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/app-test.mjs')],
      { cwd, env, encoding: 'utf8', timeout: 15000, windowsHide: true })
    assert.equal(run().status, 1)
    const good = "import test from 'node:test'; test('AC01.1 ok',()=>{});"
    const file = path.join(dir, 'gate.test.mjs')
    fs.writeFileSync(file, good)
    assert.equal(run().status, 0)
    for (const source of ['', "import {describe} from 'node:test'; describe('AC02.1 empty',()=>{})",
      good+"test('fails',()=>{ throw Error() })",
      good+"test('AC01.1 skip', t=>t.skip(''))", good+"test('AC01.1 todo', t=>t.todo(''))",
      good+"test.skip('skip')", good+"test.todo('todo')"]) {
      fs.writeFileSync(file, source)
      assert.equal(run().status, 1, source)
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test('保留有效的行尾注释、空行与冒号后额外空格', () => {
  for (const spaces of [1, 3, 7]) {
    const read = changed(workflow, /^  contents: +read/m, '  contents:'+' '.repeat(spaces)+'read  # 只读\n\n  # 示例')
    assert.doesNotThrow(() => check(read, version))
  }
})

test('保留提示中带空格的 #，只去掉引号外的注释', () => {
  const read = changed(ui, /^  default_prompt:.*$/m,
    '  default_prompt: "Use $code-review to review PR #123" # 示例')
  assert.doesNotThrow(() => check(read, version))
  const bad = changed(ui, /^  default_prompt:.*$/m,
    '  default_prompt: "Review PR #123" # $code-review')
  assert.throws(() => check(bad, version), /interface\.default_prompt/)
})

for (const [scenario, from, to] of [
  ['缺失', /^  default_prompt:.*$/m, ''],
  ['注释', '  default_prompt:', '  # default_prompt:'],
  ['错误名称', '$code-review', '$feature-development'],
  ['同名前缀', '$code-review', '$code-review-extra'],
  ['引用只存在于注释', /^  default_prompt:.*$/m, '  default_prompt: "审查" # $code-review'],
  ['错误层级', '  default_prompt:', 'default_prompt:'],
  ['重复字段', '  default_prompt:', '  default_prompt: "审查"\n  default_prompt:']
]) {
  test('审查提示拒绝' + scenario, () => {
    const read = changed(ui, from, to)
    assert.throws(() => check(read, version), /interface\.default_prompt/)
  })
}
