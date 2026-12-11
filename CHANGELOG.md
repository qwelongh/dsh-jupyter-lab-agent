# Changelog

## 0.4.1

- The page bridge keeps long-polling while a command runs, so `jupyter status` still answers during a long `run`/`wait` instead of reporting "not connected".
- Interrupting or timing out a tool call sends a per-command cancel id; the page aborts its `waitCell`/`waitIdle`/`cells`/`ensureCell` loops within about a second and drops the matching queued command. The bridge reconnects without reloading the Harness page.
- Poll, result and report requests have local deadlines, so one hung HTTP request cannot stall the bridge loop.
- A cancelled `run`/`wait` result is reported as `cancelled` instead of looking like a timeout.

## 0.4.0

- Live-first reads again: `cells`/`read` use the live rendered notebook when it has unsaved changes and only fall back to the saved file when the notebook is clean (or when `sourceMode` asks for it). A large notebook no longer hangs: the live path stops at a 45-second budget and reports `truncated`.
- New `append` action, and `insert` without `index` appends at the end. The tool guidance and preset prompt tell the agent to put new analysis at the end instead of inserting at the user's active/inspected cell.
- `status`/`cells` report the active cell and the last cell, and mark the last cell in the list.
- The `[user-editing]` hard block is gone: actions that steal focus wait up to 2.5 seconds for the user to pause, then proceed. Agent-driven input is marked and does not count as user activity.
- `cells`/`read`/`outputs` accept `sourceMode: auto | live | saved`.

## 0.3.3

- The `[user-editing]` guard now reacts to real input (keyboard, pointer, wheel, paste) within the last 1.5 seconds instead of a cell editor merely holding focus. Leaving the cursor in a cell no longer blocks the agent; agent-driven input is marked and does not count as user activity.

## 0.3.2

- The saved-notebook reader accepts nbformat text arrays for `text/plain`, `text/html`, `text/latex`, `application/json` and base64 image data, so outputs produced by other notebook tools still map correctly.

## 0.3.1

- `cells` reads the saved notebook through the Jupyter contents API, so it no longer scrolls the page, no longer hangs on large notebooks, and returns every cell. Unsaved changes mark the result `stale`; the DOM path remains a bounded fallback.
- `read`/`outputs` no longer move the view: a visible cell is read live, an offscreen cell is read from the saved file. The scrolling fallback is used only when the saved file cannot be read.
- Run/edit/insert/delete/save/focus/kernel refuse with `[user-editing]` while the user is typing in a cell, instead of stealing focus.
- The `cells` fallback stops at a 12-second budget and reports `truncated` instead of blocking.

## 0.3.0

- Add editable preset workflow instructions (`PROMPT.md`). The default asks the agent to run test code in notebook cells instead of writing scratch scripts, to display plots inline instead of saving image files, and to wait on long-running cells.
- A profile-level `jupyter-lab-agent-prompt.md` overrides the shipped prompt; edits apply on the next turn without restarting DSH. An empty override disables the workflow section.

## 0.2.0

- `run` waits up to 180 s by default and reports `status: running` when a cell is still executing.
- New `wait` action blocks until the kernel is idle and returns the finished cell's outputs.
- `run`, `insert`, `delete`, and editing the running cell are rejected with `[kernel-busy]` while the kernel is busy; reads, status, saving and editing other cells remain available.
- `run` with several cells stops at the first still-running cell instead of queueing the rest.
- `status` reports the busy kernel and the running cell indices.
- `cells` returns output previews by default instead of every cell's full output records.
- A prompt section tells agents to use the tool for notebook cells and to wait on long runs instead of poking the page.

## 0.1.1

- Long error outputs keep the end of the traceback, so the exception line is not lost.
- Default `maxChars` is 20000 and can be raised to 100000.
- Cell reads are scoped to the active notebook, so several open notebooks are not mixed.

## 0.1.0

- Initial release: `status`, `cells`, `read`, `outputs`, `edit`, `insert`, `delete`, `run`, `kernel`, `save`, `focus`, `open`, `diagnose`.
- Sidebar `JupyterLab` panel with notebook, kernel, and cell list.