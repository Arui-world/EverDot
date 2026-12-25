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

test('审查策略必须由入口直接引用且内容可读', () => {
  const skill = '.agents/skills/code-review/'
  assert.throws(() => check(changed(skill+'SKILL.md', '(references/review-policy.md)', ''), version),
    /缺少审查路由 review-policy/)
  assert.throws(() => check(f => f === skill+'references/review-policy.md' ? null : checkout(f), version),
    /缺失引用 references\/review-policy.md/)
})

test('本地原文校验独立核对版本，缺失或版本不匹配均失败', () => {
  assert.doesNotThrow(() => check(f => f === original ? '# EverDot 项目完整形态 v1.5' : null, version, true))
  assert.throws(() => check(() => null, version, true), /缺少或为空/)
  assert.throws(() => check(() => '# EverDot 项目完整形态 v1.4', version, true), /原文版本/)
})

for (const [scenario, from, to] of [
  ['删除 PR 触发器', '  pull_request:', ''],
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
  ['错误名称', '$code-review', '$testing'],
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
