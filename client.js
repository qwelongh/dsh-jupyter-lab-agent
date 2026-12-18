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
    /** Pause between UI steps so the notebook finishes rendering. */
    const SETTLE_MS = 1000
    const OFFSCREEN_NOTE = 'The calling conversation is not the one on screen; the command ran on its hidden sidebar tab and is not visible right now.'
    /** Recent mutating operations in this page, for `diagnose`. */
    const operationJournal = []
    let operationSequence = 0

    /**
     * Append one operation record to the in-memory journal.
     * @param entry - operation facts.
     */
    function recordOperation(entry) {
      operationSequence += 1
      operationJournal.push({ operationId: `op-${operationSequence}`, at: Date.now(), ...entry })
      if (operationJournal.length > 50) operationJournal.shift()
    }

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
        if (!printable && keyCode === 'Enter') webview.sendInputEvent({ type: 'char', keyCode: '\r' })
        webview.sendInputEvent({ type: 'keyUp', keyCode, ...(modifiers.length > 0 ? { modifiers } : {}) })
      } catch (error) {
        throw new Error(`[native-input-failed] ${messageOf(error)}`)
      } finally {
        await markAgentInput(webview, false)
      }
      await sleep(NATIVE_SETTLE_MS)
    }

    /**
     * Click one notebook toolbar button (insert/cut/save/interrupt/restart).
     * A toolbar click acts on the active cell and does not depend on the
     * keyboard shortcut's command-mode handling.
     * @param webview - guest.
     * @param command - JupyterLab command id, e.g. `notebook:cut-cell`.
     */
    async function clickToolbarCommand(webview, command) {
      const button = await guest(webview, { op: 'toolbarRect', command }, 10_000)
      await nativeClick(webview, button)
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

    /**
     * Select one cell and verify the notebook really made it active.
     *
     * A click can miss while the windowed list re-renders; acting on the
     * previous active cell (running, cutting or inserting below it) is worse
     * than reporting the selection failure, so verify both the active index
     * and command mode before returning.
     * @param webview - guest.
     * @param index - cell index to select.
     * @returns the verified cell target and info.
     */
    async function selectCellAt(webview, index) {
      let lastState
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const target = await guest(webview, { op: 'ensureCell', index, acceptVisible: true }, READ_TIMEOUT_MS)
        await selectCell(webview, target.prompt)
        await sleep(150)
        const state = await guest(webview, { op: 'info' }, 10_000)
        if (state.activeCellIndex === index && state.mode === 'Command') return { target, state }
        lastState = state
      }
      throw new Error(`[select-failed] could not make cell ${index} the active cell (active cell ${lastState?.activeCellIndex ?? 'unknown'}, mode ${lastState?.mode ?? 'unknown'}). A click on the cell prompt did not take effect; retry after the notebook finishes rendering.`)
    }

    /**
     * Give the notebook panel keyboard focus, so a shortcut reaches it.
     *
     * A re-rendered notebook can leave focus on the dock tab strip or another
     * panel while the page still looks right; the shortcut then does nothing.
     * Clicking the panel's blank area focuses the notebook without changing the
     * selected cell.
     * @param webview - guest.
     * @returns true when the notebook reports it owns the focus afterwards.
     */
    async function focusNotebookPanel(webview) {
      try {
        const info = await guest(webview, { op: 'info' }, 10_000)
        if (info.panelFocused === true) return true
        const point = await guest(webview, { op: 'panelFocusPoint' }, 10_000)
        if (point !== null && point !== undefined) {
          await nativeClick(webview, point)
          await sleep(80)
        }
        const after = await guest(webview, { op: 'info' }, 10_000)
        return after.panelFocused === true
      } catch {
        return false
      }
    }

    /**
     * Select a notebook cell and leave it in command mode for `i,i`.
     * @param webview - guest.
     * @returns true when the notebook is in command mode afterwards.
     */
    async function focusNotebookCommand(webview) {
      try {
        const info = await guest(webview, { op: 'info' }, 10_000)
        const index = info.activeCellIndex ?? 0
        await selectCellAt(webview, index)
        return true
      } catch {
        return false
      }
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
        // JupyterLab can keep a detached copy of the previous notebook view in
        // the DOM while it re-renders. A zero-size or disconnected copy must
        // never win just because it still contains an active-cell marker.
        const attached = panels.filter((entry) => entry.isConnected === true)
        const shown = attached.filter((entry) => visible(entry))
        const focused = shown.find((entry) => doc.activeElement !== null && entry.contains(doc.activeElement))
        const withActiveCell = shown.find((entry) => entry.querySelector('.jp-Cell.jp-mod-active') !== null)
        return focused ?? withActiveCell ?? shown[0] ?? attached[0] ?? null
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
      /**
       * Cells of the active notebook, one per windowed index.
       *
       * A notebook that was re-rendered (tab move, view change, data change)
       * can leave a detached older panel in the DOM with its own `.jp-Cell`
       * nodes; reading every match would mix two documents. A cell is kept only
       * while it is attached to the document and owned by the active panel, and
       * the first attached node for an index wins, so an index maps to exactly
       * one row.
       * @returns attached cell elements.
       */
      function uniqueCells() {
        const owner = panel()
        const byIndex = new Map()
        for (const cell of cellEls()) {
          if (cell.isConnected !== true) continue
          const host = cell.closest('.jp-NotebookPanel')
          if (owner !== null && host !== null && host !== owner) continue
          const index = Number(cell.getAttribute('data-windowed-list-index'))
          if (!Number.isFinite(index) || byIndex.has(index)) continue
          byIndex.set(index, cell)
        }
        return [...byIndex.values()]
      }
      function cellByIndex(index) {
        return uniqueCells().find((entry) => Number(entry.getAttribute('data-windowed-list-index')) === index) ?? null
      }
      /**
       * Print a short content fingerprint of one cell, which tells a stale row
       * apart from the row the model asked about.
       * @param cell - live cell element.
       * @returns type, length, hash and a snippet.
       */
      function cellFingerprint(cell) {
        const text = (sourceOf(cell) ?? '').replace(/\s+/g, ' ').trim()
        let hash = 0
        for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) | 0
        return `${cellTypeOf(cell)}:${text.length}:${(hash >>> 0).toString(36)}:${text.slice(0, 40)}`
      }
      /**
       * Ask the windowed list to scroll to a row and render it.
       *
       * A large notebook renders only the rows inside the list's range; this
       * moves the scroll position by an estimated fraction and lets the list
       * render the target range.
       * @param index - the windowed row.
       * @returns true when the row is rendered afterwards.
       */
      async function scrollToRow(index) {
        const outer = outerEl()
        if (outer === null) return cellByIndex(index) !== null
        const count = (() => {
          // A windowed list reports its full row count only through its own
          // scroll range; estimate rows from the height of one rendered cell.
          const rendered = uniqueCells()
          let rows = rendered.length
          const first = rendered.find((cell) => visible(cell))
          if (first !== undefined && first !== null) {
            const cellHeight = first.getBoundingClientRect().height
            if (cellHeight > 8) rows = Math.max(rows, Math.round(outer.scrollHeight / cellHeight))
          }
          return Math.max(rows, index + 1)
        })()
        for (let round = 0; round < 3; round += 1) {
          outer.scrollTop = count > 1
            ? Math.round((outer.scrollHeight - outer.clientHeight) * Math.min(1, Math.max(0, index / (count - 1))))
            : outer.scrollHeight
          await sleep(200)
          if (cellByIndex(index) !== null) return true
          const reached = outer.scrollTop >= outer.scrollHeight - outer.clientHeight - 2
          if (reached) {
            // The list stops short of the last row because its height is
            // estimated from the rendered cells; nudge it past the end.
            outer.scrollTop = outer.scrollHeight
            await sleep(200)
            if (cellByIndex(index) !== null) return true
            break
          }
        }
        return cellByIndex(index) !== null
      }
      /**
       * Wait until a newly created cell is rendered at an index.
       *
       * A windowed notebook renders an added cell only when its range reaches
       * it, so a fixed sleep is not enough; scroll toward it and accept the
       * index only once a cell whose own index matches renders.
       * @param index - expected windowed index of the new cell.
       * @param timeoutMs - how long to keep trying.
       * @returns the rendered cell, or null when it never appeared.
       */
      async function waitForIndex(index, timeoutMs) {
        const outer = outerEl()
        if (outer === null) return cellByIndex(index)
        const saved = outer.scrollTop
        const limit = typeof timeoutMs === 'number' ? timeoutMs : 6000
        const deadline = Date.now() + limit
        const found = () => cellByIndex(index)
        try {
          let cell = found()
          if (cell !== null) return cell
          // Jump to the end first: an appended cell lives at the bottom and the
          // list renders the range around the viewport. Then scan from the top
          // downward for a cell inserted in the middle.
          const maxScroll = Math.max(0, outer.scrollHeight - outer.clientHeight)
          outer.scrollTop = maxScroll
          await sleep(140)
          cell = found()
          if (cell !== null) return cell
          outer.scrollTop = 0
          await sleep(140)
          cell = found()
          if (cell !== null) return cell
          const step = Math.max(200, Math.round(outer.clientHeight * 0.7))
          let guard = 0
          while (Date.now() < deadline && guard < 400) {
            if (cancelled()) break
            const before = outer.scrollTop
            outer.scrollTop = Math.min(maxScroll, outer.scrollTop + step)
            await sleep(110)
            cell = found()
            if (cell !== null) return cell
            if (outer.scrollTop === before) break
            guard += 1
          }
          // The windowed list may not include every row in its scroll range;
          // fractional scrolling can still bring the target into view.
          if (Date.now() < deadline) await scrollToRow(index)
          cell = found()
          return cell
        } finally {
          // Keep the target visible. Restoring the old scroll position can
          // immediately unmount the row that the caller is about to edit.
          if (cellByIndex(index) === null) {
            outer.scrollTop = saved
            await sleep(40)
          }
        }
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
        // A rendered HTML table contains its stylesheet as text. Prefer the
        // plain-text representation, then the rendered table's visible text.
        const raw = mime === 'text/html'
          ? (last.innerText ?? last.querySelector('table')?.innerText ?? stripTags(last.innerHTML ?? ''))
          : (last.textContent ?? '')
        if (/stderr|error/i.test(mime)) {
          const lines = raw.split('\n').map((line) => line.trim()).filter((line) => line !== '')
          return (lines[lines.length - 1] ?? raw).slice(0, 160)
        }
        return raw.replace(/\s+/g, ' ').trim().slice(0, 120)
      }
      function outerEl() {
        const nb = notebook()
        if (nb === null) return q('.jp-WindowedPanel-outer')
        const candidates = [
          nb,
          ...qa('.jp-WindowedPanel-outer, .jp-Notebook-scrollContainer, [class*="WindowedPanel"], [class*="scroll"]', nb),
        ]
        const scrolling = candidates.find((el) => {
          try {
            const style = getComputedStyle(el)
            return el.scrollHeight > el.clientHeight + 8 && /(auto|scroll|overlay)/.test(style.overflowY)
          } catch {
            return false
          }
        })
        return scrolling ?? nb.querySelector('.jp-WindowedPanel-outer') ?? nb
      }
      /**
       * Describe the notebook's scroll container and rendered cell range.
       * @returns diagnostic facts for `diagnose`.
       */
      function scrollInfo() {
        const nb = notebook()
        const outer = outerEl()
        const describe = (el) => {
          if (el === null || el === undefined) return null
          const style = getComputedStyle(el)
          return {
            tag: el.tagName,
            className: typeof el.className === 'string' ? el.className : '',
            clientHeight: el.clientHeight,
            scrollHeight: el.scrollHeight,
            scrollTop: Math.round(el.scrollTop),
            overflowY: style.overflowY,
          }
        }
        const indices = uniqueCells().map((el) => Number(el.getAttribute('data-windowed-list-index'))).filter((value) => Number.isFinite(value))
        return {
          notebook: describe(nb),
          outer: describe(outer),
          outerIsNotebook: outer === nb,
          renderedCount: indices.length,
          minRenderedIndex: indices.length === 0 ? null : Math.min(...indices),
          maxRenderedIndex: indices.length === 0 ? null : Math.max(...indices),
          sampleCellAttributes: uniqueCells().slice(0, 2).map((el) => ({
            index: el.getAttribute('data-windowed-list-index'),
            attributes: [...el.attributes].map((attr) => `${attr.name}=${attr.value}`),
          })),
          markdownNodes: qa('.jp-MarkdownCell', nb).map((el) => ({
            index: el.getAttribute('data-windowed-list-index'),
            className: typeof el.className === 'string' ? el.className : '',
          })),
          notebookCellNodes: qa('.jp-Notebook-cell', nb).map((el) => ({
            index: el.getAttribute('data-windowed-list-index'),
            className: typeof el.className === 'string' ? el.className : '',
          })),
          panels: qa('.jp-NotebookPanel').map((el) => ({ connected: el.isConnected === true, visible: visible(el), className: typeof el.className === 'string' ? el.className : '' })),
        }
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
        const normalized = rawSource.replace(/\s+/g, ' ').trim()
        let hash = 0
        for (let i = 0; i < normalized.length; i += 1) hash = (hash * 31 + normalized.charCodeAt(i)) | 0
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
          fingerprint: `${cell?.cell_type ?? 'code'}:${normalized.length}:${(hash >>> 0).toString(36)}:${normalized.slice(0, 40)}`,
          source: truncateOutput(rawSource, maxChars, false),
          outputPreview: includeOutputs === true ? savedPreview(outputs) : savedPreviewOfCell(cell),
          ...(includeOutputs === true ? { outputs } : {}),
          saved: true,
        }
      }
      async function ensureCell(index, restore, acceptVisible) {
        let cell = cellByIndex(index)
        if (cell && visible(cell) && ((cell.contentEditable === 'true') || acceptVisible === true)) {
          cell.scrollIntoView({ block: 'center' })
          await sleep(250)
          return cellByIndex(index)
        }
        const outer = outerEl()
        if (!outer) return null
        const saved = outer.scrollTop
        const deadline = Date.now() + 12_000
        outer.scrollTop = 0
        await sleep(180)
        let guard = 0
        while (guard < 400 && Date.now() < deadline) {
          if (cancelled()) {
            outer.scrollTop = saved
            await sleep(30)
            return null
          }
          cell = cellByIndex(index)
          if (cell && visible(cell)) {
            cell.scrollIntoView({ block: 'center' })
            await sleep(250)
            cell = cellByIndex(index)
            if (restore === true) {
              outer.scrollTop = saved
              await sleep(50)
            }
            return cellByIndex(index) ?? cell
          }
          const before = outer.scrollTop
          outer.scrollTop = Math.min(outer.scrollHeight, outer.scrollTop + Math.max(240, outer.clientHeight * 0.72))
          await sleep(160)
          if (outer.scrollTop === before) {
            // Past the estimated end the list has not grown enough to include
            // the row; the fractional scroll may still bring it into view.
            if (await scrollToRow(index)) {
              cell = cellByIndex(index)
              if (cell !== null) {
                if (restore === true) {
                  outer.scrollTop = saved
                  await sleep(50)
                }
                return cell
              }
            }
            break
          }
          guard += 1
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
          fingerprint: cellFingerprint(el),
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
          for (const el of uniqueCells()) {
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
            // The DOM does not expose the document's total cell count. Use the
            // saved file only as a bound for the live scan; if it is unavailable,
            // make one bounded attempt past the last rendered row.
            const seen = [...byIndex.keys()]
            const highest = seen.length === 0 ? -1 : Math.max(...seen)
            const savedForCount = await savedNotebook()
            const total = savedForCount.ok ? savedForCount.content.cells.length : highest + 2
            for (let target = highest + 1; target < total && Date.now() < deadline; target += 1) {
              const reached = await waitForIndex(target, Math.min(2500, Math.max(200, deadline - Date.now())))
              if (reached === null) break
              collect()
            }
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
        const runningCells = uniqueCells()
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
        const cells = uniqueCells()
        const indices = cells.map((el) => Number(el.getAttribute('data-windowed-list-index'))).filter((value) => Number.isFinite(value))
        const maxIndex = indices.length === 0 ? -1 : Math.max(...indices)
        // JupyterLab's windowed list can leave a gap while it re-renders. The
        // highest row index plus one is the document length; the number of DOM
        // nodes currently mounted is only the rendered slice.
        const cellCount = maxIndex + 1
        const state = busyState()
        const activity = activityState()
        const active = document.activeElement
        const activeEditable = active !== null && typeof active.closest === 'function' && active.closest('.cm-content') !== null
        // A hidden stale notebook panel can keep its own active-cell marker;
        // only the active panel's cells describe what the user sees.
        const activeCell = nb === null ? null : nb.querySelector('.jp-Cell.jp-mod-active')
        const activeCellIndex = activeCell === null ? undefined : Number(activeCell.getAttribute('data-windowed-list-index'))
        const selectedCellIndices = (nb === null ? [] : qa('.jp-Cell.jp-mod-selected', nb))
          .map((el) => Number(el.getAttribute('data-windowed-list-index')))
          .filter((value) => Number.isFinite(value))
        const lastCellIndex = maxIndex >= 0 ? maxIndex : undefined
        const panels = qa('.jp-NotebookPanel')
        const panelFocused = active !== null && active !== undefined && nb !== null && nb.contains(active)
        return {
          isJupyterLab: q('#jp-main-dock-panel') !== null || q('.jp-NotebookPanel') !== null,
          url: location.href,
          title: document.title,
          busy: state.busy,
          runningCells: state.runningCells,
          activeEditable,
          panelFocused,
          activeCellIndex,
          lastActivityAt: activity.at,
          mode: mode(),
          panelCount: panels.length,
          attachedPanelCount: panels.filter((entry) => entry.isConnected === true).length,
          notebook:
            nb === null
            ? undefined
            : {
                name: tab.label,
                path: tab.path,
                dirty: tab.dirty,
                cellCount,
                renderedCellCount: cells.length,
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
      /**
       * Block until the notebook's kernel is idle.
       * @param budget - how long to wait, in milliseconds.
       * @returns idle state, or timeout.
       */
      async function waitUntilIdle(budget) {
        const started = Date.now()
        const limit = typeof budget === 'number' ? budget : 120_000
        while (Date.now() - started < limit) {
          if (cancelled()) {
            return { status: 'cancelled', kernel: busyState().kernel, waitedMs: Date.now() - started }
          }
          const state = busyState()
          if (!state.busy) {
            await sleep(250)
            const again = busyState()
            if (!again.busy) {
              return { status: 'idle', kernel: again.kernel, waitedMs: Date.now() - started }
            }
          }
          await sleep(300)
        }
        const state = busyState()
        return { status: 'timeout', kernel: state.kernel, runningCells: state.runningCells, waitedMs: Date.now() - started }
      }
      async function waitCell(index, beforePrompt, timeoutMs, beforeExecutionCount) {
        const started = Date.now()
        let busySeen = false
        let stable = 0
        while (Date.now() - started < timeoutMs) {
          if (cancelled()) {
            const cell = cellByIndex(index)
            return { status: 'cancelled', prompt: cell ? promptText(cell) : '', kernel: kernelInfo() }
          }
          const cell = cellByIndex(index)
          const prompt = cell ? promptText(cell) : ''
          const executionCount = cell ? execCountOf(cell) : null
          const kernel = kernelInfo()
          const busy = kernel.status === 'Busy' || prompt === '[*]:'
          if (busy) busySeen = true
          if (busySeen && !busy) {
            await sleep(140)
            return { status: 'done', prompt: promptText(cellByIndex(index)), kernel: kernelInfo() }
          }
          // A fast cell can finish between two polls, so the Busy state may
          // never be observed. A changed execution count is positive evidence
          // that this run completed; an unchanged prompt alone is not.
          const executed = typeof beforeExecutionCount === 'number'
            && typeof executionCount === 'number'
            && executionCount > beforeExecutionCount
          if (!busy && (executed || (!busySeen && prompt !== '' && prompt !== beforePrompt))) {
            stable += 1
            if (stable >= 2) return { status: 'done', prompt, kernel }
          } else {
            stable = 0
          }
          await sleep(110)
        }
        const cell = cellByIndex(index)
        return { status: 'timeout', prompt: cell ? promptText(cell) : '', kernel: kernelInfo() }
      }
      async function runOp() {
        if (OP === 'info') return { ok: true, value: info() }
        if (OP === 'tail') {
          // Scroll to the end repeatedly until the rendered range stops growing.
          // This gives an authoritative "last cell index + 1" even for a
          // windowed notebook viewed at the top, where info() only sees the
          // rendered slice.
          const outer = outerEl()
          const deadline = Date.now() + (typeof arg.timeoutMs === 'number' ? arg.timeoutMs : 6000)
          let last = -1
          let stable = 0
          for (let round = 0; round < 40; round += 1) {
            let max = -1
            for (const el of uniqueCells()) {
              const value = Number(el.getAttribute('data-windowed-list-index'))
              if (Number.isFinite(value) && value > max) max = value
            }
            if (max > last) {
              last = max
              stable = 0
            } else {
              stable += 1
            }
            if (outer !== null) {
              outer.scrollTop = outer.scrollHeight
            }
            await sleep(150)
            if (stable >= 4) break
            if (Date.now() > deadline) break
          }
          return { ok: true, value: { count: last + 1, lastCellIndex: last } }
        }
        if (OP === 'savedCount') {
          const saved = await savedNotebook()
          return { ok: true, value: { ok: saved.ok, count: saved.ok ? saved.content.cells.length : undefined, error: saved.ok ? undefined : saved.error } }
        }
        if (OP === 'savedSnapshot') {
          const saved = await savedNotebook()
          if (!saved.ok) return { ok: false, error: saved.error }
          const cells = saved.content.cells.map((cell, index) => {
            const payload = savedCellPayload(cell, index, false, false, 200)
            return { index, cellType: payload.cellType, fingerprint: payload.fingerprint, executionCount: payload.executionCount }
          })
          return { ok: true, value: { cells, scan: { complete: true, source: 'saved' } } }
        }
        if (OP === 'snapshot') {
          // Complete live-document scan: scroll through the windowed list and
          // collect every cell's type, fingerprint and execution count. Gaps
          // are filled explicitly, and the scan reports whether it is complete
          // enough to compare before/after states.
          const startedAt = Date.now()
          const outer = outerEl()
          const savedScroll = outer?.scrollTop ?? 0
          const byIndex = new Map()
          const collect = () => {
            for (const el of uniqueCells()) {
              // A windowed cell that is scrolled out can remain in the DOM with
              // display:none and an empty editor; only collect cells whose
              // rendered content is actually available.
              if (!visible(el)) continue
              const index = Number(el.getAttribute('data-windowed-list-index'))
              if (!Number.isFinite(index) || byIndex.has(index)) continue
              byIndex.set(index, {
                index,
                cellType: cellTypeOf(el),
                fingerprint: cellFingerprint(el),
                executionCount: execCountOf(el),
              })
            }
          }
          let reachedTail = false
          if (outer === null) {
            collect()
            reachedTail = true
          } else {
            const deadline = Date.now() + (typeof arg.timeoutMs === 'number' ? arg.timeoutMs : 12_000)
            outer.scrollTop = 0
            await sleep(120)
            collect()
            let guard = 0
            while (Date.now() < deadline && guard < 300) {
              if (cancelled()) break
              const before = outer.scrollTop
              // Viewport-height steps tile the whole scroll range, so no cell
              // can hide between two steps; this also keeps the scan short.
              outer.scrollTop = Math.min(outer.scrollHeight, outer.scrollTop + Math.max(200, outer.clientHeight))
              await sleep(80)
              collect()
              if (outer.scrollTop === before) {
                reachedTail = true
                collect()
                break
              }
              guard += 1
            }
            const maxObserved = byIndex.size === 0 ? -1 : Math.max(...byIndex.keys())
            for (let index = 0; index <= maxObserved && Date.now() < deadline; index += 1) {
              if (byIndex.has(index)) continue
              const cell = await waitForIndex(index, Math.min(2000, Math.max(200, deadline - Date.now())))
              if (cell !== null) collect()
            }
            collect()
            outer.scrollTop = savedScroll
            await sleep(60)
          }
          const indices = [...byIndex.keys()].sort((left, right) => left - right)
          const maxIndex = indices.length === 0 ? -1 : indices[indices.length - 1]
          const hasIndexGap = indices.length === 0 || indices[0] !== 0 || indices.length !== maxIndex + 1
          return {
            ok: true,
            value: {
              cells: indices.map((index) => byIndex.get(index)),
              scan: {
                startedAt,
                completedAt: Date.now(),
                reachedTail,
                observedIndices: indices,
                hasIndexGap,
                complete: reachedTail && !hasIndexGap,
              },
            },
          }
        }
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
        if (OP === 'scrollInfo') {
          return { ok: true, value: scrollInfo() }
        }
        if (OP === 'diagnose') {
          return {
            ok: true,
            value: {
              appRoot: q('#jp-main-dock-panel') !== null,
              notebook: notebook() !== null,
              cellCount: info().notebook?.cellCount ?? 0,
              renderedCellCount: uniqueCells().length,
              codeMirror: q('.cm-content') !== null,
              toolbarCommands: [...new Set(qa('.jp-NotebookPanel-toolbar [data-command]', panel()).map((el) => el.getAttribute('data-command')))],
              hasAppGlobal: typeof window.jupyterapp !== 'undefined',
              statusbar: q('#jp-main-statusbar') !== null,
              renderedIndices: uniqueCells().map((el) => Number(el.getAttribute('data-windowed-list-index'))).filter((value) => Number.isFinite(value)),
              scroll: scrollInfo(),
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
            const activeIndex = Number(notebook()?.querySelector('.jp-Cell.jp-mod-active')?.getAttribute('data-windowed-list-index'))
            if (Number.isFinite(activeIndex) && cells[activeIndex] !== undefined) cells[activeIndex].active = true
            const liveCount = info().notebook?.cellCount ?? 0
            // A windowed list renders only part of the document. Fewer rendered
            // rows than saved cells is normal, not evidence of a stale file.
            const stale = dirty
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
                cell: { index, cellType: payload.cellType, executionCount: payload.executionCount, active: false, source: payload.source, outputs: payload.outputs ?? [], fingerprint: payload.fingerprint },
                source: 'saved',
                ...(dirty ? { stale: true } : {}),
              },
            }
          }
          const readLive = async () => {
            const rendered = cellByIndex(index)
            if (rendered !== null && visible(rendered)) {
              const payload = cellPayload(rendered, true, arg.includeImages === true, maxChars)
              return {
                ok: true,
                value: {
                  ...info(),
                  cell: { index, cellType: payload.cellType, executionCount: payload.executionCount, active: payload.active, source: payload.source, outputs: payload.outputs ?? [], fingerprint: payload.fingerprint },
                  source: 'live',
                },
              }
            }
            const outer = outerEl()
            const savedScroll = outer?.scrollTop ?? 0
            const cell = await ensureCell(index, false, true)
            if (cell === null) return undefined
            const payload = cellPayload(cell, true, arg.includeImages === true, maxChars)
            if (outer) {
              outer.scrollTop = savedScroll
              await sleep(40)
            }
            return {
              ok: true,
              value: {
                ...info(),
                cell: { index, cellType: payload.cellType, executionCount: payload.executionCount, active: payload.active, source: payload.source, outputs: payload.outputs ?? [], fingerprint: payload.fingerprint },
                source: 'live',
                ...(mode === 'live' ? {} : { note: 'the cell was offscreen; the view moved briefly to render it' }),
              },
            }
          }
          if (preferSaved) {
            const value = await readSaved()
            if (value !== undefined) return value
            if (mode === 'saved') return { ok: false, error: `[no-cell] cell ${index} is not in the saved notebook` }
          }
          const liveValue = await readLive()
          if (liveValue !== undefined) return liveValue
          if (!preferSaved) {
            const value = await readSaved()
            if (value !== undefined) return value
          }
          return { ok: false, error: `[no-cell] cell ${index} is not in the notebook (or it never rendered at that index; retry with sourceMode "saved")` }
        }
        if (OP === 'ensureCell') {
          const cell = await ensureCell(arg.index, arg.restore === true, arg.acceptVisible === true)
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
              fingerprint: cellFingerprint(cell),
            },
          }
        }
        if (OP === 'waitCellIndex') {
          const cell = await waitForIndex(arg.index, arg.timeoutMs ?? 6000)
          if (cell === null) return { ok: false, error: `[no-cell] cell ${arg.index} never rendered; the windowed notebook may not have created it` }
          return { ok: true, value: { index: arg.index, cellType: cellTypeOf(cell), fingerprint: cellFingerprint(cell) } }
        }
        if (OP === 'cellState') {
          const cell = cellByIndex(arg.index)
          if (cell === null) return { ok: false, error: `[no-cell] cell ${arg.index} is not in the notebook` }
          return {
            ok: true,
            value: {
              index: arg.index,
              cellType: cellTypeOf(cell),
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
          return { ok: true, value: await waitCell(arg.index, arg.beforePrompt ?? '', arg.timeoutMs ?? 30_000, arg.beforeExecutionCount) }
        }
        if (OP === 'waitIdle') {
          return { ok: true, value: await waitUntilIdle(arg.timeoutMs ?? 120_000) }
        }
        if (OP === 'edit') {
          const cell = await ensureCell(arg.index, false, true)
          if (cell === null) return { ok: false, error: `[no-cell] cell ${arg.index} is not in the notebook` }
          const before = cellFingerprint(cell)
          const content = cell.querySelector('.cm-content')
          if (!content) return { ok: false, error: `[cell-not-rendered] cell ${arg.index} has no editor surface; scroll it into view in JupyterLab, then retry` }
          // Let CodeMirror attach its input handlers after the row is revealed.
          await sleep(250)
          content.focus()
          await sleep(100)
          const selection = window.getSelection()
          const range = doc.createRange()
          range.selectNodeContents(content)
          selection.removeAllRanges()
          selection.addRange(range)
          const source = typeof arg.source === 'string' ? arg.source : ''
          let ok = false
          if (source === '') {
            ok = doc.execCommand('delete')
          } else {
            // Insert in small chunks and yield between them. A large single
            // insertText can keep CodeMirror's update loop busy for seconds.
            let offset = 0
            while (offset < source.length) {
              const piece = source.slice(offset, offset + 500)
              const inserted = doc.execCommand('insertText', false, piece)
              if (!inserted) break
              ok = true
              offset += piece.length
              if (offset < source.length) await sleep(40)
            }
          }
          if (doc.activeElement && typeof doc.activeElement.blur === 'function') doc.activeElement.blur()
          await sleep(200)
          // CodeMirror can replace the cell node while committing a large edit.
          // Read the current node at the same index, not the detached old one.
          const current = cellByIndex(arg.index) ?? cell
          const written = sourceOf(current) ?? ''
          const expected = source.replace(/\s+/g, ' ').trim()
          const actual = written.replace(/\s+/g, ' ').trim()
          if (!ok || actual !== expected) {
            return { ok: false, error: `[write-mismatch] cell ${arg.index} did not receive the requested source (${actual.length}/${expected.length} normalized characters). Retry after the notebook finishes rendering.` }
          }
          return {
            ok: true,
            value: {
              index: arg.index,
              applied: ok,
              written: written.length > 400 ? `${written.slice(0, 400)}…` : written,
              prompt: promptText(cell),
              before,
              after: cellFingerprint(current),
              cell: rectCenter(current),
            },
          }
        }
        if (OP === 'panelFocusPoint') {
          const panel = qa('.jp-NotebookPanel').find((entry) => visible(entry))
          if (!panel) return { ok: false, error: '[no-panel] no visible notebook panel' }
          const rect = panel.getBoundingClientRect()
          // The area right of the toolbar buttons is part of the tab strip's
          // panel and focuses the notebook when clicked.
          const toolbar = q('.jp-NotebookPanel-toolbar', panel)
          const toolbarRect = toolbar ? toolbar.getBoundingClientRect() : null
          const y = toolbarRect ? toolbarRect.y + toolbarRect.height / 2 : rect.y + 16
          return { ok: true, value: { x: Math.round(rect.right - 24), y: Math.round(y) } }
        }
        if (OP === 'toolbarRect') {
          const owner = panel()
          const button = qa('.jp-NotebookPanel-toolbar [data-command]', owner).find((el) => el.getAttribute('data-command') === arg.command)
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

    /**
     * Save the notebook with the trusted shortcut and wait for the dirty mark.
     * @param webview - guest.
     * @returns `{ saved, dirty }`.
     */
    async function saveNotebook(webview) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await focusNotebookPanel(webview)
        await clickToolbarCommand(webview, 'docmanager:save')
        const deadline = Date.now() + 6000
        while (Date.now() < deadline) {
          const current = await guest(webview, { op: 'info' }, 10_000)
          if (current.notebook !== undefined && current.notebook.dirty === false) return { saved: true, dirty: false }
          await sleep(200)
        }
      }
      const current = await guest(webview, { op: 'info' }, 10_000)
      return { saved: current.notebook?.dirty === false, dirty: current.notebook?.dirty !== false }
    }

    /**
     * Save the notebook and cross-check the saved file's cell count against
     * the live document, so a raced or failed save is not silently accepted.
     * @param webview - guest.
     * @returns `{ saved, dirty }`.
     */
    async function saveAndVerify(webview) {
      const before = await takeSnapshot(webview).catch(() => undefined)
      const saved = await saveNotebook(webview)
      if (saved.saved && before !== undefined && before.scan?.complete === true) {
        const savedSnap = await guest(webview, { op: 'savedSnapshot' }, 20_000).catch(() => undefined)
        if (savedSnap !== undefined && savedSnap.scan?.complete === true) {
          if (!sameCellTokens(before.cells, savedSnap.cells)) {
            throw new Error(`[save-verify-failed] the saved file has ${savedSnap.cells.length} cells and the live notebook ${before.cells.length}, but their content differs; the save may have raced with another edit.`)
          }
        } else {
          const savedCount = await guest(webview, { op: 'savedCount' }, 15_000).catch(() => undefined)
          if (savedCount !== undefined && savedCount.ok === true && typeof savedCount.count === 'number' && savedCount.count !== before.cells.length) {
            throw new Error(`[save-verify-failed] the saved file reports ${savedCount.count} cells but the live notebook reports ${before.cells.length}; the save may have raced with another edit.`)
          }
        }
      }
      return saved
    }

    /**
     * Take a complete live-document snapshot (cell order, type, fingerprint,
     * execution count) with its scan metadata.
     * @param webview - guest.
     * @returns the snapshot.
     */
    async function takeSnapshot(webview) {
      const value = await guest(webview, { op: 'snapshot', timeoutMs: 25_000 }, 35_000)
      return value
    }

    /** @param cells - snapshot cells. @returns comparable tokens. */
    function cellTokens(cells) {
      return cells.map((cell) => `${cell.cellType}|${cell.fingerprint}`)
    }

    /** @param left - first cells. @param right - second cells. @returns true when sequences match. */
    function sameCellTokens(left, right) {
      const a = cellTokens(left)
      const b = cellTokens(right)
      return a.length === b.length && a.every((token, index) => token === b[index])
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
      await selectCellAt(webview, index)
      await sleep(SETTLE_MS)
      const before = await guest(webview, { op: 'cellState', index })
      await nativeKey(webview, 'Enter', ['shift'])
      // Let JupyterLab commit the run request before polling. Otherwise a very
      // fast cell can be mistaken for "not started" on the first poll.
      await sleep(SETTLE_MS)
      const waited = await guest(webview, { op: 'waitCell', index, beforePrompt: before.prompt, beforeExecutionCount: before.executionCount, timeoutMs }, timeoutMs + 10_000)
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
          let notebook = info.notebook
          if (notebook !== undefined && notebook.dirty !== true) {
            // A clean notebook's file is the authoritative cell count; the
            // windowed list only reports its rendered slice.
            const saved = await guest(target.webview, { op: 'savedCount' }, 15_000).catch(() => undefined)
            if (saved !== undefined && saved.ok === true && typeof saved.count === 'number') {
              notebook = { ...notebook, cellCount: saved.count }
            }
          }
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action: 'status',
              sessionId,
              tabId: target.tabId,
              attached: info.notebook !== undefined,
              notebook,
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
            ...(typeof command.sourceMode === 'string' ? { sourceMode: command.sourceMode } : {}),
          }, READ_TIMEOUT_MS)
          return { ok: true, value: withViewNote(ctx, sessionId, { action, sessionId, tabId: target.tabId, ...value }) }
        }

        if (action === 'read' || action === 'outputs') {
          const value = await guest(webview, {
            op: 'read',
            index: command.index,
            includeImages: command.includeImages === true,
            maxChars: command.maxChars ?? 20_000,
            ...(typeof command.sourceMode === 'string' ? { sourceMode: command.sourceMode } : {}),
          }, READ_TIMEOUT_MS)
          return { ok: true, value: withViewNote(ctx, sessionId, { action, sessionId, tabId: target.tabId, ...value }) }
        }

        if (action === 'diagnose') {
          const value = await guest(webview, { op: 'diagnose' }, 10_000)
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              diagnose: { ...value, recentOperations: operationJournal.slice(-10) },
            }),
          }
        }

        if (action === 'edit') {
          await guardKernelBusy(webview, 'edit', command.index, command.run === true)
          await waitForQuiet(webview)
          await ensureVisible(ctx, target.tabId, webview)
          await focusNotebookPanel(webview)
          const beforeSnap = await takeSnapshot(webview)
          if (beforeSnap.scan?.complete !== true) {
            throw new Error('[snapshot-incomplete] could not read the whole notebook before editing, so the edit was not started. Retry when JupyterLab finishes rendering.')
          }
          if (command.index < 0 || command.index >= beforeSnap.cells.length) {
            throw new Error(`[no-cell] cell ${command.index} is outside 0..${beforeSnap.cells.length - 1}`)
          }
          await sleep(SETTLE_MS)
          const edited = await guest(webview, { op: 'edit', index: command.index, source: command.source }, READ_TIMEOUT_MS)
          await sleep(SETTLE_MS)
          const cell = await guest(webview, { op: 'read', index: command.index, includeImages: command.includeImages === true, maxChars: command.maxChars ?? 20_000 }, READ_TIMEOUT_MS)
          const editedSnap = await takeSnapshot(webview)
          if (editedSnap.scan?.complete !== true) {
            recordOperation({ action, status: 'ambiguous', target: { index: command.index }, expected: { sourceReplaced: true }, actual: { snapshotComplete: false } })
            throw new Error(`[snapshot-incomplete] cell ${command.index} was written, but the notebook could not be scanned completely afterwards; inspect the cell before relying on this result.`)
          }
          const expectedCells = beforeSnap.cells.map((entry) => ({ ...entry }))
          expectedCells[command.index] = {
            ...expectedCells[command.index],
            cellType: cell.cell?.cellType ?? expectedCells[command.index].cellType,
            fingerprint: edited.after,
          }
          if (!sameCellTokens(editedSnap.cells, expectedCells)) {
            recordOperation({
              action,
              status: 'wrong_cell',
              target: { index: command.index, before: edited.before, after: edited.after },
              expected: { sourceReplaced: true },
              actual: { editedCells: editedSnap.cells.map((entry) => entry.fingerprint) },
            })
            throw new Error(`[edit-wrong-cell] after editing cell ${command.index}, the document differs from the expected before/after snapshot outside that cell. Inspect the notebook before continuing.`)
          }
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
            saved = await saveAndVerify(webview)
            if (!saved.saved) throw new Error('[save-failed] the cell was edited, but the notebook still reports unsaved changes after two save attempts.')
          }
          recordOperation({
            action,
            status: 'done',
            target: { index: command.index, before: edited.before, after: edited.after },
            expected: { sourceReplaced: true },
            actual: { applied: edited.applied === true, sequenceVerified: true },
            phases: {
              edited: edited.applied === true,
              saved: saved === undefined ? false : saved.saved === true,
              executed: runInfo !== undefined,
            },
            classification: 'verified',
            snapshotComplete: { before: beforeSnap.scan?.complete === true, after: editedSnap.scan?.complete === true },
          })
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              cell: cell.cell,
              applied: edited.applied === true,
              classification: 'verified',
              snapshotComplete: true,
              ...(runInfo === undefined ? {} : { results: [runInfo], outputs }),
              ...(saved === undefined ? {} : { saved: saved.saved, dirty: saved.dirty }),
              message: `Replaced the source of cell ${command.index}${command.run === true ? ' and ran it' : ''}.`,
            }),
          }
        }

        if (action === 'insert' || action === 'append') {
          await guardKernelBusy(webview, action, command.index, true)
          await waitForQuiet(webview)
          await ensureVisible(ctx, target.tabId, webview)
          await focusNotebookPanel(webview)
          const beforeSnap = await takeSnapshot(webview)
          if (beforeSnap.scan?.complete !== true) {
            throw new Error('[snapshot-incomplete] could not read the whole notebook before inserting, so the insert was not started. Retry when JupyterLab finishes rendering.')
          }
          let count = beforeSnap.cells.length
          if (count < 1) throw new Error('[empty-notebook] the notebook has no cell to anchor an insertion')
          const appendMode = action === 'append' || command.append === true
          const position = appendMode ? count : Math.max(0, Math.min(Number(command.index), count))
          const above = appendMode !== true && position === 0
          const anchor = appendMode ? Math.max(0, count - 1) : above ? 0 : Math.min(count - 1, position - 1)
          await selectCellAt(webview, anchor)
          await sleep(SETTLE_MS)
          const createdIndex = position
          const countBefore = count
          if (above) await nativeKey(webview, 'a', [], true)
          else await clickToolbarCommand(webview, 'notebook:insert-cell-below')
          await sleep(900)
          let observedCount = count
          let inserted = false
          const keyDeadline = Date.now() + 12000
          while (Date.now() < keyDeadline) {
            const now = await guest(webview, { op: 'tail', timeoutMs: 3000 }, 8_000)
            observedCount = now.count ?? observedCount
            if (observedCount > countBefore) {
              inserted = true
              break
            }
            await sleep(250)
          }
          if (!inserted) {
            recordOperation({
              action,
              status: 'unconfirmed',
              expected: { cellCountDelta: 1 },
              actual: { cellCountBefore: countBefore, cellCountAfter: observedCount },
            })
            throw new Error(`[insert-unconfirmed] the notebook still reports ${observedCount} cells (before: ${countBefore}) after the insert button was clicked. The cell may not have been added. Call status before retrying; do not blindly insert again or a duplicate cell may be created.`)
          }
          count = observedCount
          // Wait for the new cell to render, then give it the ordinary settle
          // pause before writing into it.
          await sleep(SETTLE_MS)
          let createdTarget
          try {
            createdTarget = await guest(webview, { op: 'ensureCell', index: createdIndex, acceptVisible: true }, READ_TIMEOUT_MS)
          } catch {
            recordOperation({
              action,
              status: 'created_not_rendered',
              target: { indexAfter: createdIndex },
              actual: { cellCount: count },
            })
            throw new Error(`[created-not-rendered] the cell was created (the notebook now has ${count} cells) but index ${createdIndex} never rendered. Scroll near that cell in JupyterLab, wait for it to appear, then retry edit/index ${createdIndex}; the new cell is already in the document.`)
          }
          if (createdTarget.fingerprint !== 'code:0:0:') {
            recordOperation({
              action,
              status: 'unexpected_target',
              target: { index: createdIndex, fingerprint: createdTarget.fingerprint },
            })
            throw new Error(`[insert-unexpected-cell] the cell at index ${createdIndex} is not the newly created empty cell (fingerprint ${createdTarget.fingerprint}). Stop and inspect the notebook before editing.`)
          }
          const createdSnap = await takeSnapshot(webview)
          if (createdSnap.scan?.complete !== true) {
            recordOperation({ action, status: 'ambiguous', target: { indexAfter: createdIndex }, actual: { cellCount: count, snapshotComplete: false } })
            throw new Error(`[snapshot-incomplete] the cell was created at index ${createdIndex}, but the notebook could not be scanned completely afterwards; inspect it before editing or retrying.`)
          }
          const expectedAfterInsert = beforeSnap.cells.map((entry) => ({ ...entry }))
          expectedAfterInsert.splice(createdIndex, 0, { index: createdIndex, cellType: 'code', fingerprint: 'code:0:0:', executionCount: null })
          const normalizedAfterInsert = expectedAfterInsert.map((entry, index) => ({ ...entry, index }))
          if (!sameCellTokens(createdSnap.cells, normalizedAfterInsert)) {
            recordOperation({
              action,
              status: 'wrong_cell',
              target: { index: createdIndex },
              expected: { insertedAt: createdIndex },
              actual: { cells: createdSnap.cells.map((entry) => `${entry.index}:${entry.fingerprint}`) },
            })
            throw new Error(`[insert-wrong-cell] the notebook changed after inserting at index ${createdIndex}, but the cell order does not match a single insert at that index. Inspect the notebook before continuing.`)
          }
          await sleep(SETTLE_MS)
          const wantedType = command.cellType ?? 'code'
          if (wantedType !== 'code') {
            await guest(webview, { op: 'ensureCell', index: createdIndex, acceptVisible: true }, 10_000)
            await nativeKey(webview, 'Escape')
            await nativeKey(webview, wantedType === 'markdown' ? 'm' : 'r', [], true)
            await sleep(SETTLE_MS)
            const typed = await guest(webview, { op: 'cellState', index: createdIndex }, 10_000)
            if (typed.cellType !== wantedType) throw new Error(`[cell-type-failed] cell ${createdIndex} is ${typed.cellType ?? 'unknown'}, not ${wantedType}. Retry after the notebook finishes rendering.`)
          }
          const source = typeof command.source === 'string' ? command.source : ''
          const edited = await guest(webview, { op: 'edit', index: createdIndex, source }, READ_TIMEOUT_MS)
          await sleep(SETTLE_MS)
          const cell = await guest(webview, { op: 'read', index: createdIndex, maxChars: command.maxChars ?? 20_000 }, READ_TIMEOUT_MS)
          const editedSnap = await takeSnapshot(webview)
          if (editedSnap.scan?.complete === true) {
            const expectedAfterEdit = createdSnap.cells.map((entry) => ({ ...entry }))
            expectedAfterEdit[createdIndex] = {
              ...expectedAfterEdit[createdIndex],
              cellType: cell.cell?.cellType ?? expectedAfterEdit[createdIndex].cellType,
              fingerprint: edited.after,
            }
            if (!sameCellTokens(editedSnap.cells, expectedAfterEdit)) {
              recordOperation({
                action,
                status: 'wrong_cell',
                target: { index: createdIndex, after: edited.after },
                expected: { sourceReplaced: true },
                actual: { cells: editedSnap.cells.map((entry) => `${entry.index}:${entry.fingerprint}`) },
              })
              throw new Error(`[edit-wrong-cell] after writing cell ${createdIndex}, the document differs from the expected snapshot outside that cell. Inspect the notebook before continuing.`)
            }
          } else {
            recordOperation({ action, status: 'ambiguous', target: { index: createdIndex }, actual: { snapshotComplete: false, scan: editedSnap.scan } })
            throw new Error(`[snapshot-incomplete] cell ${createdIndex} was written, but the notebook could not be scanned completely afterwards; inspect it before running or relying on the result.`)
          }
          let runInfo
          if (command.run === true) {
            runInfo = await runCell(webview, createdIndex, command.timeoutMs ?? 180_000, command.includeImages === true, command.maxChars)
          }
          let saved
          if (command.save === true) saved = await saveAndVerify(webview)
          if (saved !== undefined && !saved.saved) throw new Error('[save-failed] the cell was inserted, but the notebook still reports unsaved changes after two save attempts.')
          recordOperation({
            action,
            status: 'done',
            target: { index: createdIndex, fingerprint: createdTarget.fingerprint },
            expected: { cellCountDelta: 1 },
            actual: { cellCountBefore: countBefore, cellCountAfter: count },
            phases: {
              created: true,
              rendered: true,
              edited: edited.applied === true,
              saved: saved === undefined ? false : saved.saved === true,
              executed: runInfo !== undefined,
            },
            classification: 'verified',
            snapshotComplete: { before: beforeSnap.scan?.complete === true, created: createdSnap.scan?.complete === true, after: editedSnap.scan?.complete === true },
          })
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              cell: cell.cell,
              applied: edited.applied === true,
              classification: 'verified',
              snapshotComplete: true,
              ...(runInfo === undefined ? {} : { results: [runInfo], outputs: runInfo.outputs }),
              ...(saved === undefined ? {} : { saved: saved.saved, dirty: saved.dirty }),
              ...(observedCount !== countBefore + 1 ? { countNote: `the notebook gained ${observedCount - countBefore} cells, expected 1 (a run of the last cell can auto-create an empty cell)` } : {}),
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
          await ensureVisible(ctx, target.tabId, webview)
          await focusNotebookPanel(webview)
          const beforeSnap = await takeSnapshot(webview)
          if (beforeSnap.scan?.complete !== true) {
            throw new Error('[snapshot-incomplete] could not read the whole notebook before deleting, so nothing was deleted. Retry when JupyterLab finishes rendering.')
          }
          const initialCount = beforeSnap.cells.length
          let expectedCount = initialCount
          const misses = []
          const deletedIndices = []
          for (const index of sorted) {
            if (index >= expectedCount) {
              misses.push({ index, reason: 'index is past the end of the notebook' })
              continue
            }
            let selected
            try {
              selected = await selectCellAt(webview, index)
            } catch (error) {
              misses.push({ index, reason: messageOf(error) })
              continue
            }
            const beforeFingerprint = selected.target?.fingerprint ?? null
            let previousFingerprint = null
            let nextFingerprint = null
            if (index > 0) {
              try {
                const previous = await guest(webview, { op: 'ensureCell', index: index - 1, acceptVisible: true }, READ_TIMEOUT_MS)
                previousFingerprint = previous.fingerprint ?? null
              } catch {
                /* the neighbor check is best effort */
              }
            }
            if (index + 1 < expectedCount) {
              try {
                const next = await guest(webview, { op: 'ensureCell', index: index + 1, acceptVisible: true }, READ_TIMEOUT_MS)
                nextFingerprint = next.fingerprint ?? null
              } catch {
                /* the neighbor check is best effort */
              }
            }
            await sleep(SETTLE_MS)
            const check = await guest(webview, { op: 'info' }, 10_000)
            if (check.activeCellIndex !== index || check.mode !== 'Command') {
              misses.push({ index, reason: `active cell changed before cutting (active cell ${check.activeCellIndex ?? 'unknown'}, mode ${check.mode ?? 'unknown'})` })
              continue
            }
            await clickToolbarCommand(webview, 'notebook:cut-cell')
            await sleep(600)
            let nowCount = expectedCount
            let confirmed = false
            const deadline = Date.now() + 8000
            while (Date.now() < deadline) {
              const now = await guest(webview, { op: 'tail', timeoutMs: 3000 }, 8_000).catch(() => undefined)
              if (now !== undefined) {
                nowCount = now.count ?? nowCount
                if (nowCount < expectedCount) {
                  confirmed = true
                  break
                }
              }
              await sleep(200)
            }
            if (!confirmed) {
              recordOperation({
                action,
                status: 'ambiguous',
                target: { index, fingerprint: beforeFingerprint, previousFingerprint, nextFingerprint },
                expected: { cellCountDelta: -1 },
                actual: { cellCountBefore: expectedCount, cellCountAfter: nowCount },
              })
              throw new Error(`[delete-ambiguous] cell ${index} (fingerprint ${beforeFingerprint ?? 'unknown'}) may or may not have been removed: the notebook still reports ${nowCount} cells (expected ${Math.max(0, expectedCount - 1)} after one deletion). Check status before retrying; do not blindly cut again.`)
            }
            // The cut acts on the verified active cell; check the neighbours to
            // confirm the surrounding document did not change unexpectedly.
            let afterPrevious = null
            let afterNext = null
            if (index > 0) {
              try {
                afterPrevious = (await guest(webview, { op: 'ensureCell', index: index - 1, acceptVisible: true }, READ_TIMEOUT_MS)).fingerprint ?? null
              } catch {
                afterPrevious = null
              }
            }
            if (index < nowCount) {
              try {
                afterNext = (await guest(webview, { op: 'ensureCell', index, acceptVisible: true }, READ_TIMEOUT_MS)).fingerprint ?? null
              } catch {
                afterNext = null
              }
            }
            const previousOk = previousFingerprint === null || afterPrevious === previousFingerprint
            const nextOk = nextFingerprint === null ? index >= nowCount : afterNext === nextFingerprint
            if (!previousOk || !nextOk) {
              recordOperation({
                action,
                status: 'wrong_cell',
                target: { index, fingerprint: beforeFingerprint, previousFingerprint, nextFingerprint },
                expected: { cellCountDelta: -1 },
                actual: { cellCountBefore: expectedCount, cellCountAfter: nowCount, afterPrevious, afterNext },
              })
              throw new Error(`[delete-wrong-cell] cell ${index} was cut, but the neighbours do not match the expected document: previous ${previousFingerprint ?? 'none'} -> ${afterPrevious ?? 'none'}, next ${nextFingerprint ?? 'none'} -> ${afterNext ?? 'none'}. Inspect the notebook before continuing.`)
            }
            const duplicateNeighbour = beforeFingerprint !== null
              && (beforeFingerprint === previousFingerprint || beforeFingerprint === nextFingerprint)
            expectedCount = nowCount
            deletedIndices.push({ index, fingerprint: beforeFingerprint, adjacentDuplicate: duplicateNeighbour })
          }
          const afterSnap = await takeSnapshot(webview)
          if (afterSnap.scan?.complete !== true) {
            recordOperation({ action, status: 'ambiguous', expected: { deleted: deletedIndices.map((entry) => entry.index) }, actual: { snapshotComplete: false } })
            throw new Error(`[snapshot-incomplete] cells ${deletedIndices.map((entry) => entry.index).join(', ') || '(none)'} were cut, but the notebook could not be scanned completely afterwards; inspect it before continuing.`)
          }
          const expectedCells = beforeSnap.cells.filter((entry) => !deletedIndices.some((removed) => removed.index === entry.index))
          if (!sameCellTokens(afterSnap.cells, expectedCells)) {
            recordOperation({
              action,
              status: 'wrong_cell',
              expected: { deleted: deletedIndices.map((entry) => entry.index) },
              actual: { cells: afterSnap.cells.map((entry) => `${entry.index}:${entry.fingerprint}`) },
            })
            throw new Error(`[delete-wrong-cell] after cutting cells ${deletedIndices.map((entry) => entry.index).join(', ') || '(none)'}, the remaining cell order does not match the notebook minus those cells. Inspect the notebook before continuing.`)
          }
          const finalCount = afterSnap.cells.length
          const removedCount = Math.max(0, initialCount - finalCount)
          if (misses.length > 0 && removedCount === 0) {
            const detail = misses.map((entry) => `cell ${entry.index}: ${entry.reason}`).join('; ')
            throw new Error(`[delete-failed] no cell was removed (${detail}). Call status, then retry on the current index.`)
          }
          let saved
          if (command.save === true) saved = await saveAndVerify(webview)
          if (saved !== undefined && !saved.saved) throw new Error('[save-failed] cells were deleted, but the notebook still reports unsaved changes after two save attempts.')
          recordOperation({
            action,
            status: misses.length === 0 ? 'done' : 'partial',
            target: { deleted: deletedIndices, misses },
            expected: { cellCountDelta: -deletedIndices.length },
            actual: { cellCountBefore: initialCount, cellCountAfter: finalCount, removed: removedCount },
            phases: { verified: true, saved: saved === undefined ? false : saved.saved === true },
            classification: 'verified',
            snapshotComplete: { before: beforeSnap.scan?.complete === true, after: afterSnap.scan?.complete === true },
          })
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              cellCount: finalCount,
              removed: removedCount,
              deleted: deletedIndices.map((entry) => entry.index),
              deletedCells: deletedIndices,
              classification: 'verified',
              snapshotComplete: true,
              ...(saved === undefined ? {} : { saved: saved.saved, dirty: saved.dirty }),
              ...(misses.length > 0 ? { notDeleted: misses } : {}),
              message: `Deleted ${removedCount} cell(s); ${finalCount} remain.${misses.length > 0 ? ` ${misses.length} could not be removed: ${misses.map((entry) => entry.index).join(', ')}.` : ''}`,
            }),
          }
        }

        if (action === 'run') {
          await guardKernelBusy(webview, 'run', command.index, true)
          await waitForQuiet(webview)
          const info = await guest(webview, { op: 'info' }, 10_000)
          await ensureVisible(ctx, target.tabId, webview)
          await focusNotebookPanel(webview)
          const beforeSnap = await takeSnapshot(webview)
          if (beforeSnap.scan?.complete !== true) {
            throw new Error('[snapshot-incomplete] could not read the whole notebook before running cells, so nothing was executed. Retry when JupyterLab finishes rendering.')
          }
          const count = beforeSnap.cells.length
          let indices
          if (command.all === true) indices = Array.from({ length: count }, (_, index) => index)
          else if (Array.isArray(command.indices)) indices = command.indices
          else indices = [command.index]
          for (const index of indices) {
            if (index < 0 || index >= count) throw new Error(`[no-cell] cell ${index} is outside 0..${count - 1}`)
          }
          await sleep(SETTLE_MS)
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
          const afterSnap = await takeSnapshot(webview).catch(() => undefined)
          let classification = 'verified'
          let snapshotNote
          if (afterSnap === undefined || afterSnap.scan?.complete !== true) {
            classification = 'ambiguous'
            snapshotNote = 'The notebook could not be scanned completely after the run; inspect the cells before relying on this classification.'
          } else {
            const prefixOk = sameCellTokens(afterSnap.cells.slice(0, beforeSnap.cells.length), beforeSnap.cells)
            const extras = afterSnap.cells.slice(beforeSnap.cells.length)
            const extrasEmpty = extras.every((entry) => entry.fingerprint === 'code:0:0:')
            if (!prefixOk || !extrasEmpty) {
              classification = 'ambiguous'
              snapshotNote = 'The notebook cell structure differs from the pre-run snapshot; inspect it before continuing.'
            }
          }
          let saved
          if (command.save === true) saved = await saveAndVerify(webview)
          if (saved !== undefined && !saved.saved) throw new Error('[save-failed] cells ran, but the notebook still reports unsaved changes after two save attempts.')
          recordOperation({
            action,
            status: 'done',
            target: { indices },
            expected: { executed: true },
            actual: { results: results.map((item) => ({ index: item.index, status: item.status, executionCount: item.executionCount })) },
            phases: {
              executed: results.every((item) => item.status === 'done'),
              saved: saved === undefined ? false : saved.saved === true,
            },
            classification,
            snapshotComplete: { before: beforeSnap.scan?.complete === true, after: afterSnap?.scan?.complete === true },
          })
          return {
            ok: true,
            value: withViewNote(ctx, sessionId, {
              action,
              sessionId,
              tabId: target.tabId,
              notebook: info.notebook,
              results,
              classification,
              ...(snapshotNote === undefined ? {} : { note: snapshotNote }),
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
          await focusNotebookPanel(webview)
          const button = await guest(webview, { op: 'toolbarRect', command: commandName === 'restart' ? 'notebook:restart-kernel' : 'notebook:interrupt-kernel' }, 10_000)
          await nativeClick(webview, button)
          await sleep(400)
          let interruptNote = ''
          if (commandName === 'interrupt') {
            // The toolbar button sometimes shows its pressed state without the
            // request reaching the kernel; the notebook's own shortcut does.
            const busyDeadline = Date.now() + 4000
            let stillBusy = false
            while (Date.now() < busyDeadline) {
              const info = await guest(webview, { op: 'info' }, 10_000)
              stillBusy = (info.kernel?.status ?? '') === 'Busy'
              if (!stillBusy) break
              await sleep(250)
            }
            if (stillBusy) {
              await focusNotebookCommand(webview)
              await nativeKey(webview, 'i', [], true)
              await nativeKey(webview, 'i', [], true)
              interruptNote = ' The toolbar interrupt did not take effect, so the notebook i,i shortcut was sent instead.'
            }
          }
          if (commandName === 'restart') {
            const dialog = await guest(webview, { op: 'dialogs' }, 10_000).catch(() => ({ dialogs: 0, buttons: [] }))
            const chosen = dialog.buttons.find((entry) => /restart|重启|重新启动/i.test(entry.text)) ?? (dialog.buttons.length === 1 ? dialog.buttons[0] : undefined)
            if (chosen !== undefined) {
              await nativeClick(webview, chosen)
              await sleep(500)
            }
            const deadline = Date.now() + 25_000
            let last = {}
            let restarted = false
            while (Date.now() < deadline) {
              const info = await guest(webview, { op: 'info' }, 10_000)
              last = info.kernel ?? {}
              if (last.status === 'Idle') {
                restarted = true
                break
              }
              await sleep(300)
            }
            if (!restarted) {
              throw new Error(`[restart-timeout] the kernel did not report Idle within 25 seconds (status ${last.status ?? 'unknown'}). Check the notebook before running more cells.`)
            }
            return { ok: true, value: withViewNote(ctx, sessionId, { action, sessionId, tabId: target.tabId, kernel: last, message: `Kernel restarted; status ${last.status ?? 'unknown'}.` }) }
          }
          const deadline = Date.now() + 8000
          let last = {}
          let interrupted = false
          while (Date.now() < deadline) {
            const info = await guest(webview, { op: 'info' }, 10_000)
            last = info.kernel ?? {}
            if (last.status === 'Idle') {
              interrupted = true
              break
            }
            await sleep(200)
          }
          if (!interrupted) {
            throw new Error(`[interrupt-timeout] the kernel is still ${last.status ?? 'unknown'} after the interrupt request.${interruptNote} Call kernel status or wait before retrying.`)
          }
          return { ok: true, value: withViewNote(ctx, sessionId, { action, sessionId, tabId: target.tabId, kernel: last, message: `Kernel interrupted; status ${last.status ?? 'unknown'}.${interruptNote}` }) }
        }

        if (action === 'save') {
          await waitForQuiet(webview)
          await ensureVisible(ctx, target.tabId, webview)
          await focusNotebookPanel(webview)
          const saved = await saveAndVerify(webview)
          const info = await guest(webview, { op: 'info' }, 10_000)
          if (!saved.saved) throw new Error('[save-failed] the notebook still reports unsaved changes after two save attempts. Check JupyterLab for a save dialog or permission error.')
          recordOperation({
            action,
            status: 'done',
            actual: { saved: saved.saved, dirty: saved.dirty },
            phases: { saved: saved.saved === true },
            classification: 'verified',
          })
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
          await selectCellAt(webview, command.index)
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
            if (!saved.saved) throw new Error(t('panel.dirty'))
            setMessage(t('panel.saved'))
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

      /**
       * Describe what this page can reach, so an unreachable bridge explains
       * itself in the tool result instead of needing DevTools.
       * @returns the diagnostic text.
       */
      const describePage = () => {
        const services = []
        for (const name of ['sidebarRight', 'sidebarRightTabs', 'slots', 'locale']) {
          try {
            services.push(`${name}=${typeof ctx[name] === 'undefined' ? 'missing' : 'ok'}`)
          } catch (error) {
            services.push(`${name}=threw(${messageOf(error)})`)
          }
        }
        const probe = { origin: typeof location === 'undefined' ? '' : location.origin, href: typeof location === 'undefined' ? '' : location.href }
        void fetchWithTimeout(hostUrl(`${PLUGIN_ROOT}/poll?clientId=diag-probe&session=`), { method: 'GET' }, 8_000)
          .then((response) => { probe.poll = `HTTP ${response.status}`; report({ diagnostic: JSON.stringify(probe) }) })
          .catch((error) => { probe.poll = `error ${messageOf(error)}`; report({ diagnostic: JSON.stringify(probe) }) })
        return `${services.join(', ')}; base=${hostUrl(`${PLUGIN_ROOT}/poll`)}`
      }

      report({
        status: 'started',
        mounted: mountedSession(ctx) ?? '',
        carrier: typeof globalThis.dshDesktop !== 'undefined' ? 'electron-webview' : 'web',
        href: typeof location === 'undefined' ? '' : location.href,
        diagnostic: describePage(),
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
