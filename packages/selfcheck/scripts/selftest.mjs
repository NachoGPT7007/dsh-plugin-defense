/**
 * dsh-selfcheck 自测 —— 只碰独立的临时目录，绝不接触真实 profile。
 *
 * 覆盖：
 *   ① 孤儿锁（PID 已死）        → error / lock-orphan
 *   ② 正常持锁（PID 存活）      → info  / lock-held
 *   ③ 无锁                      → 无 finding
 *   ④ 锁内容损坏                → warn  / lock-malformed
 *   ⑤ pnpm 残留                 → info  / pnpm-residue
 *   ⑥ 只读性（跑完磁盘无变化）
 *   ⑦ 检查项异常隔离（本体不崩）
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply, pidAlive } from '../lib/index.js'
import * as profileLock from '../lib/checks/profile-lock.mjs'
import * as pnpmResidue from '../lib/checks/pnpm-residue.mjs'
import * as vaultDrift from '../lib/checks/vault-drift.mjs'
import { ALERT_ROUTE, adviceFor, alertPayload, openerText } from '../lib/report.js'
import { recycleFile } from '../lib/recycle.js'

// 生命周期会运行全部检查，空的活库和备份才是可重复的干净基线。
const root = mkdtempSync(join(tmpdir(), 'dsh-selfcheck-'))
process.env.HOME = process.env.USERPROFILE = root
process.env.DSH_HOME = join(root, '.dsh-web-lab')
process.env.DSH_VAULT_BACKUP = join(root, 'backup')
const profiles = join(root, 'profiles')

let passed = 0
let failed = 0

function check(label, condition, detail = '') {
  if (condition) {
    passed += 1
    console.log(`  PASS  ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL  ${label}${detail === '' ? '' : ` —— ${detail}`}`)
  }
}

function context() {
  return {
    name: 'dsh-selfcheck',
    home: root,
    pluginsRoot: profiles,
    statePath: join(root, 'state.json'),
    pidAlive,
  }
}

function reset() {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(profiles, { recursive: true })
  mkdirSync(join(process.env.DSH_HOME, 'memory-vault'), { recursive: true })
  mkdirSync(process.env.DSH_VAULT_BACKUP, { recursive: true })
}

function writeLock(profile, content) {
  const dir = join(profiles, profile)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json.lock'), content, 'utf8')
}

/** 找一个确定不存在的 PID（模拟"人已经走了"）。 */
function findDeadPid() {
  for (let pid = 64000; pid < 65535; pid += 1) {
    if (!pidAlive(pid)) return pid
  }
  return 999999
}

/** 目录快照（用于只读性断言）。 */
function snapshot(dir) {
  const out = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else out.push(`${path}:${statSync(path).size}`)
    }
  }
  walk(dir)
  return out.sort().join('|')
}

const deadPid = findDeadPid()

/** 等一个 tick（apply 的启动自检排在 setTimeout(0)）。 */
function tick(ms = 40) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 假宿主上下文：记录注册了什么、注销了什么，用于验证「用完即走」的行为。 */
function fakeCtx() {
  const state = { registered: [], tools: [], listeners: [], disposed: [], logs: [] }
  return {
    state,
    logger: {
      info: (text) => state.logs.push(['info', text]),
      warn: (text) => state.logs.push(['warn', text]),
      error: (text) => state.logs.push(['error', text]),
    },
    tools: {
      register: (tool) => {
        state.registered.push(tool.name)
        state.tools.push(tool)
        return () => state.disposed.push(tool.name)
      },
    },
    effect: (callback) => callback(),
    on: (event) => {
      state.listeners.push(event)
      return () => state.disposed.push(`off:${event}`)
    },
  }
}

// ── ① 孤儿锁 ─────────────────────────────────────────────────────────
console.log('\n① 孤儿锁（PID 已不存在）')
reset()
writeLock('web', `${deadPid}\n`)
{
  const findings = profileLock.detect(context())
  const orphan = findings.find((f) => f.code === 'lock-orphan')
  check('报出 lock-orphan', orphan !== undefined)
  check('级别为 error', orphan?.level === 'error', `实际 ${orphan?.level}`)
  check('消息含死进程号', String(orphan?.message ?? '').includes(String(deadPid)))
  check('给出处理指引', typeof orphan?.hint === 'string' && orphan.hint.includes('package.json.lock'))
}

// ── ② 正常持锁 ───────────────────────────────────────────────────────
console.log('\n② 正常持锁（PID 存活 = 本测试进程）')
reset()
writeLock('web', `${process.pid}\n`)
{
  const findings = profileLock.detect(context())
  const held = findings.find((f) => f.code === 'lock-held')
  check('报出 lock-held', held !== undefined)
  check('级别为 info', held?.level === 'info', `实际 ${held?.level}`)
  check('不误判为孤儿', findings.every((f) => f.code !== 'lock-orphan'))
}

// ── ③ 无锁 ───────────────────────────────────────────────────────────
console.log('\n③ 无锁（干净状态）')
reset()
mkdirSync(join(profiles, 'web'), { recursive: true })
{
  const findings = profileLock.detect(context())
  check('不产生任何 finding', findings.length === 0, `实际 ${findings.length} 条`)
}

// ── ④ 锁内容损坏 ─────────────────────────────────────────────────────
console.log('\n④ 锁内容损坏（不是进程号）')
reset()
writeLock('web', 'not-a-pid\n')
{
  const findings = profileLock.detect(context())
  const malformed = findings.find((f) => f.code === 'lock-malformed')
  check('报出 lock-malformed', malformed !== undefined)
  check('级别为 warn', malformed?.level === 'warn', `实际 ${malformed?.level}`)
}

// ── ⑤ pnpm 残留 ──────────────────────────────────────────────────────
console.log('\n⑤ pnpm 临时残留')
reset()
{
  const dir = join(profiles, 'web')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.pnpm-lock.yaml.25444.672d156b.tmp'), 'x'.repeat(32))
  writeFileSync(join(dir, '_tmp_10932_8be00df7f416a707'), '')
  writeFileSync(join(dir, 'package.json'), '{}') // 不该被算作残留
  const findings = pnpmResidue.detect(context())
  const residue = findings.find((f) => f.code === 'pnpm-residue')
  check('报出 pnpm-residue', residue !== undefined)
  check('级别为 info', residue?.level === 'info', `实际 ${residue?.level}`)
  check('计入 2 个残留', String(residue?.message ?? '').includes('2 个'), residue?.message)
}

// ── ⑥ 只读性 ─────────────────────────────────────────────────────────
console.log('\n⑥ 只读性（检查项不得改盘）')
reset()
writeLock('web', `${deadPid}\n`)
{
  const before = snapshot(profiles)
  profileLock.detect(context())
  pnpmResidue.detect(context())
  const after = snapshot(profiles)
  check('目录内容与大小均未变化', before === after)
  check('孤儿锁仍在（未被删除）', readFileSync(join(profiles, 'web', 'package.json.lock'), 'utf8').trim() === String(deadPid))
}

// ── ⑦ 异常隔离 ───────────────────────────────────────────────────────
console.log('\n⑦ 检查项异常隔离')
{
  let caught = false
  try {
    profileLock.detect(undefined) // 空 context 不得抛出
  } catch (error) {
    caught = true
    console.log(`        抛出：${error.message}`)
  }
  check('空 context 不抛异常', caught === false)

  let caught2 = false
  try {
    profileLock.detect({ pluginsRoot: 'E:\\不存在的目录\\x' })
  } catch {
    caught2 = true
  }
  check('路径不存在不抛异常', caught2 === false)
}

// ── ⑧ 生命周期：干净即退场 ───────────────────────────────────────────
console.log('\n⑧ 生命周期 —— 启动自检干净时必须「kill 掉自己」（不注册任何资源）')
reset()
mkdirSync(join(profiles, 'web'), { recursive: true })
{
  const ctx = fakeCtx()
  apply(ctx, { pluginsRoot: profiles, statePath: join(root, 'state.json'), watchConflictLog: false })
  await tick()
  check('未注册 selfcheck 工具', ctx.state.registered.length === 0, `实际注册了 ${JSON.stringify(ctx.state.registered)}`)
  check('未挂任何监听', ctx.state.listeners.length === 0)
  check(
    '日志说明了退场',
    ctx.state.logs.some(([, text]) => text.includes('退场')),
    JSON.stringify(ctx.state.logs),
  )
  const state = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'))
  check('状态文件记录了 stood-down', state.lifecycle?.phase === 'stood-down', JSON.stringify(state.lifecycle))
}

// ── ⑨ 生命周期：有异常武装，修复后退场 ───────────────────────────────
console.log('\n⑨ 生命周期 —— 有异常武装常驻，修复后复查转好即退场')
reset()
writeLock('web', `${deadPid}\n`)
{
  const ctx = fakeCtx()
  apply(ctx, { pluginsRoot: profiles, statePath: join(root, 'state.json'), watchConflictLog: false })
  await tick()
  check('注册了 selfcheck 工具', ctx.state.registered.includes('selfcheck'), JSON.stringify(ctx.state.registered))
  const armed = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'))
  check('状态文件记录了 armed', armed.lifecycle?.phase === 'armed', JSON.stringify(armed.lifecycle))

  // 模拟人工修复：删掉孤儿锁
  rmSync(join(profiles, 'web', 'package.json.lock'), { force: true })

  // 复查一次 —— 应转好并自动退场
  const tool = ctx.state.tools.find((item) => item.name === 'selfcheck')
  const report = await tool.execute({})
  check('复查报告不再含孤儿锁', !report.includes('lock-orphan'))
  await tick()
  check('退场：工具已被注销', ctx.state.disposed.includes('selfcheck'), JSON.stringify(ctx.state.disposed))
}

// ── ⑩ 告警报告：武装时落盘，退场时回收 ───────────────────────────────
console.log('\n⑩ 告警报告 —— 武装时落盘、退场时送回收站')
reset()
writeLock('web', `${deadPid}\n`)
{
  const ctx = fakeCtx()
  const alertPath = join(root, 'selfcheck-ALERT.md')
  apply(ctx, { pluginsRoot: profiles, statePath: join(root, 'state.json'), alertPath, watchConflictLog: false })
  await tick()
  check('武装后告警报告已落盘', existsSync(alertPath))

  const text = existsSync(alertPath) ? readFileSync(alertPath, 'utf8') : ''
  check('报告含问题清单与证据', text.includes('lock-orphan') && text.includes('孤儿写锁'))
  check('报告含可复制开场白', text.includes('请读') && text.includes('selfcheck-ALERT.md'))
  check('报告含处置建议（删锁 + 验证命令）', text.includes('Remove-Item') && text.includes('store path'))
  check('报告声明只读边界', text.includes('只读') && text.includes('未被自动处理'))

  rmSync(join(profiles, 'web', 'package.json.lock'), { force: true })
  const tool = ctx.state.tools.find((item) => item.name === 'selfcheck')
  await tool.execute({})
  await tick()
  check('退场后告警报告已被回收（不留历史文件）', !existsSync(alertPath))
}

// ── ⑪ 渲染与分析（纯函数） ───────────────────────────────────────────
console.log('\n⑪ 渲染与分析（纯函数）')
{
  const state = {
    at: '2026-01-01T00:00:00.000Z',
    trigger: 'startup',
    checks: 2,
    counts: { error: 1, warn: 0, info: 1 },
    findings: [{ level: 'error', check: 'profile-lock', code: 'lock-orphan', target: 'C:/x/package.json.lock', message: '孤儿写锁' }],
    lifecycle: { phase: 'armed', note: '测试' },
  }
  const payload = alertPayload(state, { reportPath: 'X:/alert.md' })
  check('active=true（有问题）', payload.active === true)
  check('problems 带处置建议', typeof payload.problems?.[0]?.advice === 'string' && payload.problems[0].advice.includes('Remove-Item'))
  check('opener 指向报告路径', payload.opener.includes('X:/alert.md'))
  check('markdown 有标题与清单', payload.markdown.startsWith('# ⚠') && payload.markdown.includes('lock-orphan'))
  check('summary 人类可读', payload.summary === '1 错误 / 1 提示', payload.summary)
  check('openerText 自带摘要行', openerText(state, 'X:/a.md').includes('1 错误 / 0 告警 / 1 提示'))
  check('无问题时 active=false', alertPayload({ counts: { error: 0, warn: 0, info: 0 }, findings: [] }).active === false)
  check('未知 code 回退到 hint', adviceFor({ code: 'unknown-x', hint: '看这里' }) === '看这里')
  check('路由常量稳定', ALERT_ROUTE === '/selfcheck/alert')
}

// ── ⑫ 回收自己的文件（可还原通道） ───────────────────────────────────
console.log('\n⑫ 回收（走系统回收站，可还原）')
{
  const probe = join(root, 'recycle-probe.txt')
  writeFileSync(probe, 'x', 'utf8')
  check('dryRun 不落地', recycleFile(probe, { dryRun: true }).mode === 'dry-run' && existsSync(probe))
  const result = recycleFile(probe)
  check('回收成功', result.ok === true, result.detail ?? '')
  check('投放方式可还原', result.mode === 'recycle-bin' || result.mode === 'deleted', result.mode)
  check('文件已消失', !existsSync(probe))
  check('对不存在的路径幂等', recycleFile(probe).mode === 'absent')
}

// ── ⑬ 记忆库备份核对（路径注入，不碰真实库） ─────────────────────────
console.log('\n⑬ 记忆库备份核对（vault-drift）')
{
  const live = join(root, 'vault-live')
  const backup = join(root, 'vault-backup')
  const seed = (base, n, prefix) => {
    mkdirSync(join(base, prefix, 'daily'), { recursive: true })
    for (let i = 0; i < n; i += 1) {
      writeFileSync(join(base, prefix, 'daily', `${prefix}-${String(i).padStart(2, '0')}.md`), 'x', 'utf8')
    }
  }

  seed(live, 3, '00-System')
  seed(backup, 3, '00-System')
  let f = vaultDrift.detect({ vaultPath: live, backupPath: backup })
  check('一致 → info / vault-backup-current', f.length === 1 && f[0].level === 'info' && f[0].code === 'vault-backup-current')

  rmSync(backup, { recursive: true, force: true })
  f = vaultDrift.detect({ vaultPath: live, backupPath: backup })
  check('备份缺失 → warn / vault-backup-missing', f.length === 1 && f[0].level === 'warn' && f[0].code === 'vault-backup-missing')

  seed(backup, 2, '00-System')
  f = vaultDrift.detect({ vaultPath: live, backupPath: backup })
  check('落后 1 张（<20）→ info / vault-backup-stale', f.length === 1 && f[0].level === 'info' && f[0].code === 'vault-backup-stale')

  rmSync(backup, { recursive: true, force: true })
  seed(backup, 1, '00-System')
  f = vaultDrift.detect({ vaultPath: live, backupPath: backup })
  check('落后过多（活库 3 备份 1 → 2 张差，模拟放大幅度看阈值逻辑）', f[0].code === 'vault-backup-stale')
  // 用真实阈值验证 warn 分支：活库 25 张 / 备份 1 张
  rmSync(backup, { recursive: true, force: true })
  rmSync(live, { recursive: true, force: true })
  seed(live, 12, '00-System')
  seed(live, 13, '01-Profile')
  seed(backup, 1, '00-System')
  f = vaultDrift.detect({ vaultPath: live, backupPath: backup })
  check('落后 ≥20 → warn / vault-backup-stale', f.length === 1 && f[0].level === 'warn' && f[0].code === 'vault-backup-stale')

  rmSync(backup, { recursive: true, force: true })
  rmSync(live, { recursive: true, force: true })
  seed(live, 1, '00-System')
  seed(backup, 2, '00-System')
  f = vaultDrift.detect({ vaultPath: live, backupPath: backup })
  check('备份超前 → warn / vault-backup-ahead', f.length === 1 && f[0].level === 'warn' && f[0].code === 'vault-backup-ahead')

  rmSync(live, { recursive: true, force: true })
  seed(backup, 2, '00-System')
  f = vaultDrift.detect({ vaultPath: live, backupPath: backup })
  check('活库不可读 → error / vault-live-missing', f.length === 1 && f[0].level === 'error' && f[0].code === 'vault-live-missing')
}

// ── 收尾 ─────────────────────────────────────────────────────────────
rmSync(root, { recursive: true, force: true })

console.log(`\n结果：${passed} 通过 · ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
