/**
 * Host half of `dsh-jupyter-lab-agent`.
 *
 * Responsibilities:
 *  1. Register the model-facing `jupyter` tool.
 *  2. Run the HTTP long-poll bridge that carries commands to the Web page half.
 *
 * The page half drives the JupyterLab page inside the right-Sidebar browser
 * guest: it reads the live DOM, edits CodeMirror sources, and uses native guest
 * input for commands that JupyterLab only accepts from a trusted event.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Plugin identity used by the bundle patch row. */
export const name = 'dsh-jupyter-lab-agent'

/** Version reported by diagnostics; keep in sync with package.json. */
export const PLUGIN_VERSION = '0.6.4'

/** Services that must exist before this plugin mounts. */
export const inject = ['webServer', 'connection', 'tools']

/** Routes the page half talks to. */
const ROUTES = {
  poll: '/plugin/jupyter-lab-agent/poll',
  result: '/plugin/jupyter-lab-agent/result',
  report: '/plugin/jupyter-lab-agent/report',
}

/** How long one poll request is held open while no command is pending. */
const POLL_HOLD_MS = 15_000
/** Default budget for one tool call. */
const RESULT_TIMEOUT_MS = 45_000
/** Budget for reading a whole notebook or running one cell. */
const READ_TIMEOUT_MS = 90_000
/** Budget for running several cells or restarting a kernel. */
const RUN_TIMEOUT_MS = 300_000
/** How long a tool call waits for a connected page when none is parked. */
const CLIENT_WAIT_MS = 5_000
/** A page whose last poll is older than this is treated as disconnected. */
const CLIENT_STALE_MS = 120_000
/** Upper bound for one bridge request body. */
const MAX_BODY_BYTES = 8 * 1024 * 1024

/** Actions of the `jupyter` tool. */
const ACTIONS = ['status', 'cells', 'read', 'outputs', 'edit', 'insert', 'append', 'delete', 'run', 'wait', 'kernel', 'save', 'focus', 'open', 'diagnose']

/** Actions that address exactly one cell by index (delete accepts a list too). */
const CELL_ACTIONS = new Set(['read', 'outputs', 'edit', 'focus'])

/** Actions that run code and therefore get the long budget. */
const SLOW_ACTIONS = new Set(['run', 'wait'])

/** The workflow instructions shipped beside the plugin. */
const WORKFLOW_FILE = fileURLToPath(new URL('./PROMPT.md', import.meta.url))
/** Optional per-profile override file name, placed in DSH_PROFILE_DIR. */
const WORKFLOW_OVERRIDE_FILE = 'jupyter-lab-agent-prompt.md'
/** Upper bound for the contributed workflow section. */
const MAX_WORKFLOW_CHARS = 12_000

/**
 * Fallback used when neither the shipped nor the profile file exists.
 * Keep the important rules in sync with PROMPT.md.
 */
const DEFAULT_WORKFLOW = `When the user is working with the JupyterLab notebook in the right sidebar, treat the notebook as the work surface:
- Put test, inspection, and analysis code in notebook cells and run it with the jupyter tool. Do not create temporary .py scripts in the workspace for a quick test; write a file only when the user asks for a reusable module, a CLI, or a deliverable.
- Prefer editing or inserting a cell over writing a script, and read the result from the cell outputs. Keep cells small and rerunnable.
- For plots, display them inline in the notebook (return the figure, call plt.show(), or display(fig)). Do not save PNG/SVG/PDF files unless the user explicitly asks for an exported file; the notebook already shows the image.
- A large-data cell can run for minutes. While the kernel is Busy, use jupyter wait and do not run, insert, delete, or edit the running cell.
- Use jupyter, not sidebar_page, to operate notebook cells.`

/** Last successfully read workflow file, cached by path and mtime. */
let workflowCache = { path: '', mtimeMs: 0, text: '' }

/**
 * Read one workflow file with a small mtime cache.
 * @param path - absolute file path.
 * @returns the file text, or undefined when the file is absent or unreadable.
 */
function readWorkflowFile(path) {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return undefined
    if (workflowCache.path === path && workflowCache.mtimeMs === stat.mtimeMs) return workflowCache.text
    const text = readFileSync(path, 'utf8')
    workflowCache = { path, mtimeMs: stat.mtimeMs, text }
    return text
  } catch {
    return undefined
  }
}

/**
 * Read the active workflow instructions.
 *
 * A profile-level `jupyter-lab-agent-prompt.md` wins over the shipped
 * `PROMPT.md`. Both are plain Markdown and are read on each assembly, so edits
 * apply on the next turn without a restart. An empty file disables the section.
 * @returns prompt text, or an empty string when the user cleared it.
 */
export function readInstructions() {
  const candidates = []
  let profileDir = process.env.DSH_PROFILE_DIR
  if ((typeof profileDir !== 'string' || profileDir === '') && typeof process.env.DSH_HOME === 'string' && typeof process.env.DSH_PROFILE === 'string') {
    profileDir = join(process.env.DSH_HOME, 'profiles', process.env.DSH_PROFILE)
  }
  if (typeof profileDir === 'string' && profileDir !== '') candidates.push(join(profileDir, WORKFLOW_OVERRIDE_FILE))
  candidates.push(WORKFLOW_FILE)
  for (const path of candidates) {
    const text = readWorkflowFile(path)
    if (text === undefined) continue
    const trimmed = text.trim()
    if (trimmed === '') return ''
    return trimmed.length > MAX_WORKFLOW_CHARS
      ? `${trimmed.slice(0, MAX_WORKFLOW_CHARS)}\n… (workflow instructions truncated at ${MAX_WORKFLOW_CHARS} characters)`
      : trimmed
  }
  return DEFAULT_WORKFLOW
}

/**
 * Write one JSON response unless the peer already went away.
 * @param res - Node response owned by the route handler.
 * @param status - HTTP status code.
 * @param payload - JSON-serializable body.
 */
function writeJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Read a bounded request body as UTF-8 text.
 * @param req - Node request.
 * @param limit - maximum accepted byte count.
 * @returns the decoded body.
 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body is too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}

/**
 * Build the error a cancellation raises from a tool call.
 * @param reason - abort reason when the caller supplied one.
 * @returns an Error carrying the usual aborted message.
 */
function abortError(reason) {
  const error = new Error('the tool call was aborted')
  error.name = 'AbortError'
  if (reason !== undefined) error.cause = reason
  return error
}

/**
 * Sleep that also settles when the caller aborts.
 * @param ms - milliseconds to wait.
 * @param signal - optional caller signal.
 */
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => {
      finish()
      resolve()
    }, ms)
    const onAbort = () => {
      finish()
      reject(abortError(signal.reason))
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        finish()
        reject(abortError(signal.reason))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/** One parked poll request waiting for commands. */
class PollWaiter {
  /**
   * @param clientId - page instance that parked the request.
   * @param session - session the page currently shows ('' when none).
   * @param respond - writes the command list to the parked response.
   */
  constructor(clientId, session, respond) {
    this.clientId = clientId
    this.session = session
    this.respond = respond
    this.timer = undefined
    this.answered = false
  }

  /**
   * Answer exactly once.
   * @param commands - commands delivered to this poll.
   * @param cancelled - command ids the page should abort.
   */
  answer(commands, cancelled = []) {
    if (this.answered) return
    this.answered = true
    clearTimeout(this.timer)
    this.respond(commands, cancelled)
  }
}

/**
 * Cross-page command bridge.
 *
 * One process-wide instance owns parked polls, the command queue, and pending
 * tool calls. Multiple pages are supported best-effort: a command is handed to
 * a page showing the calling session when one is parked, otherwise to the first
 * parked page.
 */
class Bridge {
  /** @param ctx - host plugin context carrying webServer and connection. */
  constructor(ctx) {
    this.ctx = ctx
    /** @type {Map<string, PollWaiter>} parked polls by page instance id */
    this.waiters = new Map()
    /** @type {Array<object>} commands waiting for a poll */
    this.queue = []
    /** @type {Map<string, { settle: (result: object) => void }>} in-flight tool calls */
    this.pending = new Map()
    /** @type {number} time of the most recent poll request */
    this.lastPollAt = 0
    /** @type {object | null} last `started` report from a page */
    this.lastHello = null
    /** @type {string | null} last browser-half error report */
    this.lastError = null
    /** @type {string | null} last diagnostics report sent by the page half */
    this.lastDiagnostic = null
    /** @type {number} when the diagnostics report arrived */
    this.lastDiagnosticAt = 0
    /** Whether the page should abort a command it is running or has queued. */
    this.cancelIds = new Set()
    this.disposed = false
  }

  /** Whether a page is currently parked on a poll. */
  get connected() {
    return this.waiters.size > 0
  }

  /**
   * Register the three bridge routes.
   * @returns a disposer removing them.
   */
  registerRoutes() {
    // DSH 0.3 gives every named route an admission policy that defaults to
    // `required` (a live Peer), which a plugin bridge poll cannot present; the
    // older releases ignore the extra `auth` field. The source checks in
    // `connection` still apply to anonymous routes, and `fence()` keeps its own.
    const route = (path, handler) => ({ kind: 'exact', path, auth: 'anonymous', handler })
    const disposers = [
      this.ctx.webServer.register(route(ROUTES.poll, (req, res) => this.handlePoll(req, res))),
      this.ctx.webServer.register(route(ROUTES.result, (req, res) => this.handleResult(req, res))),
      this.ctx.webServer.register(route(ROUTES.report, (req, res) => this.handleReport(req, res))),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }

  /**
   * Admit or refuse one browser request.
   *
   * DSH 0.3 moved the request-source policy into the route admission event and
   * removed `connection.requestRejection`; these routes are declared
   * `auth: 'anonymous'`, so this check is only kept for older releases that
   * still require it in the handler.
   * @param req - Node request.
   * @returns true when the request may be served.
   */
  fence(req) {
    const connection = this.ctx.connection
    if (connection === undefined || typeof connection.requestRejection !== 'function') return true
    try {
      return connection.requestRejection(req) === undefined
    } catch {
      return false
    }
  }

  /**
   * `GET /poll`: hand over queued commands or park until one arrives.
   * @param req - Node request carrying `clientId` and the shown `session`.
   * @param res - Node response.
   */
  handlePoll(req, res) {
    if (!this.fence(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' })
    if (req.method !== 'GET') return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    if (this.disposed) return writeJson(res, 503, { ok: false, error: 'plugin disposed' })
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const clientId = (url.searchParams.get('clientId') ?? '').trim()
    if (clientId === '') return writeJson(res, 400, { ok: false, error: 'clientId is required' })
    const session = url.searchParams.get('session') ?? ''
    this.lastPollAt = Date.now()

    const cancel = [...this.cancelIds]
    this.cancelIds.clear()
    const immediate = this.queue.splice(0, this.queue.length)
    if (immediate.length > 0 || cancel.length > 0) return writeJson(res, 200, { commands: immediate, ...(cancel.length > 0 ? { cancel } : {}) })

    const previous = this.waiters.get(clientId)
    if (previous !== undefined) {
      this.waiters.delete(clientId)
      previous.answer([])
    }
    const waiter = new PollWaiter(clientId, session, (commands, cancelled) => {
      writeJson(res, 200, { commands, ...(cancelled.length > 0 ? { cancel: cancelled } : {}) })
    })
    waiter.timer = setTimeout(() => {
      if (this.waiters.get(clientId) === waiter) this.waiters.delete(clientId)
      waiter.answer([])
    }, POLL_HOLD_MS)
    this.waiters.set(clientId, waiter)
    if (this.cancelIds.size > 0) {
      const cancelled = [...this.cancelIds]
      this.cancelIds.clear()
      this.waiters.delete(clientId)
      waiter.answer([], cancelled)
    }
    res.on('close', () => {
      if (this.waiters.get(clientId) === waiter) this.waiters.delete(clientId)
    })
  }

  /**
   * `POST /result`: settle one in-flight tool call.
   * @param req - Node request carrying `{ id, ok, value?, error? }`.
   * @param res - Node response.
   */
  async handleResult(req, res) {
    if (!this.fence(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' })
    if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    let body
    try {
      body = JSON.parse(await readBody(req, MAX_BODY_BYTES))
    } catch (error) {
      return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : 'invalid body' })
    }
    if (body === null || typeof body !== 'object') return writeJson(res, 400, { ok: false, error: 'invalid body' })
    const id = typeof body.id === 'string' ? body.id : ''
    const pending = this.pending.get(id)
    if (pending === undefined) return writeJson(res, 200, { ok: false, error: 'unknown command' })
    this.pending.delete(id)
    pending.settle({
      ok: body.ok === true,
      value: body.value,
      error: typeof body.error === 'string' && body.error !== '' ? body.error : undefined,
    })
    return writeJson(res, 200, { ok: true })
  }

  /**
   * `POST /report`: record a browser-half lifecycle report for diagnostics.
   * @param req - Node request carrying `{ status, mounted?, carrier?, href?, error? }`.
   * @param res - Node response.
   */
  async handleReport(req, res) {
    if (!this.fence(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' })
    if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    let body
    try {
      body = JSON.parse(await readBody(req, MAX_BODY_BYTES))
    } catch (error) {
      return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : 'invalid body' })
    }
    if (body === null || typeof body !== 'object') return writeJson(res, 400, { ok: false, error: 'invalid body' })
    if (body.status === 'started') {
      this.lastHello = {
        reportedAt: Date.now(),
        mounted: typeof body.mounted === 'string' ? body.mounted : '',
        carrier: typeof body.carrier === 'string' ? body.carrier : '',
        href: typeof body.href === 'string' ? body.href : '',
      }
      this.lastError = null
    } else if (typeof body.error === 'string' && body.error !== '') {
      this.lastError = body.error
    }
    // A diagnostics report: surface the page's own view of a failure instead of
    // asking the user to find DevTools.
    if (typeof body.diagnostic === 'string' && body.diagnostic !== '') {
      this.lastDiagnostic = body.diagnostic
      this.lastDiagnosticAt = Date.now()
    }
    return writeJson(res, 200, { ok: true })
  }

  /**
   * Describe why no page half answered.
   * @returns the failure text handed to the model.
   */
  noClientMessage() {
    const detail = this.lastError !== null
      ? ` Last page-half error: ${this.lastError}`
      : this.lastHello === null
        ? ' The plugin\'s page half never reported in; check Settings > Plugins for a client-side load failure, then reload the Harness page.'
        : ` Last page-half report: carrier=${this.lastHello.carrier || 'unknown'}, mounted=${this.lastHello.mounted === '' ? 'none' : this.lastHello.mounted}, page=${this.lastHello.href}.`
    const diagnostic = this.lastDiagnostic !== null && Date.now() - this.lastDiagnosticAt < 10 * 60_000
      ? ` Page diagnostics: ${this.lastDiagnostic}`
      : ''
    return `The Harness Web page is not connected to the JupyterLab bridge. Open or reload the Harness page in this profile and retry.${detail}${diagnostic}`
  }

  /**
   * Wait until some page is parked on a poll.
   * @param signal - caller cancellation.
   */
  async ensureClient(signal) {
    if (this.connected) return
    if (Date.now() - this.lastPollAt > CLIENT_STALE_MS) throw new Error(this.noClientMessage())
    const deadline = Date.now() + CLIENT_WAIT_MS
    while (!this.connected && Date.now() < deadline) await delay(50, signal)
    if (!this.connected) throw new Error(this.noClientMessage())
  }

  /**
   * Deliver one command to a parked poll, or queue it for the next one.
   * @param entry - command frame including its id.
   * @param sessionId - session the page should show.
   */
  deliver(entry, sessionId) {
    const parked = [...this.waiters.values()]
    const preferred = parked.find((waiter) => waiter.session === sessionId) ?? parked[0]
    if (preferred !== undefined) {
      this.waiters.delete(preferred.clientId)
      preferred.answer([entry])
      return
    }
    this.queue.push(entry)
  }

  /**
   * Ask the page to abort the command it is currently running.
   * Answers a parked poll immediately so the page sees it while busy.
   */
  requestCancel(id) {
    if (typeof id === 'string' && id !== '') this.cancelIds.add(id)
    for (const [clientId, waiter] of [...this.waiters]) {
      this.waiters.delete(clientId)
      waiter.answer([], [...this.cancelIds])
      this.cancelIds.clear()
    }
  }

  /**
   * Send one command to the page half and await its answer.
   * @param command - command fields without id.
   * @param signal - caller cancellation.
   * @param resultTimeoutMs - budget for the page to answer.
   * @returns `{ ok, value?, error? }` from the page.
   */
  async dispatch(command, signal, resultTimeoutMs = RESULT_TIMEOUT_MS) {
    await this.ensureClient(signal)
    const id = randomUUID()
    const entry = { id, ...command }
    return await new Promise((resolve, reject) => {
      const settle = (result) => {
        clearTimeout(timer)
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const fail = (error) => {
        clearTimeout(timer)
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
        const queuedIndex = this.queue.indexOf(entry)
        if (queuedIndex !== -1) this.queue.splice(queuedIndex, 1)
        reject(error)
      }
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          this.requestCancel(id)
          fail(new Error(`The Harness Web page did not answer within ${Math.round(resultTimeoutMs / 1000)}s; retry once the page is focused.`))
        }
      }, resultTimeoutMs)
      const onAbort = () => {
        if (this.pending.delete(id)) {
          this.requestCancel(id)
          fail(abortError(signal?.reason))
        }
      }
      if (signal !== undefined) {
        if (signal.aborted) {
          fail(abortError(signal.reason))
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(id, { settle })
      this.deliver(entry, command.sessionId)
    })
  }

  /** Drop parked polls, queued commands and in-flight calls (plugin unload). */
  dispose() {
    this.disposed = true
    for (const waiter of this.waiters.values()) waiter.answer([])
    this.waiters.clear()
    this.queue = []
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      pending.settle({ ok: false, error: 'the JupyterLab bridge plugin was unloaded' })
    }
  }
}

// ---------------------------------------------------------------------------
// Tool schema
// ---------------------------------------------------------------------------

/** Parameter JSON Schema of `jupyter`. */
const PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description: 'status | cells | read | outputs | edit | insert | append | delete | run | wait | kernel | save | focus | open | diagnose.',
    },
    index: {
      type: 'number',
      description: 'Cell index for read/outputs/edit/delete/run/wait/focus. For insert it is the optional position; omit it (or use append) to add at the end. Do not insert at the active cell where the user is working unless they ask.',
    },
    indices: {
      type: 'array',
      items: { type: 'number' },
      description: 'run/delete: the cells to execute or remove. Run executes them in order; delete removes them from the bottom up so lower indices stay valid.',
    },
    all: {
      type: 'boolean',
      description: 'run only: execute every cell in order.',
    },
    source: {
      type: 'string',
      description: 'edit: the complete new cell source. insert: the new cell source (default empty).',
    },
    cellType: {
      type: 'string',
      enum: ['code', 'markdown', 'raw'],
      description: 'insert only: the new cell type (default code).',
    },
    run: {
      type: 'boolean',
      description: 'edit/insert only: execute the cell after changing it and return its outputs.',
    },
    save: {
      type: 'boolean',
      description: 'edit/insert/append/delete/run only: save the notebook after the change (default false).',
    },
    includeOutputs: {
      type: 'boolean',
      description: 'cells only: include each cell\'s full output records as well as the short preview (default false; large notebooks stay fast this way).',
    },
    includeImages: {
      type: 'boolean',
      description: 'read/outputs/run/wait and edit/insert/append with run: return image outputs as attachments (default false).',
    },
    maxChars: {
      type: 'number',
      description: 'Per-source and per-output character cap (default 20000, at most 100000). Error output keeps the end of the traceback, where the exception line is.',
    },
    sourceMode: {
      type: 'string',
      enum: ['auto', 'live', 'saved'],
      description: 'cells/read/outputs only: auto (default; saved file when the notebook is clean, live DOM when it has unsaved changes), live (read the rendered cells; may scroll), or saved (read the last saved .ipynb without scrolling; marked stale if the notebook is dirty).',
    },
    timeoutMs: {
      type: 'number',
      description: 'run/wait/edit+run/insert+run only: how long to wait for the kernel before returning (default 180000, wait default 120000, at most 280000).',
    },
    command: {
      type: 'string',
      enum: ['status', 'interrupt', 'restart'],
      description: 'kernel only: read the kernel status, interrupt the running execution, or restart the kernel.',
    },
    tabId: {
      type: 'string',
      description: 'Sidebar browser tab holding JupyterLab. Omit to use the first JupyterLab tab in this conversation.',
    },
    url: {
      type: 'string',
      description: 'open only: the JupyterLab HTTP(S) address to open in the sidebar browser.',
    },
  },
  required: ['action'],
}

/** Output JSON Schema of `jupyter`. */
const OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    action: { type: 'string' },
    sessionId: { type: 'string' },
    tabId: { type: 'string' },
    pageConnected: { type: 'boolean' },
    notebook: { type: 'object', additionalProperties: true },
    kernel: { type: 'object', additionalProperties: true },
    cells: { type: 'array', items: { type: 'object', additionalProperties: true } },
    cell: { type: 'object', additionalProperties: true },
    results: { type: 'array', items: { type: 'object', additionalProperties: true } },
    note: { type: 'string' },
  },
  required: ['action'],
}

/** Tool description shown to the model. */
const DESCRIPTION = [
  'Read and change the JupyterLab notebook that is open in the DSH right Sidebar, in the live document and its running kernel. Use this tool, not generic page tools, to operate notebook cells.',
  'Actions: status (attach state), cells (list every cell with a source preview and output summary), read (one cell source and outputs), outputs (one cell outputs), edit (replace a cell source), insert (create a cell at a position), append (add a cell at the end), delete, run (execute cells and wait for results), wait (block until the kernel is idle and return the finished cell), kernel (status/interrupt/restart), save, focus (reveal and select a cell), open (open a JupyterLab URL in the sidebar), diagnose.',
  'Cell indices are zero-based in notebook order. For new analysis, use append (or insert without index) so the new cell goes at the end; do not insert at the active cell where the user is inspecting or editing unless the user asks. status reports the active cell and the last cell.',
  'edit and insert change the document the user is looking at, so their changes appear immediately; run executes in the notebook kernel and returns the captured outputs. Read status first when unsure whether a JupyterLab page is attached.',
  'A large-data cell may run for minutes. run waits up to its timeoutMs (default 180000) and every result reports the kernel status. When a run returns status "running", the kernel is still busy: call action "wait" (optionally with index) until it reports idle, then read the outputs. Do not run, insert, append, or delete while the kernel is Busy; those actions are rejected with [kernel-busy]. Editing a different, non-running cell is allowed.',
  'Long outputs are capped per output by maxChars; an error output keeps the end of its traceback, so the exception line is not lost.',
  'Reads use auto mode by default: the saved notebook file when the notebook is clean (fast, no scrolling), and the live rendered cells when it has unsaved changes (accurate, may briefly scroll). Pass sourceMode "saved" or "live" to force one. Actions that run code or change cells wait up to 2.5 seconds for the user to pause instead of failing.',
].join(' ')

// ---------------------------------------------------------------------------
// Argument and value helpers
// ---------------------------------------------------------------------------

/**
 * Read a required non-negative integer.
 * @param value - raw argument.
 * @param name - argument name for the error.
 * @param max - upper bound.
 * @returns the integer.
 */
function requireIndex(value, name, max = 100_000) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`"${name}" must be a non-negative integer (received ${JSON.stringify(value)})`)
  }
  return value
}

/**
 * Read an optional bounded number.
 * @param value - raw argument.
 * @param name - argument name.
 * @param min - lower bound.
 * @param max - upper bound.
 * @param fallback - value used when absent.
 * @returns the bounded number.
 */
function boundedNumber(value, name, min, max, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`"${name}" must be a number between ${min} and ${max}`)
  }
  return Math.round(value)
}

/**
 * Throw the page half's failure as a tool error.
 * @param result - bridge result.
 * @param fallback - message used when the page half gave no reason.
 * @returns never.
 */
function throwPageFailure(result, fallback) {
  throw new Error(result.error ?? fallback)
}

/** @param text - arbitrary text. @returns the text truncated to a safe preview. */
function preview(text, limit = 160) {
  const value = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

/**
 * Turn base64 image outputs into attachment records the model can see.
 * @param ctx - host plugin context.
 * @param value - tool value from the page half.
 * @returns the same value with image strings replaced where possible.
 */
async function decorateImages(ctx, value) {
  if (value === null || typeof value !== 'object') return value
  const buckets = []
  if (value.cell !== null && typeof value.cell === 'object' && Array.isArray(value.cell.outputs)) buckets.push(value.cell.outputs)
  if (Array.isArray(value.outputs)) buckets.push(value.outputs)
  if (Array.isArray(value.results)) {
    for (const result of value.results) {
      if (result !== null && typeof result === 'object' && Array.isArray(result.outputs)) buckets.push(result.outputs)
    }
  }
  const images = []
  for (const bucket of buckets) {
    for (const output of bucket) {
      if (output === null || typeof output !== 'object' || typeof output.image !== 'string') continue
      images.push(output)
    }
  }
  if (images.length === 0) return value
  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    for (const output of images) {
      delete output.image
      output.text = '[image output; the attachment service is unavailable in this profile]'
    }
    return value
  }
  let saved = 0
  for (const output of images) {
    if (saved >= 4) {
      delete output.image
      output.text = '[image output omitted; at most 4 images are returned per call]'
      continue
    }
    const base64 = output.image
    if (base64.length > 16_000_000) {
      delete output.image
      output.text = '[image output omitted; the encoded image is too large]'
      continue
    }
    try {
      const ref = await attachments.saveImage({
        data: Buffer.from(base64, 'base64'),
        mediaType: typeof output.mediaType === 'string' ? output.mediaType : 'image/png',
        name: `jupyter-output-${saved + 1}.png`,
      })
      output.image = {
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
      }
      saved += 1
    } catch (error) {
      delete output.image
      output.text = `[image output could not be stored: ${error instanceof Error ? error.message : String(error)}]`
    }
  }
  return value
}

/**
 * Render one cell's output list as short lines.
 * @param outputs - output records from the page.
 * @param limit - per-output character cap.
 * @returns printable lines.
 */
function renderOutputs(outputs, limit = 20_000) {
  if (!Array.isArray(outputs) || outputs.length === 0) return ['(no output)']
  const lines = []
  for (const output of outputs) {
    if (output === null || typeof output !== 'object') continue
    if (typeof output.image === 'string' || (output.image !== null && typeof output.image === 'object')) {
      const size = output.image !== null && typeof output.image === 'object' ? ` ${output.image.width ?? '?'}x${output.image.height ?? '?'}` : ''
      lines.push(`[image ${output.mediaType ?? 'image/png'}${size}]`)
      continue
    }
    const text = typeof output.text === 'string' ? output.text.trim() : ''
    if (text === '') continue
    const body = text.length <= limit
      ? text
      : output.error === true
        ? `… (${text.length - limit} leading characters omitted; the end of this error follows)\n${text.slice(-limit)}`
        : `${text.slice(0, limit)}\n… (${text.length - limit} more characters)`
    lines.push(`${output.error === true ? 'error' : output.mime ?? 'output'}: ${body}`)
  }
  return lines.length === 0 ? ['(no output)'] : lines
}

/**
 * Render the tool value as model-facing text.
 * @param _args - model arguments.
 * @param value - tool value.
 * @returns content blocks.
 */
function renderJupyter(args, value) {
  const result = value ?? {}
  const requested = args !== null && typeof args === 'object' && typeof args.maxChars === 'number' ? args.maxChars : 20_000
  const outputLimit = Math.max(1_000, Math.min(100_000, Math.round(requested)))
  const lines = []
  const notebook = result.notebook
  const kernel = result.kernel
  if (result.action === 'status') {
    lines.push(result.attached === true
      ? `JupyterLab attached${notebook?.name ? `: ${notebook.name}` : ''}${notebook?.path ? ` (${notebook.path})` : ''}.`
      : 'No JupyterLab notebook is attached in this conversation\'s right sidebar.')
    if (notebook) {
      const extra = []
      if (typeof notebook.activeCellIndex === 'number') extra.push(`active cell ${notebook.activeCellIndex}`)
      if (typeof notebook.lastCellIndex === 'number') extra.push(`last cell ${notebook.lastCellIndex}`)
      lines.push(`Cells: ${notebook.cellCount ?? 'unknown'}${notebook.dirty === true ? ' (unsaved changes)' : ''}${extra.length > 0 ? `; ${extra.join(', ')}` : ''}; mode: ${notebook.mode ?? 'unknown'}.`)
    }
    if (kernel) {
      lines.push(`Kernel: ${kernel.name ?? 'unknown'} (${kernel.status ?? 'unknown'}).`)
      const running = Array.isArray(notebook?.runningCells) ? notebook.runningCells : []
      if (running.length > 0 || kernel.status === 'Busy') {
        lines.push(`Busy now: cell(s) ${running.length > 0 ? running.join(', ') : 'unknown'} still executing. Wait for idle before running, inserting or deleting.`)
      }
    }
  } else if (result.action === 'cells') {
    const cells = Array.isArray(result.cells) ? result.cells : []
    lines.push(`${cells.length} cell(s) in ${notebook?.name ?? 'the notebook'}.`)
    for (const cell of cells) {
      const source = preview(cell.source, 120)
      const count = cell.executionCount === null || cell.executionCount === undefined ? '' : ` exec=${cell.executionCount}`
      const output = typeof cell.outputPreview === 'string' && cell.outputPreview !== '' ? ` | out: ${preview(cell.outputPreview, 80)}` : ''
      lines.push(`[${cell.index}] ${cell.cellType}${count}${cell.active === true ? ' active' : ''}${cell.index === notebook?.lastCellIndex ? ' last' : ''}: ${source === '' ? '(empty)' : source}${output}`)
    }
    if (result.stale === true) {
      const live = typeof result.liveCellCount === 'number' ? ` (saved ${cells.length}, live ${result.liveCellCount})` : ''
      lines.push(`The notebook has unsaved changes; this list is the last saved content${live}. Use read on a visible cell for live text.`)
    }
    if (result.truncated === true) lines.push('Only part of the notebook was read before the budget; read specific cells or save the notebook and retry.')
    if (result.source === 'live' && typeof result.fallbackError === 'string' && result.fallbackError !== '') lines.push(`The saved notebook could not be read (${result.fallbackError}); this list came from the rendered view.`)
  } else if (result.action === 'read' || result.action === 'outputs') {
    const cell = result.cell
    if (cell) {
      lines.push(`[${cell.index}] ${cell.cellType}${cell.executionCount === null || cell.executionCount === undefined ? '' : ` exec=${cell.executionCount}`}${cell.active === true ? ' (active)' : ''}`)
      if (result.action === 'read') lines.push('Source:', typeof cell.source === 'string' && cell.source !== '' ? cell.source : '(empty)')
      lines.push('Outputs:', ...renderOutputs(cell.outputs, outputLimit))
    }
    if (result.stale === true) lines.push('The cell is offscreen and the notebook has unsaved changes; this text is the last saved content.')
    else if (result.source === 'saved') lines.push('The cell is offscreen; this text comes from the saved notebook file.')
  } else if (result.action === 'run') {
    const results = Array.isArray(result.results) ? result.results : []
    lines.push(`Executed ${results.length} cell(s) in ${notebook?.name ?? 'the notebook'}.`)
    let stillRunning = false
    for (const item of results) {
      const status = item.timedOut === true || item.status === 'running' ? 'still running (kernel busy)' : item.status ?? 'done'
      if (item.timedOut === true || item.status === 'running') stillRunning = true
      lines.push(`[${item.index}] ${status}${item.executionCount === null || item.executionCount === undefined ? '' : ` exec=${item.executionCount}`}`)
      for (const line of renderOutputs(item.outputs, outputLimit)) lines.push(`  ${line}`)
    }
    if (stillRunning) {
      lines.push('The kernel is still busy with the cell above. Call jupyter action "wait" (optionally with its index) until it reports idle, then read the outputs; do not run, insert or delete other cells meanwhile.')
    }
  } else if (result.action === 'wait') {
    const waited = Math.round((typeof result.waitedMs === 'number' ? result.waitedMs : 0) / 1000)
    lines.push(result.status === 'cancelled'
      ? `Wait cancelled after ${waited}s.`
      : result.status === 'idle' ? `Kernel idle after ${waited}s.` : `Kernel still busy after ${waited}s.`)
    if (kernel) lines.push(`Kernel: ${kernel.name ?? 'unknown'} (${kernel.status ?? 'unknown'}).`)
    if (result.cell) {
      lines.push(`[${result.cell.index}] ${result.cell.cellType}${result.cell.executionCount === null || result.cell.executionCount === undefined ? '' : ` exec=${result.cell.executionCount}`}`)
      lines.push('Outputs:', ...renderOutputs(result.cell.outputs, outputLimit))
    }
    if (result.status === 'cancelled') {
      lines.push('The command was cancelled; poll status before starting new work.')
    } else if (result.status !== 'idle') {
      lines.push('Still busy: call "wait" again, or stop the execution with kernel interrupt.')
    }
  } else if (result.action === 'edit' || result.action === 'insert' || result.action === 'append' || result.action === 'delete' || result.action === 'focus' || result.action === 'save') {
    lines.push(typeof result.message === 'string' && result.message !== '' ? result.message : `${result.action} completed.`)
    if (result.cell) {
      lines.push(`[${result.cell.index}] ${result.cell.cellType}${result.cell.executionCount === null || result.cell.executionCount === undefined ? '' : ` exec=${result.cell.executionCount}`}: ${preview(result.cell.source, 160)}`)
    }
    if (Array.isArray(result.outputs) && result.outputs.length > 0) lines.push(...renderOutputs(result.outputs, outputLimit))
  } else if (result.action === 'kernel') {
    lines.push(`Kernel ${kernel?.name ?? ''}: ${kernel?.status ?? 'unknown'}.`)
    if (typeof result.message === 'string' && result.message !== '') lines.push(result.message)
  } else if (result.action === 'open') {
    lines.push(typeof result.message === 'string' ? result.message : 'Opened JupyterLab in the sidebar.')
  } else if (result.action === 'diagnose') {
    lines.push('JupyterLab capability report:')
    lines.push(JSON.stringify(result.diagnose ?? {}, null, 2))
  } else {
    lines.push(JSON.stringify(result, null, 2))
  }
  if (typeof result.note === 'string' && result.note !== '') lines.push(result.note)
  const images = []
  const seenImages = new Set()
  const buckets = []
  if (result.cell !== null && typeof result.cell === 'object' && Array.isArray(result.cell.outputs)) buckets.push(result.cell.outputs)
  if (Array.isArray(result.outputs)) buckets.push(result.outputs)
  if (Array.isArray(result.results)) {
    for (const item of result.results) {
      if (item !== null && typeof item === 'object' && Array.isArray(item.outputs)) buckets.push(item.outputs)
    }
  }
  for (const bucket of buckets) {
    for (const output of bucket) {
      if (output !== null && typeof output === 'object' && output.image !== null && typeof output.image === 'object' && typeof output.image.attachmentId === 'string' && !seenImages.has(output.image.attachmentId)) {
        seenImages.add(output.image.attachmentId)
        images.push({ type: 'image', attachment: output.image })
      }
    }
  }
  return [{ type: 'text', text: lines.join('\n') }, ...images]
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

/**
 * Register the `jupyter` tool.
 * @param ctx - host plugin context.
 * @param bridge - running bridge.
 * @returns a disposer unregistering the tool.
 */
function registerTool(ctx, bridge) {
  return ctx.tools.register({
    name: 'jupyter',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    timeoutMs: 330_000,
    output: { schema: OUTPUT, render: renderJupyter },
    async execute(rawArgs, exec) {
      exec.signal?.throwIfAborted?.()
      if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
        throw new Error('jupyter requires an object of arguments')
      }
      const action = rawArgs.action
      if (typeof action !== 'string' || !ACTIONS.includes(action)) {
        throw new Error(`jupyter action must be one of: ${ACTIONS.join(', ')}`)
      }
      const sessionId = typeof exec.agent?.session?.id === 'string' ? exec.agent.session.id : ''

      if (action === 'status') {
        if (!bridge.connected && Date.now() - bridge.lastPollAt > CLIENT_STALE_MS) {
          return {
            action: 'status',
            ...(sessionId === '' ? {} : { sessionId }),
            pageConnected: false,
            note: bridge.noClientMessage(),
          }
        }
        const command = { action, sessionId }
        const result = await bridge.dispatch(command, exec.signal)
        if (result.ok !== true) throwPageFailure(result, 'the page half did not answer')
        return { ...(result.value ?? {}), action, pageConnected: true }
      }

      if (sessionId === '') throw new Error('jupyter requires an initiating agent session')
      const command = { action, sessionId }
      const tabId = typeof rawArgs.tabId === 'string' && rawArgs.tabId !== '' ? rawArgs.tabId : undefined
      if (tabId !== undefined) command.tabId = tabId

      if (CELL_ACTIONS.has(action)) {
        command.index = requireIndex(rawArgs.index, 'index')
      }
      if (action === 'edit') {
        if (typeof rawArgs.source !== 'string') throw new Error('edit requires "source" (a string; use an empty string to clear the cell)')
        command.source = rawArgs.source
        if (rawArgs.run === true) command.run = true
        if (rawArgs.save === true) command.save = true
        if (rawArgs.includeImages === true) command.includeImages = true
        if (rawArgs.run === true) command.timeoutMs = boundedNumber(rawArgs.timeoutMs, 'timeoutMs', 1000, 280_000, 180_000)
      }
      if (action === 'insert' || action === 'append') {
        const appendMode = action === 'append' || rawArgs.index === undefined
        if (appendMode) command.append = true
        else command.index = requireIndex(rawArgs.index, 'index')
        if (rawArgs.source !== undefined) {
          if (typeof rawArgs.source !== 'string') throw new Error('insert "source" must be a string')
          command.source = rawArgs.source
        }
        if (rawArgs.cellType !== undefined) {
          if (!['code', 'markdown', 'raw'].includes(rawArgs.cellType)) throw new Error('insert "cellType" must be code, markdown or raw')
          command.cellType = rawArgs.cellType
        }
        if (rawArgs.run === true) command.run = true
        if (rawArgs.save === true) command.save = true
        if (rawArgs.includeImages === true) command.includeImages = true
        if (rawArgs.run === true) command.timeoutMs = boundedNumber(rawArgs.timeoutMs, 'timeoutMs', 1000, 280_000, 180_000)
      }
      if (action === 'delete') {
        if (rawArgs.indices !== undefined) {
          if (!Array.isArray(rawArgs.indices) || rawArgs.indices.length === 0) throw new Error('delete "indices" must be a non-empty array')
          if (rawArgs.indices.length > 50) throw new Error('delete accepts at most 50 cells at once')
          command.indices = rawArgs.indices.map((value) => requireIndex(value, 'indices[]'))
        } else {
          if (rawArgs.index === undefined) throw new Error('delete requires "index" or "indices"')
          command.index = requireIndex(rawArgs.index, 'index')
        }
        if (rawArgs.save === true) command.save = true
      }
      if (action === 'run') {
        if (rawArgs.all === true) {
          command.all = true
        } else if (rawArgs.indices !== undefined) {
          if (!Array.isArray(rawArgs.indices) || rawArgs.indices.length === 0) throw new Error('run "indices" must be a non-empty array')
          if (rawArgs.indices.length > 100) throw new Error('run accepts at most 100 cells at once')
          command.indices = rawArgs.indices.map((value) => requireIndex(value, 'indices[]'))
        } else {
          command.index = requireIndex(rawArgs.index, 'index')
        }
        command.timeoutMs = boundedNumber(rawArgs.timeoutMs, 'timeoutMs', 1000, 280_000, 180_000)
        if (rawArgs.save === true) command.save = true
      }
      if (action === 'wait') {
        if (rawArgs.index !== undefined) command.index = requireIndex(rawArgs.index, 'index')
        command.timeoutMs = boundedNumber(rawArgs.timeoutMs, 'timeoutMs', 1000, 280_000, 120_000)
        if (rawArgs.includeImages === true) command.includeImages = true
      }
      if (action === 'kernel') {
        const kernelCommand = rawArgs.command
        if (!['status', 'interrupt', 'restart'].includes(kernelCommand)) {
          throw new Error('kernel requires "command" of status, interrupt or restart')
        }
        command.command = kernelCommand
      }
      if (action === 'open') {
        if (typeof rawArgs.url !== 'string' || rawArgs.url.trim() === '') throw new Error('open requires "url"')
        let parsed
        try {
          parsed = new URL(rawArgs.url)
        } catch {
          throw new Error('open "url" must be an absolute HTTP(S) address')
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('open "url" must be an HTTP(S) address')
        command.url = parsed.toString()
      }
      if (action === 'save' || action === 'diagnose') {
        // no extra arguments
      }
      if (rawArgs.maxChars !== undefined) command.maxChars = boundedNumber(rawArgs.maxChars, 'maxChars', 200, 100_000, 20_000)
      if (action === 'cells') command.includeOutputs = rawArgs.includeOutputs === true
      if ((action === 'read' || action === 'outputs' || action === 'run' || action === 'wait') && rawArgs.includeImages === true) command.includeImages = true
      if ((action === 'cells' || action === 'read' || action === 'outputs') && rawArgs.sourceMode !== undefined) {
        if (!['auto', 'live', 'saved'].includes(rawArgs.sourceMode)) throw new Error('"sourceMode" must be auto, live or saved')
        command.sourceMode = rawArgs.sourceMode
      }

      const resultTimeout = action === 'run' || action === 'wait' || ((action === 'edit' || action === 'insert' || action === 'append') && command.run === true)
        ? RUN_TIMEOUT_MS
        : action === 'cells' || action === 'read' || action === 'insert' || action === 'append' || action === 'edit' || action === 'delete' || action === 'save'
          ? READ_TIMEOUT_MS
          : RESULT_TIMEOUT_MS
      const result = await bridge.dispatch(command, exec.signal, resultTimeout)
      if (result.ok !== true) throwPageFailure(result, 'the JupyterLab page did not complete the command')
      return await decorateImages(ctx, result.value)
    },
  })
}

/**
 * Plugin body: mount the bridge routes, the tool, and teardown.
 * @param ctx - host plugin context.
 */
export function apply(ctx) {
  const bridge = new Bridge(ctx)
  ctx.effect(() => bridge.registerRoutes(), 'jupyter-lab-agent: bridge routes')
  ctx.effect(() => registerTool(ctx, bridge), 'jupyter-lab-agent: jupyter tool')
  ctx.effect(() => () => bridge.dispose(), 'jupyter-lab-agent: bridge lifetime')
  ctx.inject(['systemPrompt'], (scope) => {
    scope.effect(() => scope.systemPrompt.section({
      name: 'jupyter-lab-agent:waiting',
      order: 250,
      text: 'When a JupyterLab notebook is open in the right sidebar, use the jupyter tool for its cells instead of sidebar_page. For new analysis, append a cell at the end (jupyter action "append", or insert without index); do not insert at the active cell where the user is inspecting or editing unless they ask. status reports the active and last cell. Large-data cells can run for minutes: jupyter run waits for the result, and if it reports status "running", call jupyter action "wait" (optionally with the cell index) until the kernel is idle before running, inserting, deleting or editing. While the kernel is Busy those actions are rejected, which is intentional; do not retry them or poke the page.',
    }), 'jupyter-lab-agent: prompt section')
    scope.effect(() => scope.systemPrompt.section({
      name: 'jupyter-lab-agent:workflow',
      order: 251,
      interpolate: false,
      text: () => readInstructions(),
    }), 'jupyter-lab-agent: workflow prompt')
  })
}
