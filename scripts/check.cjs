'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
function read(file) {
  const full = path.resolve(root, file)
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) return null
  if (!fs.realpathSync(full).startsWith(fs.realpathSync(root) + path.sep)) return null
  return fs.readFileSync(full,'utf8')
}

// Both supported layouts use single-line scalars without backslash escapes.
function stripComment(line) {
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") {
      quote = c
    } else if (c === '#' && (i === 0 || line[i-1] === ' ')) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

// Deliberately accept only the two fixed layouts below. No YAML aliases,
// multi-line scalars, extra keys, or alternate nesting. Keep indentation intact.
function matchesLayout(text, layout) {
  const lines = text.split('\n')
    .map(stripComment)
    .filter(Boolean)
    .map(line => line.replace(/^( *(?:- )?[\w-]+:) +/, '$1 '))
  return lines.length === layout.length && layout.every((rule, i) =>
    typeof rule === 'string' ? lines[i] === rule : rule.test(lines[i]))
}

const workflow = [
  'name: Engineering checks',
  'on:',
  '  pull_request:',
  '  push:',
  '  workflow_dispatch:',
  'permissions:',
  '  contents: read',
  'jobs:',
  '  structure:',
  '    runs-on: ubuntu-latest',
  '    timeout-minutes: 5',
  '    steps:',
  /^      - uses: actions\/checkout@[0-9a-f]{40}$/,
  '        with:',
  '          persist-credentials: false',
  /^      - uses: actions\/setup-node@[0-9a-f]{40}$/,
  '        with:',
  "          node-version: '22'",
  '          package-manager-cache: false',
  '      - run: node scripts/check.cjs',
  '      - run: node --test tests/engineering.test.cjs'
]

const reviewInterface = [
  'interface:',
  /^  display_name: "[^"\\]+"$/,
  /^  short_description: "[^"\\]+"$/,
  /^  default_prompt: "[^"\\]*\$code-review(?![\w-])[^"\\]*"$/
]

const privateArch = 'EverDot-项目完整形态-v1.md'
const isPrivate = file => file.toLowerCase() === privateArch.toLowerCase()

// Use Git's own pattern precedence. Never copy the private document or use
// the user's global excludes to decide whether the repository protects it.
function git(cwd, ...args) {
  const env = { ...process.env }
  for (const key of ['GIT_DIR','GIT_COMMON_DIR','GIT_WORK_TREE','GIT_INDEX_FILE']) delete env[key]
  const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.excludesFile=', ...args],
    { cwd, env, encoding: 'utf8', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0 && !(args[0] === 'check-ignore' && result.status === 1)) {
    throw Error('Git 检查失败 ' + result.stderr.trim())
  }
  return result
}

function ignoresPrivate(contents) {
  const checkIgnore = cwd => git(cwd, 'check-ignore', '-q', '--no-index', '--', privateArch).status === 0
  if (fs.existsSync(path.join(root, '.git')) && contents === read('.gitignore')?.replace(/\r\n/g, '\n')) {
    return checkIgnore(root)
  }
  // A rules fixture or exported tree may have no matching Git worktree.
  const parent = path.resolve(os.tmpdir())
  const tmp = fs.mkdtempSync(path.join(parent, 'everdot-ignore-'))
  try {
    git(tmp, 'init', '--quiet', '--template=')
    fs.writeFileSync(path.join(tmp, '.gitignore'), contents, {flag: 'wx'})
    return checkIgnore(tmp)
  } finally {
    if (path.dirname(tmp) === parent && path.basename(tmp).startsWith('everdot-ignore-')) {
      fs.rmSync(tmp, {recursive: true, force: true})
    }
  }
}

function check(read, version, localArchitecture = false) {
  const errors = []
  function expect(ok, message) { if (!ok) errors.push(message) }
  function get(path) {
    const s = read(path)
    if (!s || !s.trim()) { errors.push('缺少或为空 ' + path); return '' }
    return s.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  }
  const [major,minor] = version.split('.').map(Number)
  expect(major > 22 || (major === 22 && minor >= 19), '需要 Node >= 22.19')
  if (localArchitecture) {
    expect(get(privateArch).split('\n')[0].trimEnd() === '# EverDot 项目完整形态 v1.5',
      '请核对本地架构原文版本，基线为 v1.5')
    if (errors.length) throw Error(errors.join('\n'))
    return '本地架构原文版本为 v1.5。'
  }
  for (const path of [
    'README.md','AGENTS.md','docs/architecture.md','docs/development.md','docs/decisions-pending.md',
    'docs/adr/template.md','specs/README.md','specs/templates/requirements.md',
    'specs/templates/design.md','specs/templates/tasks.md','tests/README.md',
    'infra/README.md','evals/README.md','.github/PULL_REQUEST_TEMPLATE.md'
  ]) {
    const body = get(path)
    if (path === 'docs/architecture.md') {
      expect(body.split('\n')[0].trimEnd() === '# EverDot 架构基线 v1.5', '共享架构基线版本应为 v1.5')
    }
    for (const [,target] of body.matchAll(/\]\(([^)\s]+\.md)(?:#[^)]*)?\)/gi)) {
      if (/^[a-z]+:/i.test(target)) continue
      const parts = path.split('/').slice(0,-1)
      let safe = !target.startsWith('/') && !target.includes('\\')
      for (const p of target.split('/')) {
        if (p === '..') { if (!parts.length) safe = false; else parts.pop() }
        else if (p && p !== '.') parts.push(p)
      }
      const link = parts.join('/')
      expect(safe && !isPrivate(link) && !!read(link), path + ' 引用无效 ' + target)
    }
  }
  const names = ['feature-development','code-review','debugging','testing']
  for (const name of names) {
    const dir = '.agents/skills/' + name + '/'
    const md = get(dir+'SKILL.md')
    const head = md.match(/^---\n([\s\S]*?)\n---\n/)
    const meta = head ? head[1] : ''
    expect(meta.split('\n').includes('name: '+name) && /^description: \S.{1,1023}$/m.test(meta) && !meta.includes('[TODO'), name+' 元数据需检查')
    const refs = [...md.matchAll(/\]\((references\/[^)]+)\)/g)].map(m=>m[1])
    for (const ref of refs) {
      expect(/^references\/[a-z0-9-]+\.md$/.test(ref) && !!get(dir+ref), name+' 缺失引用 '+ref)
    }
    if (name === 'code-review') {
      const steps = [...md.matchAll(/^## \d+\. (.+)$/gm)].map(m=>m[1])
      expect(steps.join('|') === '获取 Diff|上下文分析|多维度审查|证据验证|审查报告','审查步骤缺失或乱序')
      for (const item of ['business','security','concurrency','performance','errors','architecture','verify','everdot','review-policy']) {
        expect(refs.includes('references/'+item+'.md'), '缺少审查路由 '+item)
      }
      expect(matchesLayout(get(dir+'agents/openai.yaml'), reviewInterface),
        '审查入口配置不匹配，请核对 interface.default_prompt 中的 $code-review 和字段结构')
    }
  }
  const ci = get('.github/workflows/engineering.yml')
  expect(matchesLayout(ci, workflow), 'CI 配置不符合允许的工作流结构，请核对触发器、权限、任务与步骤')
  const ignore = get('.gitignore')
  const rules = ignore.split('\n')
  for (const rule of ['.env','node_modules/','/data/', '/'+privateArch]) expect(rules.includes(rule),'缺少忽略项 '+rule)
  expect(ignoresPrivate(ignore), '私有原文未被 Git 忽略，请检查 .gitignore 反向规则')
  try {
    const t = JSON.parse(get('evals/datasets/case.template.json'))
    expect(t.template === true && t.case_id === null && ['acceptance_ids','expected_outcomes','forbidden_effects','permissions'].every(k=>Array.isArray(t[k])), '评测模板标记或字段错误')
  } catch { errors.push('评测模板 JSON 无效') }
  if (errors.length) throw Error(errors.join('\n'))
  return '工程文件、引用、四个 Skill 和评测模板结构检查完成。未运行应用测试或 Agent 评测。'
}
module.exports = { check }
if (require.main === module) {
  try {
    const args = process.argv.slice(2)
    if (args.length && (args.length !== 1 || args[0] !== '--local-architecture')) {
      throw Error('用法：node scripts/check.cjs [--local-architecture]')
    }
    if (!args.length && fs.existsSync(path.join(root, '.git')) &&
        git(root, 'ls-files', '--cached', '--', ':(icase,literal)' + privateArch).stdout) {
      throw Error('Git 索引已包含私有架构原文，请核对暂存清单')
    }
    console.log(check(read, process.versions.node, args.length === 1))
  } catch (err) { console.error(err.message); process.exitCode = 1 }
}
