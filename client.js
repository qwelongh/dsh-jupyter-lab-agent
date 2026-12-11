/**
 * Page half of `dsh-jupyter-lab-agent`.
 *
 * Two jobs:
 *  1. Run the long-poll bridge to the Host tool half.
 *  2. Drive the JupyterLab page that is already open in the native right-Sidebar
 *     browser. Reads come from the live DOM; edits go through CodeMirror's
 *     contenteditable; commands JupyterLab only accepts from a trusted event
 *     (run, insert, delete, save, restart) use native guest input.
 *
 * The page half also contributes a `jupyter` Sidebar tab that shows the attached
 * notebook, its kernel and its cells, and lets a person reveal a cell, refresh,
 * save, or open a JupyterLab address.
 */
window.__ModuleLoader__.load({
  id: 'dsh-jupyter-lab-agent',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace used by the panel and its guide card. */
    const NS = 'jupyterLab'
    /** Tab-type identity; also the keyed slot dispatch key. */
    const PANEL_ID = 'dsh-jupyter-lab-agent/panel'
    /** Tab kind opened by the guide entry and `openTab('jupyter')`. */
    const PANEL_KIND = 'jupyter'
    /** Host route root for the bridge. */
    const PLUGIN_ROOT = 'plugin/jupyter-lab-agent'
    const MAX_BACKOFF_MS = 5_000
    const BASE_BACKOFF_MS = 400
    const GUEST_TIMEOUT_MS = 25_000
    const READ_TIMEOUT_MS = 60_000
    const RUN_TIMEOUT_MS = 300_000
    const NATIVE_SETTLE_MS = 90
    const OFFSCREEN_NOTE = 'The calling conversation is not the one on screen; the command ran on its hidden sidebar tab and is not visible right now.'

    const EN = {
      tab: { title: 'JupyterLab' },
      guide: { title: 'JupyterLab', description: 'Control the live notebook\'s cells' },
      panel: {
        title: 'JupyterLab',
        noPage: 'No JupyterLab page is open in this conversation\'s sidebar browser.',
        openHint: 'Paste the JupyterLab address and open it in the sidebar browser.',
        open: 'Open in sidebar',
        urlPlaceholder: 'http://host:8888/lab/tree/notebook.ipynb',
        notebook: 'Notebook',
        kernel: 'Kernel',
        status: 'Status',
        cells: 'Cells',
        mode: 'Mode',
        refresh: 'Refresh',
        reveal: 'Show JupyterLab',
        save: 'Save notebook',
        saved: 'Notebook saved.',
        attached: 'Attached to the JupyterLab tab in this sidebar.',
        detached: 'Not attached',
        loading: 'Reading the notebook…',
        empty: 'The notebook has no cells yet.',
        idle: 'Idle',
        busy: 'Busy',
        unknown: 'Unknown',
        cellIndex: '#',
        cellType: 'Type',
        cellSource: 'Source',
        cellOutput: 'Output',
        clickToReveal: 'Select a row to reveal that cell in JupyterLab.',
        error: 'Could not read the notebook:',
        refreshHint: 'Reads every cell; long notebooks may take a moment.',
        dirty: 'Unsaved changes',
        clean: 'Saved',
        noKernel: 'No kernel',
        openPage: 'Open JupyterLab',
        autoRefresh: 'Refresh while visible',
        noNotebook: 'JupyterLab is open, but no notebook is active. Open or create a notebook there.',
      },
    }
    const ZH = {
      tab: { title: 'JupyterLab' },
      guide: { title: 'JupyterLab', description: '直接操作当前笔记本的单元格' },
      panel: {
        title: 'JupyterLab',
        noPage: '当前会话的侧边栏浏览器里还没有打开 JupyterLab 页面。',
        openHint: '粘贴 JupyterLab 地址，在侧边栏浏览器中打开。',
        open: '在侧边栏打开',
        urlPlaceholder: 'http://主机:8888/lab/tree/笔记本.ipynb',
        notebook: '笔记本',
        kernel: '内核',
        status: '状态',
        cells: '单元格',
        mode: '模式',
        refresh: '刷新',
        reveal: '显示 JupyterLab',
        save: '保存笔记本',
        saved: '笔记本已保存。',
        attached: '已连接到本侧边栏的 JupyterLab 标签页。',
        detached: '未连接',
        loading: '正在读取笔记本…',
        empty: '笔记本还没有单元格。',
        idle: '空闲',
        busy: '忙碌',
        unknown: '未知',
        cellIndex: '#',
        cellType: '类型',
        cellSource: '源码',
        cellOutput: '输出',
        clickToReveal: '点击一行即可在 JupyterLab 中定位该单元格。',
        error: '读取笔记本失败：',
        refreshHint: '会读取全部单元格，长笔记本可能需要一点时间。',
        dirty: '有未保存修改',
        clean: '已保存',
        noKernel: '无内核',
        openPage: '打开 JupyterLab',
        autoRefresh: '可见时自动刷新',
        noNotebook: 'JupyterLab 已打开，但当前没有活动笔记本。请先打开或新建一个。',
      },
    }

    // -----------------------------------------------------------------------
    // Small utilities
    // -----------------------------------------------------------------------

    /**
     * Flatten one nested dictionary into the dot-key form the locale service uses.
     * @param value - nested dictionary or leaf.
     * @param prefix - accumulated key prefix.
     * @returns flat key map.
     */
    function flatLocale(value, prefix = '') {
      const out = {}
      for (const [key, entry] of Object.entries(value)) {
        const next = prefix === '' ? key : `${prefix}.${key}`
        if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) Object.assign(out, flatLocale(entry, next))
        else out[next] = entry
      }
      return out
    }

    /** @param path - route relative to the application root. @returns absolute URL. */
    function hostUrl(path) {
      const raw = typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI !== ''
        ? document.baseURI
        : 'http://dsh.internal/'
      const base = new URL(raw)
      base.search = ''
      base.hash = ''
      if (!base.pathname.endsWith('/')) base.pathname += '/'
      return new URL(path.replace(/^\/+/, ''), base.href).toString()
    }

    /** @returns a fresh opaque page-instance id. */
    function newClientId() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
      } catch {
        /* fall through */
      }
      return `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }

    /** @param error - thrown value. @returns a printable message. */
    function messageOf(error) {
      if (error instanceof Error) return error.message
      return String(error)
    }

    /** @param ms - milliseconds. @returns a promise resolving after the delay. */
    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms))
    }

    /**
     * Race one promise against a deadline.
     * @param promise - the operation to bound.
     * @param ms - deadline in milliseconds.
     * @param label - what timed out.
     * @returns the operation's result.
     */
    function withTimeout(promise, ms, label) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`${label} did not finish within ${Math.round(ms / 1000)}s; the JupyterLab page is unresponsive.`))
        }, ms)
        Promise.resolve(promise).then(
          (value) => {
            clearTimeout(timer)
            resolve(value)
          },
          (error) => {
            clearTimeout(timer)
            reject(error)
          },
        )
      })
    }

    // -----------------------------------------------------------------------
    // Sidebar lookup
    // -----------------------------------------------------------------------

    /** @param ctx - client plugin context. @returns the session the sidebar shows. */
    function mountedSession(ctx) {
      try {
        const value = ctx.sidebarRight?.mounted?.getSnapshot?.()
        return typeof value === 'string' && value !== '' ? value : undefined
      } catch {
        return undefined
      }
    }

    /** @param ctx - client plugin context. @returns every open tab record. */
    function allOpenTabs(ctx) {
      try {
        const value = ctx.sidebarRight?.openTabs?.getSnapshot?.()
        return Array.isArray(value) ? value : []
      } catch {
        return []
      }
    }

    /**
     * @param ctx - client plugin context.
     * @param sessionId - session to filter by.
     * @returns the session's native browser tabs.
     */
    function browserTabs(ctx, sessionId) {
      return allOpenTabs(ctx).filter((tab) => tab !== null && typeof tab === 'object' && tab.kind === 'browser' && tab.sessionId === sessionId)
    }

    /**
     * Locate the native guest of one sidebar browser tab.
     * @param sessionId - owning conversation.
     * @param tabId - sidebar tab id.
     * @returns the live `<webview>` element.
     */
    function findWebview(sessionId, tabId) {
      const roots = typeof document === 'undefined' ? [] : [...document.querySelectorAll('[data-sidebar-right-session]')]
      const root = roots.find((element) => element.dataset.sidebarRightSession === sessionId)
      if (root === undefined) {
        throw new Error(`The right sidebar has no surface for conversation ${sessionId}; open that conversation and its JupyterLab tab, then retry.`)
      }
      const marker = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(tabId) : tabId
      for (const wrapper of root.querySelectorAll(`[data-sidebar-right-tab="${marker}"]`)) {
        const webview = wrapper.querySelector('webview')
        if (webview !== null) return webview
      }
      throw new Error(`Browser tab ${tabId} has no native guest mounted yet; focus that tab in the sidebar and retry.`)
    }

    /**
     * Find a webview without throwing.
     * @param sessionId - owning conversation.
     * @param tabId - sidebar tab id.
     * @returns the webview or undefined.
     */
    function tryFindWebview(sessionId, tabId) {
      try {
        return findWebview(sessionId, tabId)
      } catch {
        return undefined
      }
    }

    /**
     * Describe one browser tab from the native guest.
     * @param sessionId - owning conversation.
     * @param tabId - sidebar tab id.
     * @returns `{tabId, url, title, loading}`.
     */
    function tabFacts(sessionId, tabId) {
      const webview = tryFindWebview(sessionId, tabId)
      if (webview === undefined) return { tabId }
      try {
        return {
          tabId,
          ...(typeof webview.getURL === 'function' ? { url: String(webview.getURL()) } : {}),
          ...(typeof webview.getTitle === 'function' ? { title: String(webview.getTitle()) } : {}),
          ...(typeof webview.isLoading === 'function' ? { loading: webview.isLoading() === true } : {}),
        }
      } catch {
        return { tabId }
      }
    }

    /** @param url - page URL. @returns whether it looks like a JupyterLab or notebook page. */
    function looksJupyter(url, title) {
      const value = typeof url === 'string' ? url : ''
      const text = typeof title === 'string' ? title : ''
      return /\/lab(?:\/|$|\?)/.test(value)
        || /\/tree\//.test(value)
        || /\/notebooks\//.test(value)
        || /\/nbclassic\//.test(value)
        || /jupyter\s*lab/i.test(text)
        || /jupyterlab/i.test(text)
    }

    /**
     * Resolve the JupyterLab browser tab to drive.
     * @param ctx - client plugin context.
     * @param sessionId - calling conversation.
     * @param tabId - model-supplied tab id or undefined.
     * @returns `{ tabId, webview, url, title }`.
     */
    function resolveJupyterTab(ctx, sessionId, tabId) {
      const tabs = browserTabs(ctx, sessionId)
      if (tabs.length === 0) {
        throw new Error('[no-browser-tab] No browser tab is open in this conversation\'s right sidebar. Open JupyterLab there first (the jupyter action "open" can do it), then retry.')
      }
      const described = tabs.map((tab) => ({ tab, ...tabFacts(sessionId, tab.tabId) }))
      if (typeof tabId === 'string' && tabId !== '') {
        const chosen = described.find((entry) => entry.tab.tabId === tabId)
        if (chosen === undefined) {
          throw new Error(`[no-tab] Browser tab "${tabId}" is not open in this conversation; open tabs: ${described.map((entry) => entry.tab.tabId).join(', ')}.`)
        }
        const webview = tryFindWebview(sessionId, chosen.tab.tabId)
        if (webview === undefined) throw new Error(`[no-guest] Browser tab "${tabId}" has no mounted page yet; focus it in the sidebar and retry.`)
        return { tabId: chosen.tab.tabId, webview, url: chosen.url, title: chosen.title }
      }
      const matches = described.filter((entry) => looksJupyter(entry.url, entry.title))
      const only = described.length === 1 ? described[0] : undefined
      const chosen = matches[0] ?? only
      if (chosen === undefined) {
        const list = described.map((entry) => `${entry.tab.tabId} ${entry.title ?? ''} ${entry.url ?? ''}`.trim()).join('; ')
        throw new Error(`[no-jupyter-tab] No JupyterLab tab was found in this conversation's sidebar (open tabs: ${list}). Open the JupyterLab address there, or pass tabId.`)
      }
      const webview = tryFindWebview(sessionId, chosen.tab.tabId)
      if (webview === undefined) throw new Error(`[no-guest] The JupyterLab tab "${chosen.tab.tabId}" has no mounted page yet; focus it in the sidebar and retry.`)
      return { tabId: chosen.tab.tabId, webview, url: chosen.url, title: chosen.title }
    }

    /**
     * Reveal and focus a sidebar tab so native guest input can reach it.
     * @param ctx - client plugin context.
     * @param tabId - sidebar tab id.
     * @param webview - the tab's guest.
     */
    async function ensureVisible(ctx, tabId, webview) {
      try {
        if (ctx.sidebarRight?.isExpanded?.() === false) ctx.sidebarRight.toggleExpanded()
      } catch {
        /* best effort */
      }
      try {
        ctx.sidebarRight?.focus?.(tabId)
      } catch {
        /* best effort */
      }
      await sleep(160)
      let rect
      try {
        rect = webview.getBoundingClientRect()
      } catch {
        rect = undefined
      }
      if (rect === undefined || rect.width < 2 || rect.height < 2) {
        throw new Error('[guest-hidden] The JupyterLab tab is not visible, so trusted input cannot reach it. Expand the right sidebar and focus that tab, then retry.')
      }
      try {
        webview.focus()
      } catch {
        /* best effort */
      }
      await sleep(NATIVE_SETTLE_MS)
    }

    // -----------------------------------------------------------------------
    // Guest execution and native input
    // -----------------------------------------------------------------------

    /**
     * Run one self-contained function inside the JupyterLab guest.
     * @param webview - native guest element.
     * @param fn - self-contained function, optionally async.
     * @param arg - JSON-serializable single argument.
     * @param timeoutMs - bound for the call.
     * @returns the guest result.
     */
    async function runInGuest(webview, fn, arg, timeoutMs = GUEST_TIMEOUT_MS) {
      const source = `(${fn.toString()})(${JSON.stringify(arg === undefined ? null : arg)})`
      try {
        return await withTimeout(Promise.resolve().then(() => webview.executeJavaScript(source, false)), timeoutMs, 'The JupyterLab page script')
      } catch (error) {
        if (messageOf(error).includes('did not finish within')) throw error
        throw new Error(`The JupyterLab page rejected the script: ${messageOf(error)}`)
      }
    }

    /** @param webview - guest. @returns its zoom factor. */
    function zoomOf(webview) {
      try {
        const factor = Number(typeof webview.getZoomFactor === 'function' ? webview.getZoomFactor() : 1)
        return Number.isFinite(factor) && factor > 0 ? factor : 1
      } catch {
        return 1
      }
    }

    /**
     * Tell the page that the next input is the agent's, not the user's.
     * @param webview - guest.
     * @param active - whether agent input is starting or ending.
     */
    async function markAgentInput(webview, active) {
      try {
        await guest(webview, { op: 'agentInput', active }, 5_000)
      } catch {
        /* the tracker is best effort; never block input on it */
      }
    }

    /**
     * Dispatch one trusted native mouse click.
     * @param webview - guest.
     * @param point - guest CSS coordinates `{x, y}`.
     */
    async function nativeClick(webview, point) {
      const factor = zoomOf(webview)
      const x = Math.round(point.x * factor)
      const y = Math.round(point.y * factor)
      await markAgentInput(webview, true)
      try {
        webview.focus()
        webview.sendInputEvent({ type: 'mouseMove', x, y })
        webview.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
        webview.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
      } catch (error) {
        throw new Error(`[native-input-failed] ${messageOf(error)}`)
      } finally {
        await markAgentInput(webview, false)
      }
      await sleep(NATIVE_SETTLE_MS)
    }

    /**
     * Dispatch one trusted native key press.
     * @param webview - guest.
     * @param keyCode - Electron key code, e.g. `a`, `Enter`, `Escape`.
     * @param modifiers - `shift`, `control`, `alt`, `meta`.
     * @param printable - whether to emit the character event.
     */
    async function nativeKey(webview, keyCode, modifiers = [], printable = false) {
      const base = { type: 'keyDown', keyCode, ...(modifiers.length > 0 ? { modifiers } : {}) }
      await markAgentInput(webview, true)
      try {
        webview.focus()
        webview.sendInputEvent(base)
        if (printable) webview.sendInputEvent({ type: 'char', keyCode })
        else if (keyCode === 'Enter') webview.sendInputEvent({ type: 'char', keyCode: '\r' })
        webview.sendInputEvent({ type: 'keyUp', keyCode, ...(modifiers.length > 0 ? { modifiers } : {}) })
      } catch (error) {
        throw new Error(`[native-input-failed] ${messageOf(error)}`)
      } finally {
        await markAgentInput(webview, false)
      }
      await sleep(NATIVE_SETTLE_MS)
    }

    /**
     * Select one cell with native input and leave it in command mode.
     * @param webview - guest.
     * @param point - the cell prompt center.
     */
    async function selectCell(webview, point) {
      await nativeClick(webview, point)
      await nativeKey(webview, 'Escape')
    }

    // -----------------------------------------------------------------------
    // Guest-side JupyterLab adapter
    // -----------------------------------------------------------------------

    /**
     * One self-contained operation inside the JupyterLab page.
     *
     * Only reads the DOM and CodeMirror nodes; no JupyterLab module import and
     * no assumption about `window.jupyterapp` being exposed.
     * @param arg - `{ op, ... }`.
     * @returns the operation result.
     */
    function guestJupyter(arg) {
      const OP = arg && arg.op
      const doc = document
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      const q = (selector, root) => (root ?? doc).querySelector(selector)
      const qa = (selector, root) => Array.from((root ?? doc).querySelectorAll(selector))
      const visible = (el) => {
        if (!el) return false
        const rect = el.getBoundingClientRect()
        return rect.width > 1 && rect.height > 1
      }
      const cancelled = () => window.__jupyterAgentCancel === true
      const rectCenter = (el) => {
        const rect = el.getBoundingClientRect()
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, width: rect.width, height: rect.height }
      }
      function panel() {
        const panels = qa('.jp-NotebookPanel')
        const shown = panels.filter((entry) => visible(entry))
        const focused = shown.find((entry) => doc.activeElement !== null && entry.contains(doc.activeElement))
        const withActiveCell = shown.find((entry) => entry.querySelector('.jp-Cell.jp-mod-active') !== null)
        return focused ?? withActiveCell ?? shown[0] ?? panels[0] ?? null
      }
      function notebook() {
        return panel()?.querySelector('.jp-Notebook') ?? null
      }
      function currentTab() {
        const tabs = qa('.lm-DockPanel-tabBar .lm-TabBar-tab')
        const current = tabs.find((entry) => entry.classList.contains('lm-mod-current') && typeof entry.title === 'string' && /Path:/.test(entry.title))
          ?? tabs.find((entry) => entry.classList.contains('lm-mod-current'))
        if (!current) return {}
        const match = /Path:\s*(.+)/.exec(typeof current.title === 'string' ? current.title : '')
        const label = (current.querySelector('.lm-TabBar-tabLabel')?.textContent ?? '').trim()
        return {
          label: label || (typeof current.title === 'string' ? current.title.split('\n')[0] : ''),
          path: typeof match?.[1] === 'string' ? match[1].trim() : undefined,
          dirty: current.classList.contains('jp-mod-dirty'),
        }
      }
      function kernelInfo() {
        for (const el of qa('#jp-main-statusbar .jp-StatusBar-TextItem')) {
          const text = (el.textContent ?? '').trim()
          const match = /^(.+?)\s*\|\s*(Idle|Busy|Starting|Restarting|Dead|Autorestarting|Unknown)$/i.exec(text)
          if (match !== null) return { name: match[1].trim(), status: match[2], text }
        }
        return {}
      }
      function mode() {
        const match = /Mode:\s*(Edit|Command)/i.exec(q('#jp-main-statusbar')?.textContent ?? '')
        return match === null ? undefined : match[1]
      }
      function cellEls() {
        const nb = notebook()
        return nb === null ? [] : qa('.jp-Cell', nb)
      }
      function cellByIndex(index) {
        return cellEls().find((entry) => Number(entry.getAttribute('data-windowed-list-index')) === index) ?? null
      }
      function cellTypeOf(el) {
        if (el.classList.contains('jp-MarkdownCell')) return 'markdown'
        if (el.classList.contains('jp-RawCell')) return 'raw'
        return 'code'
      }
      function execCountOf(el) {
        const text = (el.querySelector('.jp-InputArea-prompt')?.textContent ?? '').trim()
        const match = /^\[(\d+)\]:?$/.exec(text)
        return match === null ? null : Number(match[1])
      }
      function promptText(el) {
        return (el.querySelector('.jp-InputArea-prompt')?.textContent ?? '').trim()
      }
      function sourceOf(el) {
        const content = el.querySelector('.cm-content')
        if (!content) return undefined
        return qa('.cm-line', content).map((line) => line.textContent ?? '').join('\n')
      }
      function sourcePreview(el) {
        const source = sourceOf(el)
        if (source === undefined) return undefined
        const first = source.split('\n').find((line) => line.trim() !== '')
        return first === undefined ? '' : first.trim().slice(0, 140)
      }
      function outputRecords(el, includeImages, maxChars) {
        const records = []
        for (const out of qa('.jp-OutputArea-output', el)) {
          const mime = out.getAttribute('data-mime-type') ?? ''
          const record = { mime }
          const isError = /stderr|error/i.test(mime)
          if (isError) record.error = true
          if (/^image\//.test(mime) || mime === 'application/pdf') {
            const img = out.querySelector('img')
            const src = img?.getAttribute('src') ?? ''
            if (includeImages === true && /^data:image\//.test(src)) {
              const comma = src.indexOf(',')
              record.image = src.slice(comma + 1)
              record.mediaType = /^data:([^;]+)/.exec(src)?.[1] ?? mime
              record.width = img?.naturalWidth || undefined
              record.height = img?.naturalHeight || undefined
            } else {
              record.text = `[${mime}${img?.naturalWidth ? ` ${img.naturalWidth}x${img.naturalHeight}` : ''}]`
            }
            records.push(record)
            continue
          }
          const text = mime === 'text/html'
            ? (out.innerText ?? out.textContent ?? '')
            : (out.textContent ?? '')
          record.text = truncateOutput(text, maxChars, isError)
          if (mime === 'text/html') {
            const html = out.querySelector('.jp-RenderedHTMLCommon')?.innerHTML
            if (typeof html === 'string' && html !== '') record.html = html.slice(0, 4000)
          }
          records.push(record)
        }
        return records
      }
      function truncateOutput(text, limit, keepTail) {
        if (text.length <= limit) return text
        if (keepTail === true) {
          return `… (${text.length - limit} leading characters omitted; the end of this error follows)\n${text.slice(-limit)}`
        }
        return `${text.slice(0, limit)}\n… (${text.length - limit} characters omitted)`
      }
      function outputPreview(el) {
        const outs = qa('.jp-OutputArea-output', el)
        if (outs.length === 0) return ''
        const last = outs[outs.length - 1]
        const mime = last.getAttribute('data-mime-type') ?? ''
        const raw = last.textContent ?? ''
        if (/stderr|error/i.test(mime)) {
          const lines = raw.split('\n').map((line) => line.trim()).filter((line) => line !== '')
          return (lines[lines.length - 1] ?? raw).slice(0, 160)
        }
        return raw.replace(/\s+/g, ' ').trim().slice(0, 120)
      }
      function outerEl() {
        const nb = notebook()
        return nb?.querySelector('.jp-WindowedPanel-outer') ?? q('.jp-WindowedPanel-outer')
      }
      function baseUrl() {
        const fromBody = typeof document.body?.dataset?.baseUrl === 'string' ? document.body.dataset.baseUrl : ''
        if (fromBody !== '') return fromBody.endsWith('/') ? fromBody : `${fromBody}/`
        const at = location.pathname.indexOf('/lab')
        return at >= 0 ? `${location.pathname.slice(0, at)}/` : '/'
      }
      async function savedNotebook() {
        const path = currentTab().path
        if (typeof path !== 'string' || path === '') return { ok: false, error: 'the active notebook has no file path yet' }
        const url = `${baseUrl()}api/contents/${path.split('/').map(encodeURIComponent).join('/')}?content=1&type=notebook`
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined
        const timer = controller === undefined ? undefined : setTimeout(() => controller.abort(), 8000)
        try {
          const response = await fetch(url, {
            credentials: 'include',
            cache: 'no-store',
            ...(controller === undefined ? {} : { signal: controller.signal }),
          })
          if (!response.ok) return { ok: false, error: `HTTP ${response.status} for the notebook contents` }
          const payload = await response.json()
          const content = payload?.content
          if (content === null || typeof content !== 'object' || !Array.isArray(content.cells)) {
            return { ok: false, error: 'the contents API returned no notebook cells' }
          }
          return { ok: true, path, content }
        } catch (error) {
          return { ok: false, error: `could not read the saved notebook: ${String(error?.message ?? error)}` }
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      }
      function stripAnsi(text) {
        return String(text).replace(/\u001b\[[0-9;]*m/g, '')
      }
      function stripTags(html) {
        return String(html).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
      }
      function asText(value) {
        return Array.isArray(value) ? value.join('') : String(value ?? '')
      }
      function savedOutput(output, includeImages, maxChars) {
        const type = output?.output_type
        if (type === 'stream') {
          const text = Array.isArray(output.text) ? output.text.join('') : String(output.text ?? '')
          const isError = output.name === 'stderr'
          return {
            mime: isError ? 'application/vnd.jupyter.stderr' : 'application/vnd.jupyter.stdout',
            ...(isError ? { error: true } : {}),
            text: truncateOutput(text, maxChars, isError),
          }
        }
        if (type === 'error') {
          const traceback = Array.isArray(output.traceback) ? output.traceback.map(stripAnsi).join('\n') : String(output.traceback ?? '')
          const text = `${traceback}\n${output.ename ?? 'Error'}: ${output.evalue ?? ''}`
          return { mime: 'application/vnd.jupyter.stderr', error: true, text: truncateOutput(text, maxChars, true) }
        }
        const data = output?.data !== null && typeof output.data === 'object' ? output.data : {}
        if (data['image/png'] !== undefined && includeImages === true) {
          return { mime: 'image/png', image: asText(data['image/png']), mediaType: 'image/png' }
        }
        if (data['text/html'] !== undefined) {
          const html = asText(data['text/html'])
          const plain = data['text/plain'] !== undefined ? asText(data['text/plain']) : stripTags(html)
          return { mime: 'text/html', text: truncateOutput(plain, maxChars, false), html: html.slice(0, 4000) }
        }
        if (data['text/plain'] !== undefined) return { mime: 'text/plain', text: truncateOutput(asText(data['text/plain']), maxChars, false) }
        if (data['text/latex'] !== undefined) return { mime: 'text/latex', text: truncateOutput(asText(data['text/latex']), maxChars, false) }
        if (data['application/json'] !== undefined) return { mime: 'application/json', text: truncateOutput(asText(data['application/json']), maxChars, false) }
        if (data['image/png'] !== undefined) return { mime: 'image/png', text: '[image/png]' }
        return { mime: 'text/plain', text: '[unsupported output]' }
      }
      function savedPreview(outputs) {
        if (!Array.isArray(outputs) || outputs.length === 0) return ''
        const last = outputs[outputs.length - 1]
        const text = String(last.text ?? '').trim()
        if (last.error === true) {
          const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '')
          return (lines[lines.length - 1] ?? '').slice(0, 160)
        }
        return text.replace(/\s+/g, ' ').slice(0, 120)
      }
      function savedPreviewOfCell(cell) {
        const outputs = Array.isArray(cell?.outputs) ? cell.outputs : []
        if (outputs.length === 0) return ''
        const last = outputs[outputs.length - 1]
        if (last?.output_type === 'stream') {
          const text = Array.isArray(last.text) ? last.text.join('') : String(last.text ?? '')
          return text.replace(/\s+/g, ' ').slice(0, 120)
        }
        if (last?.output_type === 'error') return `${last.ename ?? 'Error'}: ${last.evalue ?? ''}`.slice(0, 160)
        const data = last?.data !== null && typeof last?.data === 'object' ? last.data : {}
        const text = data['text/plain'] !== undefined
          ? asText(data['text/plain'])
          : data['text/html'] !== undefined
            ? stripTags(asText(data['text/html']))
            : data['image/png'] !== undefined ? '[image/png]' : ''
        return text.replace(/\s+/g, ' ').slice(0, 120)
      }
      function savedCellPayload(cell, index, includeOutputs, includeImages, maxChars) {
        const rawSource = Array.isArray(cell?.source) ? cell.source.join('') : String(cell?.source ?? '')
        const outputs = includeOutputs === true && Array.isArray(cell?.outputs)
          ? cell.outputs.map((output) => savedOutput(output, includeImages, maxChars))
          : []
        return {
          index,
          cellType: cell?.cell_type ?? 'code',
          executionCount: typeof cell?.execution_count === 'number' ? cell.execution_count : null,
          active: false,
          selected: false,
          running: false,
          source: truncateOutput(rawSource, maxChars, false),
          outputPreview: includeOutputs === true ? savedPreview(outputs) : savedPreviewOfCell(cell),
          ...(includeOutputs === true ? { outputs } : {}),
          saved: true,
        }
      }
      async function ensureCell(index, restore) {
        let cell = cellByIndex(index)
        if (cell && visible(cell)) {
          cell.scrollIntoView({ block: 'center' })
          await sleep(70)
          return cellByIndex(index)
        }
        const outer = outerEl()
        if (!outer) return null
        const saved = outer.scrollTop
        outer.scrollTop = 0
        await sleep(70)
        let guard = 0
        while (guard < 400) {
          if (cancelled()) {
            outer.scrollTop = saved
            await sleep(30)
            return null
          }
          cell = cellByIndex(index)
          if (cell && visible(cell)) {
            cell.scrollIntoView({ block: 'center' })
            await sleep(90)
            cell = cellByIndex(index)
            if (restore === true) {
              outer.scrollTop = saved
              await sleep(50)
            }
            return cellByIndex(index) ?? cell
          }
          const before = outer.scrollTop
          outer.scrollTop = Math.min(outer.scrollHeight, outer.scrollTop + Math.max(240, outer.clientHeight * 0.72))
          await sleep(70)
          if (outer.scrollTop === before) break
        }
        outer.scrollTop = saved
        await sleep(50)
        return null
      }
      function cellPayload(el, includeOutputs, includeImages, maxChars) {
        const index = Number(el.getAttribute('data-windowed-list-index'))
        const source = sourceOf(el)
        const payload = {
          index,
          cellType: cellTypeOf(el),
          executionCount: execCountOf(el),
          active: el.classList.contains('jp-mod-active'),
          selected: el.classList.contains('jp-mod-selected'),
          running: promptText(el) === '[*]:',
          source: source === undefined ? '' : (source.length > maxChars ? `${source.slice(0, maxChars)}\n… (${source.length - maxChars} characters omitted)` : source),
          outputPreview: outputPreview(el),
        }
        if (includeOutputs === true) payload.outputs = outputRecords(el, includeImages === true, maxChars)
        return payload
      }
      async function collectCells(includeOutputs, includeImages, maxChars, budgetMs) {
        const outer = outerEl()
        const saved = outer?.scrollTop ?? 0
        const deadline = Date.now() + (typeof budgetMs === 'number' ? budgetMs : 12_000)
        const byIndex = new Map()
        const collect = () => {
          for (const el of cellEls()) {
            const index = Number(el.getAttribute('data-windowed-list-index'))
            if (Number.isFinite(index) && !byIndex.has(index) && visible(el)) {
              byIndex.set(index, cellPayload(el, includeOutputs, includeImages, maxChars))
            }
          }
        }
        if (outer) {
          outer.scrollTop = 0
          await sleep(90)
        }
        let guard = 0
        let truncated = false
        while (guard < 500) {
          collect()
          if (!outer) break
          if (cancelled()) {
            truncated = true
            break
          }
          if (Date.now() > deadline) {
            truncated = true
            break
          }
          const before = outer.scrollTop
          outer.scrollTop = Math.min(outer.scrollHeight, outer.scrollTop + Math.max(240, outer.clientHeight * 0.72))
          await sleep(70)
          if (outer.scrollTop === before) {
            collect()
            break
          }
        }
        if (outer) {
          outer.scrollTop = saved
          await sleep(40)
        }
        return { cells: [...byIndex.values()].sort((left, right) => left.index - right.index), truncated }
      }
      function activityState() {
        if (typeof window.__jupyterLabAgentActivity !== 'object' || window.__jupyterLabAgentActivity === null) {
          const state = { at: 0, agent: false, ignoreUntil: 0 }
          window.__jupyterLabAgentActivity = state
          const mark = () => {
            const current = window.__jupyterLabAgentActivity
            if (current.agent === true || Date.now() < current.ignoreUntil) return
            current.at = Date.now()
          }
          for (const type of ['pointerdown', 'keydown', 'beforeinput', 'paste', 'wheel', 'touchstart']) {
            document.addEventListener(type, mark, true)
          }
        }
        return window.__jupyterLabAgentActivity
      }
      function busyState() {
        const kernel = kernelInfo()
        const runningCells = cellEls()
          .filter((el) => promptText(el) === '[*]:')
          .map((el) => Number(el.getAttribute('data-windowed-list-index')))
          .filter((value) => Number.isFinite(value))
        const status = kernel.status ?? ''
        const busy = status === 'Busy' || status === 'Starting' || status === 'Restarting' || runningCells.length > 0
        return { kernel, runningCells, busy }
      }
      function info() {
        const tab = currentTab()
        const nb = notebook()
        const cells = cellEls()
        const maxIndex = cells.reduce((max, el) => Math.max(max, Number(el.getAttribute('data-windowed-list-index')) || 0), -1)
        const state = busyState()
        const activity = activityState()
        const active = document.activeElement
        const activeEditable = active !== null && typeof active.closest === 'function' && active.closest('.cm-content') !== null
        const activeCell = q('.jp-Cell.jp-mod-active')
        const activeCellIndex = activeCell === null ? undefined : Number(activeCell.getAttribute('data-windowed-list-index'))
        const selectedCellIndices = qa('.jp-Cell.jp-mod-selected')
          .map((el) => Number(el.getAttribute('data-windowed-list-index')))
          .filter((value) => Number.isFinite(value))
        const lastCellIndex = maxIndex >= 0 ? maxIndex : undefined
        return {
          isJupyterLab: q('#jp-main-dock-panel') !== null || q('.jp-NotebookPanel') !== null,
          url: location.href,
          title: document.title,
          busy: state.busy,
          runningCells: state.runningCells,
          activeEditable,
          lastActivityAt: activity.at,
          mode: mode(),
          notebook: nb === null
            ? undefined
            : {
                name: tab.label,
                path: tab.path,
                dirty: tab.dirty,
                cellCount: Math.max(cells.length, maxIndex + 1),
                lastCellIndex,
                activeCellIndex,
                selectedCellIndices,
                mode: mode(),
                busy: state.busy,
                runningCells: state.runningCells,
              },
          kernel: state.kernel,
          hasAppGlobal: typeof window.jupyterapp !== 'undefined',
        }
      }
      function textOfButton(button) {
        return (button.textContent ?? button.getAttribute('aria-label') ?? button.title ?? '').replace(/\s+/g, ' ').trim()
      }
      async function dialogButtons() {
        const dialogs = qa('.jp-Dialog').filter((entry) => visible(entry))
        const buttons = []
        for (const dialog of dialogs) {
          for (const button of qa('button', dialog)) {
            if (!visible(button)) continue
            buttons.push({ text: textOfButton(button), ...rectCenter(button) })
          }
        }
        return { dialogs: dialogs.length, buttons }
      }
      async function waitCell(index, beforePrompt, timeoutMs) {
        const started = Date.now()
        let busySeen = false
        let lastPrompt = ''
        let stable = 0
        while (Date.now() - started < timeoutMs) {
          if (cancelled()) {
            const cell = cellByIndex(index)
            return { status: 'cancelled', prompt: cell ? promptText(cell) : '', kernel: kernelInfo() }
          }
          const cell = cellByIndex(index)
          const prompt = cell ? promptText(cell) : ''
          const kernel = kernelInfo()
          const busy = kernel.status === 'Busy' || prompt === '[*]:'
          if (busy) busySeen = true
          if (busySeen && !busy) {
            await sleep(140)
            return { status: 'done', prompt: promptText(cellByIndex(index)), kernel: kernelInfo() }
          }
          if (!busySeen && prompt !== '' && prompt !== beforePrompt && !busy) {
            stable += 1
            if (stable >= 2) return { status: 'done', prompt, kernel }
          } else {
            stable = 0
          }
          if (prompt !== lastPrompt) lastPrompt = prompt
          await sleep(110)
        }
        const cell = cellByIndex(index)
        return { status: 'timeout', prompt: cell ? promptText(cell) : '', kernel: kernelInfo() }
      }
      async function runOp() {
        if (OP === 'info') return { ok: true, value: info() }
        if (OP === 'agentInput') {
          const state = activityState()
          if (arg.active === true) {
            state.agent = true
          } else {
            state.agent = false
            state.ignoreUntil = Date.now() + 400
          }
          return { ok: true, value: { agent: state.agent, at: state.at } }
        }
        if (OP === 'diagnose') {
          return {
            ok: true,
            value: {
              appRoot: q('#jp-main-dock-panel') !== null,
              notebook: notebook() !== null,
              cellCount: cellEls().length,
              codeMirror: q('.cm-content') !== null,
              toolbarCommands: qa('.jp-NotebookPanel-toolbar [data-command]').map((el) => el.getAttribute('data-command')),
              hasAppGlobal: typeof window.jupyterapp !== 'undefined',
              statusbar: q('#jp-main-statusbar') !== null,
            },
          }
        }
        if (OP === 'cells') {
          const maxChars = arg.maxChars ?? 4000
          const includeOutputs = arg.includeOutputs === true
          const mode = arg.sourceMode === 'live' || arg.sourceMode === 'saved' ? arg.sourceMode : 'auto'
          const dirty = currentTab().dirty === true
          const preferSaved = mode === 'saved' || (mode === 'auto' && !dirty)
          const savedValue = (saved) => {
            const cells = saved.content.cells.map((cell, index) => savedCellPayload(cell, index, includeOutputs, arg.includeImages === true, maxChars))
            const activeIndex = Number(q('.jp-Cell.jp-mod-active')?.getAttribute('data-windowed-list-index'))
            if (Number.isFinite(activeIndex) && cells[activeIndex] !== undefined) cells[activeIndex].active = true
            const liveCount = cellEls().length
            const stale = dirty || (liveCount > 0 && liveCount !== cells.length)
            return {
              ...info(),
              cells,
              source: 'saved',
              liveCellCount: liveCount,
              ...(stale ? { stale: true } : {}),
              ...(arg.includeImages === true ? { imagesIncluded: true } : {}),
            }
          }
          let saved
          if (preferSaved) {
            saved = await savedNotebook()
            if (saved.ok) return { ok: true, value: savedValue(saved) }
          }
          let collected
          try {
            collected = await collectCells(includeOutputs, arg.includeImages === true, maxChars, 45_000)
          } catch (error) {
            collected = { cells: [], truncated: false, error: String(error?.message ?? error) }
          }
          if (collected.cells.length > 0) {
            return {
              ok: true,
              value: {
                ...info(),
                cells: collected.cells,
                source: 'live',
                ...(collected.truncated ? { truncated: true } : {}),
                ...(collected.error === undefined ? {} : { fallbackError: collected.error }),
              },
            }
          }
          if (saved === undefined) saved = await savedNotebook()
          if (saved.ok) return { ok: true, value: savedValue(saved) }
          return { ok: false, error: `[cells-failed] ${saved.error ?? collected.error ?? 'could not read the notebook'}` }
        }
        if (OP === 'read') {
          const maxChars = arg.maxChars ?? 20_000
          const index = arg.index
          const rendered = cellByIndex(index)
          if (rendered !== null && visible(rendered)) {
            const payload = cellPayload(rendered, true, arg.includeImages === true, maxChars)
            return {
              ok: true,
              value: {
                ...info(),
                cell: { index, cellType: payload.cellType, executionCount: payload.executionCount, active: payload.active, source: payload.source, outputs: payload.outputs ?? [] },
                source: 'live',
              },
            }
          }
          const mode = arg.sourceMode === 'live' || arg.sourceMode === 'saved' ? arg.sourceMode : 'auto'
          const dirty = currentTab().dirty === true
          const preferSaved = mode === 'saved' || (mode === 'auto' && !dirty)
          const readSaved = async () => {
            const saved = await savedNotebook()
            if (!saved.ok || index < 0 || index >= saved.content.cells.length) return undefined
            const payload = savedCellPayload(saved.content.cells[index], index, true, arg.includeImages === true, maxChars)
            return {
              ok: true,
              value: {
                ...info(),
                cell: { index, cellType: payload.cellType, executionCount: payload.executionCount, active: false, source: payload.source, outputs: payload.outputs ?? [] },
                source: 'saved',
                ...(dirty ? { stale: true } : {}),
              },
            }
          }
          if (preferSaved) {
            const value = await readSaved()
            if (value !== undefined) return value
          }
          const outer = outerEl()
          const savedScroll = outer?.scrollTop ?? 0
          const cell = await ensureCell(index, false)
          if (cell !== null) {
            const payload = cellPayload(cell, true, arg.includeImages === true, maxChars)
            if (outer) {
              outer.scrollTop = savedScroll
              await sleep(40)
            }
            return {
              ok: true,
              value: {
                ...info(),
                cell: { index, cellType: payload.cellType, executionCount: payload.executionCount, active: payload.active, source: payload.source, outputs: payload.outputs ?? [] },
                source: 'live',
                ...(preferSaved ? {} : { note: 'the cell was offscreen; the view moved briefly to render it' }),
              },
            }
          }
          if (!preferSaved) {
            const value = await readSaved()
            if (value !== undefined) return value
          }
          return { ok: false, error: `[no-cell] cell ${index} is not in the notebook` }
        }
        if (OP === 'ensureCell') {
          const cell = await ensureCell(arg.index, arg.restore === true)
          if (cell === null) return { ok: false, error: `[no-cell] cell ${arg.index} is not in the notebook` }
          const prompt = cell.querySelector('.jp-InputArea-prompt')
          return {
            ok: true,
            value: {
              index: arg.index,
              cell: rectCenter(cell),
              prompt: prompt ? rectCenter(prompt) : rectCenter(cell),
              active: cell.classList.contains('jp-mod-active'),
              promptText: promptText(cell),
            },
          }
        }
        if (OP === 'cellState') {
          const cell = cellByIndex(arg.index)
          if (cell === null) return { ok: false, error: `[no-cell] cell ${arg.index} is not in the notebook` }
          return {
            ok: true,
            value: {
              index: arg.index,
              prompt: promptText(cell),
              executionCount: execCountOf(cell),
              outputCount: qa('.jp-OutputArea-output', cell).length,
              outputChars: (cell.querySelector('.jp-OutputArea')?.textContent ?? '').length,
              kernel: kernelInfo(),
              mode: mode(),
            },
          }
        }
        if (OP === 'waitCell') {
          return { ok: true, value: await waitCell(arg.index, arg.beforePrompt ?? '', arg.timeoutMs ?? 30_000) }
        }
        if (OP === 'waitIdle') {
          const started = Date.now()
          const budget = typeof arg.timeoutMs === 'number' ? arg.timeoutMs : 120_000
          while (Date.now() - started < budget) {
            if (cancelled()) {
              return { ok: true, value: { status: 'cancelled', kernel: busyState().kernel, waitedMs: Date.now() - started } }
            }
            const state = busyState()
            if (!state.busy) {
              await sleep(250)
              const again = busyState()
              if (!again.busy) {
                return { ok: true, value: { status: 'idle', kernel: again.kernel, waitedMs: Date.now() - started } }
              }
            }
            await sleep(300)
          }
          const state = busyState()
          return { ok: true, value: { status: 'timeout', kernel: state.kernel, runningCells: state.runningCells, waitedMs: Date.now() - started } }
        }
        if (OP === 'edit') {
          const cell = await ensureCell(arg.index, false)
          if (cell === null) return { ok: false, error: `[no-cell] cell ${arg.index} is not in the notebook` }
          const content = cell.querySelector('.cm-content')
          if (!content) return { ok: false, error: `[cell-not-rendered] cell ${arg.index} has no editor surface; scroll it into view and retry` }
          content.focus()
          const selection = window.getSelection()
          const range = doc.createRange()
          range.selectNodeContents(content)
          selection.removeAllRanges()
          selection.addRange(range)
          const source = typeof arg.source === 'string' ? arg.source : ''
          let ok = false
          if (source === '') ok = doc.execCommand('delete')
          else ok = doc.execCommand('insertText', false, source)
          if (doc.activeElement && typeof doc.activeElement.blur === 'function') doc.activeElement.blur()
          await sleep(90)
          const written = sourceOf(cell) ?? ''
          return {
            ok: true,
            value: {
              index: arg.index,
              applied: ok,
              written: written.length > 400 ? `${written.slice(0, 400)}…` : written,
              prompt: promptText(cell),
              cell: rectCenter(cell),
            },
          }
        }
        if (OP === 'toolbarRect') {
          const button = qa('.jp-NotebookPanel-toolbar [data-command]').find((el) => el.getAttribute('data-command') === arg.command)
          if (!button) return { ok: false, error: `[no-toolbar-button] "${arg.command}" is not in the notebook toolbar` }
          return { ok: true, value: { command: arg.command, ...rectCenter(button) } }
        }
        if (OP === 'dialogs') {
          return { ok: true, value: await dialogButtons() }
        }
        if (OP === 'settings') {
          return { ok: true, value: { ...info(), ...(await dialogButtons()) } }
        }
        return { ok: false, error: `[bad-op] unknown guest operation ${String(OP)}` }
      }
      return runOp()
    }

    /**
     * Call the guest adapter and unwrap its value.
     * @param webview - guest.
     * @param arg - operation argument.
     * @param timeoutMs - bound.
     * @returns the operation value.
     */
    async function guest(webview, arg, timeoutMs = GUEST_TIMEOUT_MS) {
      const result = await runInGuest(webview, guestJupyter, arg, timeoutMs)
      if (result === null || typeof result !== 'object') throw new Error('the JupyterLab page returned no result')
      if (result.ok !== true) throw new Error(result.error ?? 'the JupyterLab page rejected the operation')
      return result.value
    }

    // -----------------------------------------------------------------------
    // Command execution
    // -----------------------------------------------------------------------

    /**
     * Add a note when the calling conversation is not on screen.
     * @param ctx - client plugin context.
     * @param sessionId - calling conversation.
     * @param value - command value.
     * @returns the value, possibly with a note.
     */
    function withViewNote(ctx, sessionId, value) {
      const mounted = mountedSession(ctx)
      if (mounted !== undefined && mounted !== sessionId && value !== null && typeof value === 'object' && value.note === undefined) {
        return { ...value, note: OFFSCREEN_NOTE }
      }
      return value
    }

    /** @returns the platform accelerator modifier for Ctrl/Cmd shortcuts. */
    function accelModifiers() {
      try {
        return /mac|iphone|ipad/i.test(String(navigator.platform || navigator.userAgent || '')) ? ['meta'] : ['control']
      } catch {
        return ['control']
      }
    }

    /**
     * Save the notebook with the trusted shortcut and wait for the dirty mark.
     * @param webview - guest.
     * @returns `{ saved, dirty }`.
     */
    async function saveNotebook(webview) {
      await nativeKey(webview, 's', accelModifiers(), false)
      const deadline = Date.now() + 6000
      while (Date.now() < deadline) {
        const current = await guest(webview, { op: 'info' }, 10_000)
        if (current.notebook !== undefined && current.notebook.dirty !== true) return { saved: true, dirty: false }
        await sleep(200)
      }
      const current = await guest(webview, { op: 'info' }, 10_000)
      return { saved: false, dirty: current.notebook?.dirty !== false }
    }

    /**
     * Run one cell through the live notebook and wait for its result.
     * @param webview - guest.
     * @param index - cell index.
     * @param timeoutMs - per-cell wait budget.
     * @param includeImages - return image outputs as base64.
     * @param maxChars - per-output character cap.
     * @returns `{ index, status, executionCount, outputs, timedOut }`.
     */
    async function runCell(webview, index, timeoutMs, includeImages, maxChars) {
      const target = await guest(webview, { op: 'ensureCell', index })
      await selectCell(webview, target.prompt)
      const before = await guest(webview, { op: 'cellState', index })
      await nativeKey(webview, 'Enter', ['shift'])
      const waited = await guest(webview, { op: 'waitCell', index, beforePrompt: before.prompt, timeoutMs }, timeoutMs + 10_000)
      let read
      try {
        read = await guest(webview, { op: 'read', index, includeImages: includeImages === true, maxChars: maxChars ?? 20_000 }, READ_TIMEOUT_MS)
      } catch (error) {
        const cell = await guest(webview, { op: 'cellState', index }).catch(() => ({}))
        read = { cell: { index, executionCount: cell.executionCount ?? null, outputs: [] } }
      }
      return {
        index,
        status: waited.status === 'timeout' ? 'running' : waited.status === 'cancelled' ? 'cancelled' : 'done',
        timedOut: waited.status === 'timeout',
        executionCount: read.cell?.executionCount ?? null,
        outputs: read.cell?.outputs ?? [],
        ...(waited.kernel?.status === undefined ? {} : { kernel: waited.kernel.status }),
      }
    }

    /**
     * Refuse risky work while the kernel is busy.
     * @param webview - guest.
     * @param label - action being attempted.
     * @param targetIndex - cell the action targets.
     * @param forceIdle - require idle even for a plain source edit.
     * @returns the current info when the action may proceed.
     */
    async function guardKernelBusy(webview, label, targetIndex, forceIdle) {
      const state = await guest(webview, { op: 'info' }, 12_000)
      if (state.busy !== true) return state
      const running = Array.isArray(state.runningCells) ? state.runningCells : []
      if (label === 'edit' && forceIdle !== true && (targetIndex === undefined || !running.includes(targetIndex))) {
        return state
      }
      const runningText = running.length > 0 ? `cell(s) ${running.join(', ')}` : 'a cell'
      const target = running[0] ?? targetIndex
      throw new Error(`[kernel-busy] The kernel is ${state.kernel?.status ?? 'busy'} because ${runningText} is still running. Call jupyter action "wait"${target === undefined ? '' : ` with index ${target}`} until it reports idle, then retry; do not run, insert, delete or edit the running cell while it is busy.`)
    }

    /**
     * Refuse focus-stealing work while the user is typing in a cell.
     * @param webview - guest.
     */
    async function waitForQuiet(webview) {
      const deadline = Date.now() + 2_500
      while (Date.now() < deadline) {
        let state
        try {
          state = await guest(webview, { op: 'info' }, 12_000)
        } catch {
          return
        }
        const last = typeof state.lastActivityAt === 'number' ? state.lastActivityAt : 0
        if (last === 0 || Date.now() - last > 1000) return
        await sleep(250)
      }
    }

    /**
     * Execute one bridge command.
     * @param ctx - client plugin context.
     * @param command - command frame from the Host.
     * @param onTarget - receives the guest webview once the command resolves it.
     * @returns `{ ok, value?, error? }`; never throws.
     */
    async function executeCommand(ctx, command, onTarget) {
      try {
        const sessionId = typeof command.sessionId === 'string' ? command.sessionId : ''
        const action = command.action
        if (sessionId === '') throw new Error('the host did not name a calling session')

        if (action === 'status') {
          const tabs = browserTabs(ctx, sessionId).map((tab) => ({ ...tabFacts(sessionId, tab.tabId), kind: tab.kind }))
          let target
          try {
            target = resolveJupyterTab(ctx, sessionId, command.tabId)
          } catch (error) {
            return {
              ok: true,
              value: withViewNote(ctx, sessionId, {
                action: 'status',
                sessionId,
                attached: false,
                tabs,
                note: messageOf(error),
              }),
            }
          }
          const info = await guest(target.webview, { op: 'info' }, 10_000)
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action: 'status',
              sessionId,
              tabId: target.tabId,
              attached: info.notebook !== undefined,
              notebook: info.notebook,
              kernel: info.kernel,
              tabs,
              ...(info.isJupyterLab === true ? {} : { note: 'The chosen tab does not look like a JupyterLab page; open a JupyterLab notebook there.' }),
            }),
          }
        }

        if (action === 'open') {
          const before = new Set(browserTabs(ctx, sessionId).map((tab) => tab.tabId))
          try {
            ctx.sidebarRight.openTab('browser', { params: { url: command.url } })
          } catch (error) {
            throw new Error(`[open-failed] ${messageOf(error)} The sidebar browser may be disabled in this profile.`)
          }
          let created
          for (let attempt = 0; attempt < 40; attempt += 1) {
            created = browserTabs(ctx, sessionId).find((tab) => !before.has(tab.tabId))
            if (created !== undefined) break
            await sleep(50)
          }
          if (created === undefined) throw new Error('[open-failed] the sidebar opened no browser tab')
          let info
          for (let attempt = 0; attempt < 60; attempt += 1) {
            const webview = tryFindWebview(sessionId, created.tabId)
            if (webview !== undefined) {
              info = await guest(webview, { op: 'info' }, 15_000).catch(() => undefined)
              if (info !== undefined) break
            }
            await sleep(200)
          }
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action: 'open',
              sessionId,
              tabId: created.tabId,
              url: command.url,
              attached: info?.notebook !== undefined,
              ...(info?.notebook === undefined ? {} : { notebook: info.notebook, kernel: info.kernel }),
              message: info?.notebook === undefined
                ? `Opened ${command.url} in the sidebar browser; the notebook is still loading.`
                : `Opened ${command.url} in the sidebar browser.`,
            }),
          }
        }

        const target = resolveJupyterTab(ctx, sessionId, command.tabId)
        const webview = target.webview
        onTarget?.(webview)
        if (action !== 'diagnose') {
          try {
            await runInGuest(webview, function clearAgentCancel() { window.__jupyterAgentCancel = false }, null, 5_000)
          } catch {
            /* the flag is best effort */
          }
          const probe = await guest(webview, { op: 'info' }, 12_000)
          if (probe.isJupyterLab !== true) {
            throw new Error('[not-jupyter] The selected sidebar tab is not a JupyterLab page. Open the JupyterLab notebook in the sidebar browser first.')
          }
        }

        if (action === 'cells') {
          const value = await guest(webview, {
            op: 'cells',
            includeOutputs: command.includeOutputs === true,
            includeImages: command.includeImages === true,
            maxChars: command.maxChars ?? 4000,
          }, READ_TIMEOUT_MS)
          return { ok: true, value: withViewNote(ctx, sessionId, { action, sessionId, tabId: target.tabId, ...value }) }
        }

        if (action === 'read' || action === 'outputs') {
          const value = await guest(webview, {
            op: 'read',
            index: command.index,
            includeImages: command.includeImages === true,
            maxChars: command.maxChars ?? 20_000,
          }, READ_TIMEOUT_MS)
          return { ok: true, value: withViewNote(ctx, sessionId, { action, sessionId, tabId: target.tabId, ...value }) }
        }

        if (action === 'diagnose') {
          const value = await guest(webview, { op: 'diagnose' }, 10_000)
          return { ok: true, value: withViewNote(ctx, sessionId, { action, sessionId, tabId: target.tabId, diagnose: value }) }
        }

        if (action === 'edit') {
          await guardKernelBusy(webview, 'edit', command.index, command.run === true)
          await waitForQuiet(webview)
          const edited = await guest(webview, { op: 'edit', index: command.index, source: command.source }, READ_TIMEOUT_MS)
          const cell = await guest(webview, { op: 'read', index: command.index, includeImages: command.includeImages === true, maxChars: command.maxChars ?? 20_000 }, READ_TIMEOUT_MS)
          let outputs
          let runInfo
          if (command.run === true) {
            await ensureVisible(ctx, target.tabId, webview)
            runInfo = await runCell(webview, command.index, command.timeoutMs ?? 180_000, command.includeImages === true, command.maxChars)
            outputs = runInfo.outputs
          }
          let saved
          if (command.save === true) {
            await ensureVisible(ctx, target.tabId, webview)
            saved = await saveNotebook(webview)
          }
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              cell: cell.cell,
              applied: edited.applied === true,
              ...(runInfo === undefined ? {} : { results: [runInfo], outputs }),
              ...(saved === undefined ? {} : { saved: saved.saved, dirty: saved.dirty }),
              message: `Replaced the source of cell ${command.index}${command.run === true ? ' and ran it' : ''}.`,
            }),
          }
        }

        if (action === 'insert' || action === 'append') {
          await guardKernelBusy(webview, action, command.index, true)
          await waitForQuiet(webview)
          const info = await guest(webview, { op: 'info' }, 10_000)
          const count = info.notebook?.cellCount ?? 0
          if (count < 1) throw new Error('[empty-notebook] the notebook has no cell to anchor an insertion')
          const appendMode = action === 'append' || command.append === true
          const position = appendMode ? count : Math.max(0, Math.min(Number(command.index), count))
          const above = appendMode !== true && position === 0
          const anchor = appendMode ? Math.max(0, count - 1) : above ? 0 : Math.min(count - 1, position - 1)
          await ensureVisible(ctx, target.tabId, webview)
          const targetCell = await guest(webview, { op: 'ensureCell', index: anchor }, READ_TIMEOUT_MS)
          await selectCell(webview, targetCell.prompt)
          await nativeKey(webview, above ? 'a' : 'b', [], true)
          await sleep(200)
          const createdIndex = position
          const created = await guest(webview, { op: 'cellState', index: createdIndex }, 10_000)
          if (created.cellType === undefined) {
            // Older adapters omit cellType here; continue with the expected index.
          }
          const wantedType = command.cellType ?? 'code'
          if (wantedType !== 'code') {
            await guest(webview, { op: 'ensureCell', index: createdIndex }, 10_000)
            await nativeKey(webview, 'Escape')
            await nativeKey(webview, wantedType === 'markdown' ? 'm' : 'r', [], true)
            await sleep(120)
          }
          const source = typeof command.source === 'string' ? command.source : ''
          const edited = await guest(webview, { op: 'edit', index: createdIndex, source }, READ_TIMEOUT_MS)
          const cell = await guest(webview, { op: 'read', index: createdIndex, maxChars: command.maxChars ?? 20_000 }, READ_TIMEOUT_MS)
          let runInfo
          if (command.run === true) {
            runInfo = await runCell(webview, createdIndex, command.timeoutMs ?? 180_000, command.includeImages === true, command.maxChars)
          }
          let saved
          if (command.save === true) saved = await saveNotebook(webview)
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              cell: cell.cell,
              applied: edited.applied === true,
              ...(runInfo === undefined ? {} : { results: [runInfo], outputs: runInfo.outputs }),
              ...(saved === undefined ? {} : { saved: saved.saved, dirty: saved.dirty }),
              message: appendMode
                ? `Appended a ${wantedType} cell at the end (index ${createdIndex})${command.run === true ? ' and ran it' : ''}.`
                : `Inserted a ${wantedType} cell at index ${createdIndex}${command.run === true ? ' and ran it' : ''}.`,
            }),
          }
        }

        if (action === 'delete') {
          await guardKernelBusy(webview, 'delete', command.index, true)
          await waitForQuiet(webview)
          const indices = Array.isArray(command.indices) ? [...command.indices] : [command.index]
          const sorted = [...new Set(indices)].sort((left, right) => right - left)
          const infoBefore = await guest(webview, { op: 'info' }, 10_000)
          await ensureVisible(ctx, target.tabId, webview)
          for (const index of sorted) {
            const targetCell = await guest(webview, { op: 'ensureCell', index }, READ_TIMEOUT_MS)
            await selectCell(webview, targetCell.prompt)
            await nativeKey(webview, 'd', [], true)
            await sleep(160)
            await nativeKey(webview, 'd', [], true)
            await sleep(260)
          }
          const infoAfter = await guest(webview, { op: 'info' }, 10_000)
          const removed = Math.max(0, (infoBefore.notebook?.cellCount ?? 0) - (infoAfter.notebook?.cellCount ?? 0))
          let saved
          if (command.save === true) saved = await saveNotebook(webview)
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              cellCount: infoAfter.notebook?.cellCount,
              removed,
              deleted: sorted,
              ...(saved === undefined ? {} : { saved: saved.saved, dirty: saved.dirty }),
              message: `Deleted ${removed} cell(s); ${infoAfter.notebook?.cellCount ?? 'unknown'} remain.`,
            }),
          }
        }

        if (action === 'run') {
          await guardKernelBusy(webview, 'run', command.index, true)
          await waitForQuiet(webview)
          const info = await guest(webview, { op: 'info' }, 10_000)
          const count = info.notebook?.cellCount ?? 0
          let indices
          if (command.all === true) indices = Array.from({ length: count }, (_, index) => index)
          else if (Array.isArray(command.indices)) indices = command.indices
          else indices = [command.index]
          for (const index of indices) {
            if (index < 0 || index >= count) throw new Error(`[no-cell] cell ${index} is outside 0..${count - 1}`)
          }
          await ensureVisible(ctx, target.tabId, webview)
          const results = []
          const deadline = Date.now() + 260_000
          for (const index of indices) {
            const remaining = Math.min(command.timeoutMs ?? 180_000, Math.max(1000, deadline - Date.now()))
            if (Date.now() >= deadline) {
              results.push({ index, status: 'skipped', timedOut: false, outputs: [], reason: 'the run budget for this call was exhausted' })
              continue
            }
            const result = await runCell(webview, index, remaining, command.includeImages === true, command.maxChars)
            results.push(result)
            if (result.status === 'running' || result.timedOut === true) {
              for (const rest of indices.slice(indices.indexOf(index) + 1)) {
                results.push({ index: rest, status: 'skipped', timedOut: false, outputs: [], reason: 'the kernel is still busy with the previous cell' })
              }
              break
            }
          }
          let saved
          if (command.save === true) saved = await saveNotebook(webview)
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              notebook: info.notebook,
              results,
              ...(saved === undefined ? {} : { saved: saved.saved, dirty: saved.dirty }),
            }),
          }
        }

        if (action === 'wait') {
          const before = await guest(webview, { op: 'info' }, 12_000)
          const targetIndex = command.index !== undefined ? command.index : before.runningCells?.[0]
          const budget = command.timeoutMs ?? 120_000
          const value = await guest(webview, { op: 'waitIdle', timeoutMs: budget }, budget + 5000)
          let cell
          if (targetIndex !== undefined) {
            try {
              const read = await guest(webview, {
                op: 'read',
                index: targetIndex,
                includeImages: command.includeImages === true,
                maxChars: command.maxChars ?? 20_000,
              }, READ_TIMEOUT_MS)
              cell = read.cell
            } catch {
              cell = undefined
            }
          }
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              status: value.status,
              waitedMs: value.waitedMs,
              kernel: value.kernel,
              ...(Array.isArray(value.runningCells) ? { runningCells: value.runningCells } : {}),
              notebook: before.notebook,
              ...(cell === undefined ? {} : { cell }),
            }),
          }
        }

        if (action === 'kernel') {
          const commandName = command.command
          if (commandName === 'status') {
            const info = await guest(webview, { op: 'info' }, 10_000)
            return { ok: true, value: withViewNote(ctx, sessionId, { action, sessionId, tabId: target.tabId, kernel: info.kernel }) }
          }
          await waitForQuiet(webview)
          await ensureVisible(ctx, target.tabId, webview)
          const button = await guest(webview, { op: 'toolbarRect', command: commandName === 'restart' ? 'notebook:restart-kernel' : 'notebook:interrupt-kernel' }, 10_000)
          await nativeClick(webview, button)
          await sleep(400)
          if (commandName === 'restart') {
            const dialog = await guest(webview, { op: 'dialogs' }, 10_000).catch(() => ({ dialogs: 0, buttons: [] }))
            const chosen = dialog.buttons.find((entry) => /restart|重启|重新启动/i.test(entry.text)) ?? (dialog.buttons.length === 1 ? dialog.buttons[0] : undefined)
            if (chosen !== undefined) {
              await nativeClick(webview, chosen)
              await sleep(500)
            }
            const deadline = Date.now() + 25_000
            let last = {}
            while (Date.now() < deadline) {
              const info = await guest(webview, { op: 'info' }, 10_000)
              last = info.kernel ?? {}
              if (last.status === 'Idle') break
              await sleep(300)
            }
            return { ok: true, value: withViewNote(ctx, sessionId, { action, sessionId, tabId: target.tabId, kernel: last, message: `Kernel restart requested; status ${last.status ?? 'unknown'}.` }) }
          }
          const deadline = Date.now() + 8000
          let last = {}
          while (Date.now() < deadline) {
            const info = await guest(webview, { op: 'info' }, 10_000)
            last = info.kernel ?? {}
            if (last.status !== 'Busy') break
            await sleep(200)
          }
          return { ok: true, value: withViewNote(ctx, sessionId, { action, sessionId, tabId: target.tabId, kernel: last, message: `Interrupt requested; status ${last.status ?? 'unknown'}.` }) }
        }

        if (action === 'save') {
          await waitForQuiet(webview)
          await ensureVisible(ctx, target.tabId, webview)
          const saved = await saveNotebook(webview)
          const info = await guest(webview, { op: 'info' }, 10_000)
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              saved: saved.saved,
              dirty: saved.dirty,
              notebook: info.notebook,
              message: saved.saved ? 'Notebook saved.' : 'Save was requested, but the notebook still reports unsaved changes.',
            }),
          }
        }

        if (action === 'focus') {
          await waitForQuiet(webview)
          await ensureVisible(ctx, target.tabId, webview)
          const targetCell = await guest(webview, { op: 'ensureCell', index: command.index }, READ_TIMEOUT_MS)
          await selectCell(webview, targetCell.prompt)
          const cell = await guest(webview, { op: 'read', index: command.index }, 10_000)
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              cell: cell.cell,
              message: `Revealed cell ${command.index} in JupyterLab.`,
            }),
          }
        }

        return { ok: false, error: `unknown jupyter action "${String(action)}"` }
      } catch (error) {
        return { ok: false, error: messageOf(error) }
      }
    }

    // -----------------------------------------------------------------------
    // Panel UI
    // -----------------------------------------------------------------------

    /** Small Jupyter-inspired glyph used by the guide card. */
    function JupyterGlyph(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true, focusable: false },
        h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 4, fill: 'currentColor', opacity: 0.12 }),
        h('path', { d: 'M7.5 8.5l-2.2 2.2 2.2 2.2M16.5 8.5l2.2 2.2-2.2 2.2M14 7l-4 7', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('circle', { cx: 18.5, cy: 18.5, r: 3.2, fill: '#f37726' }),
      )
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, color: 'var(--dsw-alias-label-primary)', fontSize: '13px', lineHeight: '20px', background: 'var(--dsw-alias-bg-layer-1)' },
      head: { display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 12px', borderBottom: '0.5px solid var(--dsw-alias-border-l2)' },
      headTitle: { flex: '1 1 auto', fontWeight: 600, fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      dot: (ok) => ({ width: '8px', height: '8px', borderRadius: '50%', background: ok ? 'var(--dsw-alias-state-success-primary, #2f7d4f)' : 'var(--dsw-alias-label-tertiary)', flex: '0 0 auto' }),
      body: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '10px' },
      row: { display: 'flex', alignItems: 'baseline', gap: '8px' },
      label: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px', width: '52px', flex: '0 0 auto' },
      value: { color: 'var(--dsw-alias-label-primary)', fontSize: '12px', overflowWrap: 'anywhere' },
      muted: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', margin: 0 },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', margin: 0, overflowWrap: 'anywhere' },
      actions: { display: 'flex', flexWrap: 'wrap', gap: '6px' },
      button: { appearance: 'none', border: '0.5px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', borderRadius: '6px', padding: '4px 8px', fontSize: '12px', lineHeight: '18px', cursor: 'pointer' },
      buttonPrimary: { appearance: 'none', border: '0.5px solid transparent', background: 'var(--dsw-alias-state-business-primary, #1f6feb)', color: 'var(--dsw-alias-label-primary-foreground, #fff)', borderRadius: '6px', padding: '4px 8px', fontSize: '12px', lineHeight: '18px', cursor: 'pointer' },
      input: { flex: '1 1 160px', minWidth: 0, border: '0.5px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', borderRadius: '6px', padding: '5px 8px', fontSize: '12px', lineHeight: '18px' },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' },
      th: { textAlign: 'left', color: 'var(--dsw-alias-label-tertiary)', fontWeight: 500, padding: '4px 6px', borderBottom: '0.5px solid var(--dsw-alias-border-l2)', position: 'sticky', top: 0, background: 'var(--dsw-alias-bg-layer-1)', zIndex: 1 },
      td: { padding: '4px 6px', borderBottom: '0.5px solid var(--dsw-alias-border-l1)', verticalAlign: 'top' },
      trButton: { cursor: 'pointer' },
      mono: { fontFamily: 'var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)', fontSize: '11px', lineHeight: '16px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 },
      badge: { display: 'inline-block', borderRadius: '4px', padding: '0 5px', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-secondary)', fontSize: '11px', lineHeight: '16px' },
      footer: { padding: '8px 12px', borderTop: '0.5px solid var(--dsw-alias-border-l2)', display: 'flex', flexDirection: 'column', gap: '6px' },
    }

    /**
     * Build the JupyterLab Sidebar panel component bound to one client context.
     * @param ctx - client plugin context.
     * @returns a React component.
     */
    function makePanel(ctx) {
      return function JupyterPanel(props) {
        const t = props.t
        const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : (mountedSession(ctx) ?? '')
        const [phase, setPhase] = React.useState('idle')
        const [info, setInfo] = React.useState(undefined)
        const [cells, setCells] = React.useState([])
        const [error, setError] = React.useState('')
        const [url, setUrl] = React.useState('')
        const [message, setMessage] = React.useState('')
        const [tabId, setTabId] = React.useState('')
        const [visible, setVisible] = React.useState(true)
        const mountedRef = React.useRef(true)

        React.useEffect(() => () => { mountedRef.current = false }, [])

        /** Find the current JupyterLab tab or undefined. */
        const findTarget = React.useCallback(() => {
          if (sessionId === '') return undefined
          try {
            return resolveJupyterTab(ctx, sessionId, '')
          } catch {
            return undefined
          }
        }, [sessionId])

        /** Read notebook identity and kernel state without scrolling the page. */
        const refreshInfo = React.useCallback(async () => {
          if (sessionId === '') {
            setPhase('no-session')
            return
          }
          try {
            const target = findTarget()
            if (target === undefined) {
              setPhase('no-page')
              setInfo(undefined)
              setTabId('')
              return
            }
            const value = await guest(target.webview, { op: 'info' }, 12_000)
            if (!mountedRef.current) return
            setTabId(target.tabId)
            setInfo(value)
            setError('')
            setPhase(value.notebook === undefined ? (value.isJupyterLab === true ? 'no-notebook' : 'no-page') : 'ready')
          } catch (failure) {
            if (!mountedRef.current) return
            setError(messageOf(failure))
            setPhase('error')
          }
        }, [sessionId, findTarget])

        /** Read every cell; this briefly scrolls the notebook and restores it. */
        const refreshCells = React.useCallback(async () => {
          const target = findTarget()
          if (target === undefined) {
            setPhase('no-page')
            return
          }
          setPhase('loading')
          try {
            const value = await guest(target.webview, { op: 'cells', includeOutputs: false, maxChars: 600 }, 60_000)
            if (!mountedRef.current) return
            setCells(Array.isArray(value.cells) ? value.cells : [])
            setInfo(value)
            setTabId(target.tabId)
            setError('')
            setPhase(value.notebook === undefined ? (value.isJupyterLab === true ? 'no-notebook' : 'no-page') : 'ready')
          } catch (failure) {
            if (!mountedRef.current) return
            setError(messageOf(failure))
            setPhase('error')
          }
        }, [findTarget])

        React.useEffect(() => {
          void refreshInfo()
          const timer = setInterval(() => {
            if (!visible) return
            void refreshInfo()
          }, 5000)
          return () => clearInterval(timer)
        }, [refreshInfo, visible])

        /** Reveal the JupyterLab tab and select one cell. */
        const revealCell = React.useCallback(async (index) => {
          const target = findTarget()
          if (target === undefined) return
          try {
            await ensureVisible(ctx, target.tabId, target.webview)
            const cell = await guest(target.webview, { op: 'ensureCell', index }, 20_000)
            await selectCell(target.webview, cell.prompt)
            setMessage(`Cell ${index} selected in JupyterLab.`)
          } catch (failure) {
            setError(messageOf(failure))
          }
        }, [findTarget])

        /** Focus the JupyterLab tab without selecting a cell. */
        const revealPage = React.useCallback(() => {
          const target = findTarget()
          if (target === undefined) {
            setError(t('panel.noPage'))
            return
          }
          try {
            if (ctx.sidebarRight?.isExpanded?.() === false) ctx.sidebarRight.toggleExpanded()
            ctx.sidebarRight?.focus?.(target.tabId)
            setMessage('')
          } catch (failure) {
            setError(messageOf(failure))
          }
        }, [findTarget, t])

        /** Save the live notebook. */
        const saveNotebookNow = React.useCallback(async () => {
          const target = findTarget()
          if (target === undefined) return
          try {
            await ensureVisible(ctx, target.tabId, target.webview)
            const saved = await saveNotebook(target.webview)
            setMessage(saved.saved ? t('panel.saved') : (saved.dirty ? t('panel.dirty') : t('panel.clean')))
            await refreshInfo()
          } catch (failure) {
            setError(messageOf(failure))
          }
        }, [findTarget, refreshInfo, t])

        /** Open a pasted JupyterLab address in the sidebar browser. */
        const openPage = React.useCallback(() => {
          const address = url.trim()
          if (address === '') return
          try {
            const parsed = new URL(address)
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('HTTP(S) only')
            const before = new Set(browserTabs(ctx, sessionId).map((tab) => tab.tabId))
            ctx.sidebarRight.openTab('browser', { params: { url: parsed.toString() } })
            const timer = setInterval(() => {
              const created = browserTabs(ctx, sessionId).find((tab) => !before.has(tab.tabId))
              if (created !== undefined) {
                clearInterval(timer)
                setMessage(`Opened ${parsed.toString()}`)
                setTimeout(() => { void refreshInfo() }, 1200)
              }
            }, 300)
            setTimeout(() => clearInterval(timer), 8000)
          } catch (failure) {
            setError(messageOf(failure))
          }
        }, [url, sessionId, refreshInfo])

        const notebook = info?.notebook
        const kernel = info?.kernel
        const kernelLabel = kernel?.status === undefined
          ? t('panel.unknown')
          : kernel.status === 'Idle' ? t('panel.idle') : kernel.status === 'Busy' ? t('panel.busy') : kernel.status
        const dotOk = phase === 'ready' && kernel?.status !== 'Dead'

        const cellRows = cells.map((cell) => h('tr', {
          key: String(cell.index),
          style: styles.trButton,
          onClick: () => { void revealCell(cell.index) },
          title: cell.source ?? '',
        },
        h('td', { style: { ...styles.td, width: '26px', color: 'var(--dsw-alias-label-tertiary)' } }, String(cell.index)),
        h('td', { style: { ...styles.td, width: '44px' } }, h('span', { style: styles.badge }, cell.cellType ?? '?')),
        h('td', { style: { ...styles.td, width: '34px', color: 'var(--dsw-alias-label-tertiary)' } }, cell.executionCount === null || cell.executionCount === undefined ? '' : `[${cell.executionCount}]`),
        h('td', { style: styles.td },
          h('div', { style: { ...styles.mono, maxHeight: '64px', overflow: 'hidden' } }, (cell.source ?? '').split('\n').slice(0, 3).join('\n') || '(empty)'),
          typeof cell.outputPreview === 'string' && cell.outputPreview !== ''
            ? h('div', { style: { ...styles.muted, marginTop: '2px', opacity: 0.8 } }, `↳ ${cell.outputPreview.slice(0, 80)}`)
            : null,
        )))

        let body
        if (phase === 'no-session') {
          body = h('p', { style: styles.muted }, t('panel.noPage'))
        } else if (phase === 'no-page') {
          body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('p', { style: styles.muted }, t('panel.noPage')),
            h('p', { style: styles.muted }, t('panel.openHint')),
            h('div', { style: styles.actions },
              h('input', {
                style: styles.input,
                value: url,
                placeholder: t('panel.urlPlaceholder'),
                spellCheck: false,
                onChange: (event) => setUrl(event.target.value),
                onKeyDown: (event) => { if (event.key === 'Enter') openPage() },
              }),
              h('button', { type: 'button', style: styles.buttonPrimary, onClick: openPage }, t('panel.open')),
            ),
          )
        } else if (phase === 'loading') {
          body = h('p', { style: styles.muted }, t('panel.loading'))
        } else if (phase === 'no-notebook') {
          body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('p', { style: styles.muted }, t('panel.noNotebook')),
            h('div', { style: styles.actions },
              h('button', { type: 'button', style: styles.buttonPrimary, onClick: revealPage }, t('panel.reveal')),
            ),
          )
        } else if (phase === 'error') {
          body = h('p', { style: styles.error }, `${t('panel.error')} ${error}`)
        } else {
          body = h(React.Fragment, null,
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              h('div', { style: styles.row },
                h('span', { style: styles.label }, t('panel.notebook')),
                h('span', { style: styles.value }, notebook?.name ?? t('panel.unknown')),
              ),
              notebook?.path ? h('div', { style: styles.row }, h('span', { style: styles.label }), h('span', { style: { ...styles.value, color: 'var(--dsw-alias-label-tertiary)' } }, notebook.path)) : null,
              h('div', { style: styles.row },
                h('span', { style: styles.label }, t('panel.kernel')),
                h('span', { style: styles.value }, `${kernel?.name ?? t('panel.noKernel')} · ${kernelLabel}`),
              ),
              h('div', { style: styles.row },
                h('span', { style: styles.label }, t('panel.cells')),
                h('span', { style: styles.value }, `${notebook?.cellCount ?? cells.length}${notebook?.dirty === true ? ` · ${t('panel.dirty')}` : ''}`),
              ),
            ),
            h('div', { style: styles.actions },
              h('button', { type: 'button', style: styles.buttonPrimary, onClick: () => { void refreshCells() } }, t('panel.refresh')),
              h('button', { type: 'button', style: styles.button, onClick: revealPage }, t('panel.reveal')),
              h('button', { type: 'button', style: styles.button, onClick: () => { void saveNotebookNow() } }, t('panel.save')),
            ),
            cells.length === 0
              ? h('p', { style: styles.muted }, t('panel.refreshHint'))
              : h('table', { style: styles.table },
                  h('thead', null, h('tr', null,
                    h('th', { style: { ...styles.th, width: '26px' } }, t('panel.cellIndex')),
                    h('th', { style: { ...styles.th, width: '44px' } }, t('panel.cellType')),
                    h('th', { style: { ...styles.th, width: '34px' } }, ''),
                    h('th', { style: styles.th }, t('panel.cellSource')),
                  )),
                  h('tbody', null, cellRows),
                ),
            cells.length > 0 ? h('p', { style: styles.muted }, t('panel.clickToReveal')) : null,
          )
        }

        return h('div', { style: styles.root },
          h('div', { style: styles.head },
            h('span', { style: styles.dot(dotOk) }),
            h('span', { style: styles.headTitle }, notebook?.name ? `${t('panel.title')} · ${notebook.name}` : t('panel.title')),
            message !== '' ? h('span', { style: { ...styles.muted, fontSize: '11px' }, title: message }, '✓') : null,
          ),
          h('div', { style: styles.body }, body),
          h('div', { style: styles.footer },
            h('span', { style: styles.muted },
              phase === 'ready' ? t('panel.attached') : t('panel.detached'),
              tabId !== '' ? ` · ${tabId}` : '',
            ),
            error !== '' && phase !== 'error' ? h('span', { style: styles.error }, error) : null,
          ),
        )
      }
    }

    // -----------------------------------------------------------------------
    // Bridge loop
    // -----------------------------------------------------------------------

    /**
     * Start the long-poll bridge.
     * @param ctx - client plugin context.
     * @returns a disposer stopping the loop.
     */
    function startBridge(ctx) {
      const controller = new AbortController()
      const clientId = newClientId()
      let stopped = false
      let current = null
      let currentCommand = null
      let activeWebview = null
      const queue = []

      /**
       * Fetch with a local deadline so one hung request cannot stall the loop.
       * @param url - request URL.
       * @param init - fetch options.
       * @param ms - deadline in milliseconds.
       * @returns the response.
       */
      const fetchWithTimeout = async (url, init, ms) => {
        const local = new AbortController()
        const timer = setTimeout(() => local.abort(), ms)
        const signal = typeof AbortSignal.any === 'function'
          ? AbortSignal.any([controller.signal, local.signal])
          : local.signal
        try {
          return await fetch(url, { ...init, signal })
        } finally {
          clearTimeout(timer)
        }
      }

      const report = (payload) => {
        if (stopped) return
        fetchWithTimeout(hostUrl(`${PLUGIN_ROOT}/report`), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientId, ...payload }),
        }, 10_000).catch(() => {})
      }

      const sendResult = async (id, result) => {
        const body = JSON.stringify({
          id,
          ok: result !== null && typeof result === 'object' && result.ok === true,
          ...(result !== null && typeof result === 'object' && result.value !== undefined ? { value: result.value } : {}),
          ...(result !== null && typeof result === 'object' && typeof result.error === 'string' ? { error: result.error } : {}),
        })
        for (let attempt = 0; attempt < 4; attempt += 1) {
          try {
            const response = await fetchWithTimeout(hostUrl(`${PLUGIN_ROOT}/result`), {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body,
            }, 15_000)
            if (response.ok) return
          } catch {
            /* retry */
          }
          if (attempt < 3) await sleep(250 * (attempt + 1))
        }
      }

      /**
       * Ask the guest to stop the long loop it is currently running.
       */
      const cancelActive = async () => {
        const webview = activeWebview
        if (webview === null) return
        try {
          await runInGuest(webview, function cancelAgentCommand() {
            window.__jupyterAgentCancel = true
          }, null, 5_000)
        } catch {
          /* best effort */
        }
      }

      const drain = () => {
        if (stopped || current !== null) return
        const next = queue.shift()
        if (next !== undefined) runCommand(next)
      }

      /**
       * Run one command in the background so polling never stops.
       * @param command - command frame.
       */
      const runCommand = (command) => {
        currentCommand = command
        const task = (async () => {
          let result
          try {
            result = await withTimeout(
              executeCommand(ctx, command, (webview) => { activeWebview = webview }),
              330_000,
              'The bridge command',
            )
          } catch (error) {
            await cancelActive()
            result = { ok: false, error: messageOf(error) }
          }
          await sendResult(command.id, result)
        })().finally(() => {
          current = null
          currentCommand = null
          activeWebview = null
          drain()
        })
        current = task
      }

      const pollOnce = async () => {
        const mounted = mountedSession(ctx)
        const query = `?clientId=${encodeURIComponent(clientId)}&session=${encodeURIComponent(mounted ?? '')}`
        const response = await fetchWithTimeout(hostUrl(`${PLUGIN_ROOT}/poll`) + query, {}, 35_000)
        if (!response.ok) throw new Error(`bridge poll failed with HTTP ${response.status}`)
        const payload = await response.json()
        const cancelIds = Array.isArray(payload?.cancel) ? payload.cancel : []
        const cancelSet = new Set(cancelIds)
        for (const id of cancelIds) {
          if (currentCommand !== null && currentCommand.id === id) await cancelActive()
          const index = queue.findIndex((entry) => entry.id === id)
          if (index !== -1) queue.splice(index, 1)
        }
        const commands = Array.isArray(payload?.commands) ? payload.commands : []
        for (const command of commands) {
          if (stopped) return
          if (command === null || typeof command !== 'object' || typeof command.id !== 'string') continue
          if (cancelSet.has(command.id)) continue
          if (command.action === 'status') {
            void executeCommand(ctx, command)
              .then((result) => sendResult(command.id, result))
              .catch((error) => sendResult(command.id, { ok: false, error: messageOf(error) }))
            continue
          }
          if (current === null) runCommand(command)
          else queue.push(command)
        }
      }

      const loop = async () => {
        let failures = 0
        while (!stopped) {
          try {
            await pollOnce()
            failures = 0
          } catch (error) {
            if (stopped) return
            failures += 1
            if (failures === 1) report({ status: 'poll-failed', error: messageOf(error) })
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * failures))
              controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
            })
          }
        }
      }

      report({
        status: 'started',
        mounted: mountedSession(ctx) ?? '',
        carrier: typeof globalThis.dshDesktop !== 'undefined' ? 'electron-webview' : 'web',
        href: typeof location === 'undefined' ? '' : location.href,
      })
      loop().catch((error) => {
        if (!stopped) report({ status: 'loop-failed', error: messageOf(error) })
      })

      return () => {
        stopped = true
        controller.abort()
      }
    }

    return {
      inject: ['sidebarRight', 'sidebarRightTabs', 'slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { en: flatLocale(EN), zh: flatLocale(ZH) }), 'jupyter-lab-agent: locale')
        ctx.effect(() => startBridge(ctx), 'jupyter-lab-agent: bridge')
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: PANEL_ID,
          kind: PANEL_KIND,
          title: () => t('tab.title'),
          guide: [{
            id: 'open',
            order: 45,
            title: () => t('guide.title'),
            description: () => t('guide.description'),
            icon: JupyterGlyph,
          }],
        }), 'jupyter-lab-agent: panel type')
        const Panel = makePanel(ctx)
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: PANEL_ID,
          locale: NS,
        }, Panel)), 'jupyter-lab-agent: panel body')
      },
    }
  },
})