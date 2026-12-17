/**
 * dsh-local-supervisor 自测：版本区间断言 + 真实清单逐条准入门禁。
 * 运行：node scripts/selftest.mjs
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { inspectEntry, satisfiesRange } from '../lib/index.js'

let pass = 0
let fail = 0
const check = (label, actual, expected) => {
  const ok = actual === expected
  pass += ok ? 1 : 0
  fail += ok ? 0 : 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label} → ${JSON.stringify(actual)}${ok ? '' : `（期望 ${JSON.stringify(expected)}）`}`)
}

check('同版本区间命中', satisfiesRange('0.1.6-alpha.2', '>=0.1.6-alpha.2 <0.2'), true)
check('超出上界被拒', satisfiesRange('0.2.0', '>=0.1.6-alpha.2 <0.2'), false)
check('两位上界等价', satisfiesRange('0.1.6-alpha.2', '>=0.1.6-alpha.2 <0.2.0'), true)
check('低于下界被拒', satisfiesRange('0.1.5', '>=0.1.6-alpha.2 <0.2'), false)
check('node 区间命中', satisfiesRange('22.3.0', '>=20'), true)
check('node 区间不命中', satisfiesRange('18.0.0', '>=20'), false)
check('不支持的区间语法 → 无法判定', satisfiesRange('1.0.0', '^0.1.0'), null)
check('版本缺失 → 无法判定', satisfiesRange(null, '>=20'), null)

// 公开版不附带本机装配清单。始终用包自身验证通过与拒绝两条路径。
const fixture = {
  name: 'dsh-local-supervisor', dir: 'supervisor', kind: 'bundle', channel: 'link',
  path: fileURLToPath(new URL('../', import.meta.url)),
}
const policy = { root: fileURLToPath(new URL('../../', import.meta.url)), enforce: true }
check('本包准入', inspectEntry(fixture, [], policy).admission.allowed, true)
const mismatch = inspectEntry({ ...fixture, name: 'other-package' }, [], policy)
check('包名不一致时拒绝', mismatch.admission.deniedBy.includes('package-name'), true)

const manifestPath = new URL('../../../local-plugins.json', import.meta.url)
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const adm = {
    root: manifest.root,
    dsh: '0.1.6-alpha.2',
    node: process.versions.node,
    enforce: manifest.policy?.enforceVersionRange === true,
  }
  console.log(`\n真实清单准入门禁（${manifest.entries.length} 条目 · root=${manifest.root} · DSH ${adm.dsh} · Node ${adm.node}）`)
  let allowed = 0
  let denied = 0
  for (const entry of manifest.entries) {
    const { admission } = inspectEntry(entry, [], adm)
    allowed += admission.allowed ? 1 : 0
    denied += admission.allowed ? 0 : 1
    console.log(`  ${(admission.allowed ? '允许' : '拒绝').padEnd(4)} ${entry.id.padEnd(30)} ${admission.allowed ? '' : `理由: ${admission.deniedBy.join(',')}`}`)
  }

  console.log(`\n准入门禁：允许 ${allowed} / 拒绝 ${denied}`)
} else {
  console.log('未提供 local-plugins.json，跳过本机装配清单检查')
}
console.log(`断言：${pass} 通过 / ${fail} 失败`)
process.exitCode = fail === 0 ? 0 : 1
