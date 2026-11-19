/**
 * dsh-selfcheck —— 客户端半边（浏览器侧）。
 *
 * 它只做一件事：**宿主武装期间（自检发现了 error/warn）**，在页面顶部弹一条 Toast，
 * 让用户立刻知道「profile 有隐患」，并且可以：
 *   · 展开看问题清单与证据
 *   · 一键复制“拿去开新会话”的开场白（含报告文件路径）
 *
 * 与宿主半边同样的哲学 —— **无异常即零资源**：
 *   · 宿主退场（无 error/warn）时会注销路由，前端 fetch 得到 404 → 什么都不做；
 *   · 不插任何节点、不注册任何监听、不建定时器（除了这一条 Toast 自己的淡出计时）。
 *
 * 加载协议：DSH 客户端模块系统按 `window.__ModuleLoader__.load({ id, factory })` 装载
 * 浏览器插件（与 tsdown 打包的客户端插件同构：factory 返回带 apply/inject 的 exports）。
 * 本文件**手写这一层外壳**，所以本包依然零依赖、零构建 —— 改动后刷新页面即生效，
 * 不需要为它引入构建链。
 *
 * 样式表带 `data-plugin="dsh-selfcheck"`：DSH 客户端模块系统的 claimStyles 会按
 * data-plugin 认领样式，不带标记的 <style> 会在别的插件热重载时被顺手删掉。
 */

window.__ModuleLoader__.load({
  id: 'dsh-selfcheck',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const ROUTE = '/selfcheck/alert'
    const ROOT_ID = 'dsh-selfcheck-alert'
    const STYLE_ID = 'dsh-selfcheck-alert-style'
    const AUTO_FADE_MS = 12000

    const CSS = `
#${ROOT_ID} {
  position: fixed; top: 16px; left: 50%; transform: translateX(-50%) translateY(-12px);
  z-index: 2147483000; width: min(720px, calc(100vw - 32px));
  box-sizing: border-box; font: 13px/1.5 system-ui, -apple-system, 'Segoe UI', sans-serif;
  color: #e8eaed; background: #1f2430; border: 1px solid #3a4150; border-left: 4px solid #f0a020;
  border-radius: 10px; box-shadow: 0 12px 32px rgba(0,0,0,.45);
  opacity: 0; transition: opacity .25s ease, transform .25s ease;
}
#${ROOT_ID}.dshw-in { opacity: 1; transform: translateX(-50%) translateY(0); }
#${ROOT_ID}.dshw-out { opacity: 0; transform: translateX(-50%) translateY(-12px); }
#${ROOT_ID}.dshw-error { border-left-color: #e5484d; }
#${ROOT_ID} .dshw-head { display: flex; align-items: center; gap: 10px; padding: 10px 12px; }
#${ROOT_ID} .dshw-title { flex: 1 1 auto; min-width: 0; font-weight: 600; }
#${ROOT_ID} .dshw-title small { display: block; font-weight: 400; opacity: .75; margin-top: 2px; }
#${ROOT_ID} button {
  font: inherit; color: #e8eaed; background: #2c3342; border: 1px solid #414a5c;
  border-radius: 6px; padding: 3px 10px; cursor: pointer; white-space: nowrap;
}
#${ROOT_ID} button:hover { background: #374051; border-color: #5a6579; }
#${ROOT_ID} .dshw-body { display: none; border-top: 1px solid #3a4150; }
#${ROOT_ID}.dshw-open .dshw-body { display: block; }
#${ROOT_ID} pre {
  margin: 0; padding: 10px 12px; max-height: 44vh; overflow: auto; white-space: pre-wrap;
  word-break: break-word; font: 12px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; color: #cfd6e4;
}
#${ROOT_ID} .dshw-foot { padding: 0 12px 10px; opacity: .7; font-size: 12px; }
`

    /** 取或建根节点（同一页面只应存在一条）。 */
    function ensureRoot() {
      let style = document.getElementById(STYLE_ID)
      if (style === null) {
        style = document.createElement('style')
        style.id = STYLE_ID
        style.setAttribute('data-plugin', 'dsh-selfcheck')
        style.textContent = CSS
        document.head.appendChild(style)
      }
      let root = document.getElementById(ROOT_ID)
      if (root === null) {
        root = document.createElement('div')
        root.id = ROOT_ID
        root.setAttribute('data-plugin', 'dsh-selfcheck')
        root.setAttribute('role', 'status')
        document.body.appendChild(root)
      }
      return root
    }

    /** 复制文本：优先 Clipboard API，降级到临时 textarea。 */
    async function copyText(text) {
      try {
        if (navigator && navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {
        /* 继续降级 */
      }
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand && document.execCommand('copy') === true
        document.body.removeChild(area)
        return ok
      } catch {
        return false
      }
    }

    /**
     * 渲染 Toast。
     *
     * @param {object} payload 宿主路由返回的载荷
     * @returns {() => void} 清理函数（移除节点与计时器）
     */
    function render(payload) {
      const root = ensureRoot()
      const hasError = (payload && payload.counts ? payload.counts.error : 0) > 0
      root.classList.toggle('dshw-error', hasError)
      root.textContent = ''

      const head = document.createElement('div')
      head.className = 'dshw-head'

      const icon = document.createElement('span')
      icon.textContent = '🩺'
      head.appendChild(icon)

      const title = document.createElement('div')
      title.className = 'dshw-title'
      const strong = document.createElement('span')
      strong.textContent = 'dsh-selfcheck：发现 ' + (payload.summary || '待处理问题')
      title.appendChild(strong)
      const small = document.createElement('small')
      small.textContent = (payload.at || '') + ' · 报告 ' + (payload.reportPath || 'selfcheck-ALERT.md')
      title.appendChild(small)
      head.appendChild(title)

      const btnToggle = document.createElement('button')
      btnToggle.type = 'button'
      btnToggle.textContent = '展开'
      const btnCopy = document.createElement('button')
      btnCopy.type = 'button'
      btnCopy.textContent = '复制诊断'
      const btnClose = document.createElement('button')
      btnClose.type = 'button'
      btnClose.setAttribute('aria-label', '关闭')
      btnClose.textContent = '✕'
      head.append(btnToggle, btnCopy, btnClose)
      root.appendChild(head)

      const body = document.createElement('div')
      body.className = 'dshw-body'
      const pre = document.createElement('pre')
      pre.textContent = payload.markdown && payload.markdown !== '' ? payload.markdown : payload.opener || ''
      body.appendChild(pre)
      const foot = document.createElement('div')
      foot.className = 'dshw-foot'
      foot.textContent = '自检只读：请人工按处置建议处理；问题修复后这条提示与本报告都会被回收。'
      body.appendChild(foot)
      root.appendChild(body)

      let fadeTimer

      const clearFade = () => {
        if (fadeTimer !== undefined) {
          clearTimeout(fadeTimer)
          fadeTimer = undefined
        }
      }
      const armFade = () => {
        clearFade()
        fadeTimer = setTimeout(() => {
          root.classList.add('dshw-out')
          setTimeout(() => root.remove(), 300)
        }, AUTO_FADE_MS)
      }

      btnToggle.addEventListener('click', () => {
        const open = root.classList.toggle('dshw-open')
        btnToggle.textContent = open ? '收起' : '展开'
        if (open) clearFade() // 展开=正在读，不再自动淡出
        else armFade()
      })
      btnCopy.addEventListener('click', async () => {
        const ok = await copyText(payload.opener || '')
        btnCopy.textContent = ok ? '已复制 ✓' : '复制失败'
        setTimeout(() => {
          btnCopy.textContent = '复制诊断'
        }, 2500)
      })
      btnClose.addEventListener('click', () => {
        clearFade()
        root.remove()
      })

      requestAnimationFrame(() => root.classList.add('dshw-in'))
      armFade()

      return () => {
        clearFade()
        try {
          root.remove()
        } catch {
          /* 已移除 */
        }
      }
    }

    /**
     * 客户端装配：页面就绪后拉一次告警路由。
     *
     * @param {object} ctx 客户端上下文
     */
    function apply(ctx) {
      let dispose = null

      const load = async () => {
        let payload
        try {
          const response = await fetch(ROUTE, {
            headers: { accept: 'application/json' },
            signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
          })
          // 404 = 宿主尚未武装（无问题 / 已退场）→ 静默，这是最常见的情况。
          if (!response.ok) return
          payload = await response.json()
        } catch {
          // 网络或解析失败一律静默：自检提示不该成为页面噪音。
          return
        }
        if (!payload || payload.active !== true) return
        try {
          if (typeof dispose === 'function') dispose()
          dispose = render(payload)
        } catch {
          /* 渲染失败不影响页面 */
        }
      }

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', load, { once: true })
      } else {
        setTimeout(load, 0)
      }

      const cleanup = () => {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          /* 已清理 */
        }
        dispose = null
      }

      try {
        if (ctx && typeof ctx.effect === 'function') ctx.effect(() => cleanup, 'dsh-selfcheck: alert-toast')
      } catch {
        /* effect 不可用：页面卸载时自然回收 */
      }
    }

    exports.name = 'dsh-selfcheck-client'
    exports.inject = []
    exports.apply = apply
    return module.exports
  },
})
