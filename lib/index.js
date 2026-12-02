// dsh-go native plugin: install a GitHub-hosted DSH bundle from the phone.
// The app draws the manifest in package.json; these handlers run in the engine.
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyDesktop } from './desktop.mjs'

export const name = 'dsh-gh-installer'

const HERE = dirname(fileURLToPath(import.meta.url))
const INSTALLER = join(HERE, 'install.mjs')
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
// Keep runtime state beside this package so it works as a local plugin or an npm package.
const BASE = process.env.DSH_GH_INSTALLER_STATE_DIR || hereStateDir()
const STATE = join(BASE, 'state.json')
const TARGET = join(BASE, 'target.txt')

function hereStateDir() {
  try {
    // Prefer a path under $DSH_HOME so state survives engine reinstalls.
    const d = join(DSH_HOME, 'dsh-go', 'plugins', name)
    mkdirSync(d, { recursive: true })
    return d
  } catch {
    return HERE
  }
}

const PHASES = ['parse', 'tag', 'list', 'detect', 'download', 'pack', 'install', 'done']
const LABELS = ['解析地址', '查询版本', '读取清单', '识别类型', '下载文件', '打包', '安装到引擎', '完成']

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}
function readTarget() {
  try { return readFileSync(TARGET, 'utf8').trim() } catch { return '' }
}
function writeTarget(url) {
  mkdirSync(BASE, { recursive: true })
  writeFileSync(TARGET, url)
}
function normalizeUrl(raw) {
  let url = String(raw ?? '').trim()
  if (!/github\.com\//i.test(url)) return ''
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url.replace(/^\/+/, '')
  return url
}
function startInstall(url) {
  try { rmSync(STATE, { force: true }) } catch {}
  // Detached so the install is not bound by the bridge's 60s handler timeout.
  try {
    const child = spawn(process.execPath, [INSTALLER, url, STATE, 'web'], {
      detached: true, stdio: 'ignore', env: process.env,
    })
    child.unref()
  } catch {}
}

function buildData() {
  const st = readJson(STATE)
  const target = readTarget()
  const phase = st?.phase ?? 'start'
  const failed = phase === 'failed'
  const done = phase === 'done'
  let cur = PHASES.indexOf(phase)
  if (done) cur = PHASES.length
  if (cur < 0) cur = 0
  // 失败时停在哪一步：优先用记录，否则用 phase
  const failedAt = failed
    ? Math.max(0, PHASES.indexOf(st?.failedAt ?? (cur > 0 ? PHASES[cur - 1] : 'parse')))
    : -1

  const strategyName = { A: 'DSH 插件包', B: '技能集合', C: '单一技能', D: 'README 指令' }[st?.strategy] ?? ''

  const data = {
    url: target || '',
    message: st?.message || (target
      ? '准备安装中…'
      : '复制 GitHub 仓库地址，或直接在下方粘贴后点「开始安装」'),
    tone: done ? 'good' : failed ? 'bad' : 'info',
    strategy: strategyName ? `识别为：${strategyName}` : '',
    detail: st?.detail || '',
    // 摘要日志（最近 20 行）
    log: (st?.log ?? []).slice(-20).join('\n') || '（还没有日志）',
    // 全量轨迹（最近 60 行，含每步 HTTP 与命令输出）
    trace: (st?.trace ?? []).slice(-60).join('\n') || '（还没有详细日志）',
    progress: `${Math.min(cur, PHASES.length)}/${PHASES.length} 步`,
    showRestart: done ? 'yes' : 'no',
    hasTrace: (st?.trace ?? []).length ? 'yes' : 'no',
    // 失败时自动展开详细日志，让用户不用多点一次就能看到报错
    expandTrace: failed,
  }
  for (let i = 0; i < PHASES.length; i++) {
    let status
    if (done) status = 'done'
    else if (failed) status = i < failedAt ? 'done' : i === failedAt ? 'failed' : 'todo'
    else status = i < cur ? 'done' : i === cur ? 'current' : 'todo'
    data['st' + i] = status
    data['d' + i] = i === cur && !failed && !done ? (st?.message ?? '') : ''
  }
  if (failed) data['d' + failedAt] = st?.message ?? ''
  return data
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    // 胶囊：读剪贴板里的 GitHub 地址，立即后台安装并打开面板
    ctx.dshGo.on('install', (scope, event) => {
      const url = normalizeUrl(scope.clipboard)
      if (!url) return { toast: '剪贴板里没有 GitHub 仓库地址' }
      writeTarget(url)
      startInstall(url)
      return { open: 'panel:main', toast: '已开始安装' }
    })

    // ── 主页：输入 + 状态 + 日志入口 ──
    ctx.dshGo.panel('main', {
      view: () => ({
        v: 2,
        type: 'stack',
        accent: 'app',
        children: [
          { type: 'text', text: 'GH 插件安装器', style: { size: 'title', weight: 'bold' } },
          { type: 'text', text: '粘贴 GitHub 仓库地址，自动识别并安装 DSH 插件或技能', tone: 'muted' },
          { type: 'form', submitLabel: '开始安装', submit: { id: 'submit', args: { url: { $: 'data.url' } } }, children: [
            { type: 'textField', label: '仓库地址', bind: 'data.url', placeholder: 'https://github.com/用户/仓库', required: true },
          ] },
          { type: 'callout', text: { $: 'data.message' }, tone: { $: 'data.tone' } },
          { type: 'text', text: { $: 'data.strategy' }, tone: 'muted' },
          { type: 'text', text: { $: 'data.progress' }, tone: 'muted' },
          { type: 'actions', items: [
            { label: '查看日志', action: 'openLogs', icon: 'list' },
            { label: '重启引擎', action: 'restart', icon: 'restart' },
          ] },
        ],
      }),
      data: (scope, emit, caps) => {
        emit(buildData())
        const st = readJson(STATE)
        const target = readTarget()
        if (!target || st?.done) return () => {}
        const timer = setInterval(() => emit(buildData()), 1500)
        return () => clearInterval(timer)
      },
      actions: {
        submit: (scope, event) => {
          const url = normalizeUrl(event?.value?.args?.url ?? event?.value?.url ?? '')
          if (!url) return { toast: '请输入有效的 GitHub 仓库地址' }
          writeTarget(url)
          startInstall(url)
          return { toast: '已开始安装', refresh: true }
        },
        openLogs: () => ({ open: 'panel:logs' }),
        restart: () => ({ open: 'engine', toast: '请在引擎页点「重启」使插件生效' }),
      },
    })

    // ── 二级页：进度 + 日志 ──
    ctx.dshGo.panel('logs', {
      view: () => ({
        v: 2,
        type: 'stack',
        children: [
          { type: 'actions', items: [{ label: '‹ 返回', action: 'goMain', icon: 'reply' }] },
          { type: 'text', text: '安装进度', style: { size: 'title', weight: 'bold' } },
          { type: 'steps', items: LABELS.map((label, i) => ({
            label, status: { $: 'data.st' + i }, detail: { $: 'data.d' + i },
          })) },
          { type: 'callout', text: { $: 'data.message' }, tone: { $: 'data.tone' } },
          { type: 'collapsible', label: '摘要日志', expanded: true, children: [
            { type: 'text', text: { $: 'data.log' }, style: { size: 'caption' } },
          ] },
          { type: 'collapsible', label: '详细日志', expanded: { $: 'data.expandTrace' }, children: [
            { type: 'text', text: { $: 'data.trace' }, style: { size: 'caption' } },
          ] },
          { type: 'text', text: { $: 'data.detail' }, tone: 'bad' },
          { type: 'actions', items: [
            { label: '重试安装', action: 'retry' },
            { label: '清空记录', action: 'clear' },
          ] },
        ],
      }),
      data: (scope, emit, caps) => {
        emit(buildData())
        const st = readJson(STATE)
        const target = readTarget()
        if (!target || st?.done) return () => {}
        const timer = setInterval(() => emit(buildData()), 1500)
        return () => clearInterval(timer)
      },
      actions: {
        goMain: () => ({ open: 'panel:main' }),
        retry: () => {
          const url = readTarget()
          if (!url) return { toast: '还没有地址' }
          startInstall(url)
          return { toast: '已重新开始安装', refresh: true }
        },
        clear: () => {
          try { rmSync(STATE, { force: true }) } catch {}
          try { rmSync(TARGET, { force: true }) } catch {}
          return { toast: '已清空', refresh: true }
        },
      },
    })
  })

  // ── 所有主机都注册：工具 + 斜杠命令 ──
  // 手机端有 dsh-go 桥时用原生胶囊/面板；桌面端（Web UI / TUI / CLI）没有桥，
  // 靠这两个入口提供同样的能力。两者共用同一个 install.mjs 策略链。
  try {
    applyDesktop(ctx)
  } catch (err) {
    ctx.logger?.warn?.(`dsh-gh-installer: desktop surfaces not registered: ${err?.message ?? err}`)
  }
}
