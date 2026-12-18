# Changelog

## 0.6.4

- Removed the arrow-key walking machinery (nested guest calls, `walkBudget`, in-page request/resolve hooks) that could recurse and hang a command until the tool timeout. Cell rendering now relies on plain scrolling plus the settle pauses.
- The notebook scroll container is located by picking the element that actually scrolls, instead of assuming `.jp-WindowedPanel-outer` is the scrolling node. `diagnose` now reports the scroll geometry, rendered index range and panel list.
- `info()` reports the cell count from the rendered range; `status`, `insert`/`append`, `delete` and `run` use a new `tail` scan (scroll to the end until the rendered range stops growing) for the real end of the notebook.
- `delete` verifies each removal by comparing the real tail count before and after, so deleting a middle cell no longer reports "Deleted 0 cell(s)" or a stale `cellCount`.
- `read` restores the documented `sourceMode` behavior: a clean notebook in `auto` reads the saved file first, an offscreen cell falls back to the live view, and `saved`/`live` are strict.
- `insert`/`append` use the notebook toolbar's insert-below button and `delete` uses the cut-cell button; `save` uses the save button. Command-mode letter shortcuts (`b`, `d`, `s`) were unreliable from synthesized events (a key press could insert two cells or remove nothing).
- Printable key presses no longer send an extra character event; a command-mode shortcut is handled once.
- Active and selected cells are read inside the visible notebook panel only; a hidden stale panel's active-cell marker no longer reports active cell 0 for the visible notebook.
- `cells`/`read` forward `sourceMode` to the page, so `saved`, `live` and `auto` actually behave as documented.
- Every action that acts on a cell (insert anchor, delete, run, focus) now verifies the active cell index and command mode after selecting it; a failed click reports `[select-failed]` instead of acting on the previously active cell.
- `insert`/`append` and `delete` no longer retry blindly after an unconfirmed result: a timeout returns `[insert-unconfirmed]` or `[delete-unconfirmed]` with the before/after count and asks to check `status` first, preventing duplicate inserts or cutting a second cell.
- Inserted cells are verified to be the new empty cell before editing, and a rendering failure after a confirmed creation is reported as `[created-not-rendered]` instead of implying the insert failed.
- `delete` snapshots the target and its previous/next neighbours before cutting and checks them afterwards; a mismatch reports `[delete-wrong-cell]`, an unconfirmed result reports `[delete-ambiguous]`, and results/journal entries carry the fingerprints and `adjacentDuplicate` flag when identical neighbours make content identity ambiguous.
- Added a page-lifetime operation journal (last 50 mutating operations, latest 10 shown in `diagnose` under `recentOperations`) with operationId, target fingerprints, expected delta, actual counts and phase flags (created/rendered/edited/saved/executed).
- `saveAndVerify` cross-checks the saved file's cell count (Contents API) against the live document after a save; a mismatch reports `[save-verify-failed]`.
- Added a complete live-document `snapshot` (cell order, type, source fingerprint, execution count) with scan metadata (`startedAt`, `completedAt`, `reachedTail`, `observedIndices`, `hasIndexGap`, `complete`). Only visible/rendered cells are fingerprinted, so hidden windowed cells with empty editors cannot poison the snapshot; missing indices are filled explicitly before the scan is declared complete.
- `edit`, `insert`/`append`, `delete` and `run` now take pre/post snapshots and classify the result (`verified` / `ambiguous`), reporting `[snapshot-incomplete]`, `[insert-wrong-cell]`, `[edit-wrong-cell]` or `[delete-wrong-cell]` instead of silently accepting an unexpected document.
- `saveAndVerify` now compares the live snapshot with the saved-file snapshot returned by the Contents API, not only the cell count.

## 0.6.3

- Fix the notebook cell count used by insert/delete/run: it is the number of rows in the active windowed list, not the largest rendered index. Detached notebook copies are ignored when choosing the active panel, and diagnostics no longer duplicate toolbar commands.
- Insert retries recompute the anchor from the current count; append targets the current end. Render waits keep the target visible instead of restoring a scroll position that immediately unmounts it. Cell-type changes and source writes are verified before continuing.
- Delete compares each removal with the count immediately before that deletion, refreshes the selected cell on retry, and reports only actually deleted indices.
- Fast runs are recognized by an increased execution count even when the Busy state was never observed. Interrupt/restart/save report timeouts or failures instead of claiming success while the kernel is still busy or the document is dirty.
- Saved-file reads include fingerprints; HTML output previews use visible table text rather than stylesheet text. A failed saved read falls back to the live view, and a smaller rendered slice is not treated as a stale notebook.

## 0.6.2

- `insert`/`append` now find the new cell: the render wait jumps to the end, then scans from the top downward before falling back to the arrow walk, instead of relying on one fraction of an estimated scroll height. The append target index is the old cell count, not a rendered index that may lag.
- The arrow-key walk is only served by the outermost guest call. A nested guest call (the cursor-activity marker inside `nativeKey`) no longer sends keys of its own, which could recurse and hang a command for the whole tool timeout.
- The walk sends `Escape` once before the first arrow and moves up or down according to the requested direction; the walk budget is refreshed inside the waiting operation rather than at action start.

## 0.6.1

- Dropped the file/kernel-bridge fallback for cells the windowed list does not render (the helpers could not run from the page sandbox). Such cells now return a clear `[cell-not-rendered]`/`[insert-not-rendered]` message.
- Every multi-step action pauses about 1 s between steps (`SETTLE_MS`): before inserting, between insert and edit, after edit, before running, before/after deleting, so JupyterLab finishes rendering before the next step.
- `edit` writes long sources in 2 000-character chunks with a yield between them so CodeMirror does not freeze on a large `insertText`.
- `edit` now focuses the notebook panel and reveals the cell before writing, and gives the same settle time before the follow-up read.

## 0.6.0

- `delete` verifies every removal: it refocuses the notebook and retries the `d,d` shortcut up to three times, deletes from the bottom up, and reports `[delete-failed]` with the per-cell reason instead of "Deleted 0 cell(s)". Mixed results list the indices that survived.
- `insert`/`append` wait for the notebook to settle after the new cell appears before writing into it, and give the first attempt a longer window.
- A cell the windowed list cannot render no longer fails the call. `edit` and `insert` write its source through the notebook file and reload the document; `run` executes its source in the kernel through JupyterLab's own session, collected from the kernel's message stream, so unrendered rows stay runnable.
- `diagnose` reports whether a kernel session is reachable and which cell indices are currently rendered.

## 0.5.2

- Large notebooks: rows past the windowed list's rendered range are now reachable. `waitCellIndex`, `ensureCell` and `collectCells` first scroll by fraction using a row count estimated from the list height, then walk toward the missing row with trusted arrow keys, which select (and so render) each cell on the way. The page asks for one key at a time and the outer half answers with one native key, so the walk cannot outrun the renderer.
- `insert`/`append` in a notebook near the windowed-list limit no longer reports `[insert-not-rendered]` for a cell that is simply below the rendered range; the walk renders it.

## 0.5.1

- `insert`/`append` retry the insertion key up to three times, refocusing the notebook panel and the anchor cell between tries, and use the live last index for append. A failure now reports the cell count, the notebook mode and whether the panel had focus, and distinguishes "no cell was added" (`[insert-failed]`) from "added but never rendered" (`[insert-not-rendered]`).

## 0.5.0

- Cell reads are index-safe: a re-rendered notebook no longer mixes two panels' `.jp-Cell` nodes. Only attached cells owned by the active panel are read, the first node per windowed index wins, and the panel counts are reported in `status`/`diagnose`.
- `insert`/`append` wait for the new cell to render before writing to it (`waitCellIndex`), and report `[insert-failed]` when the notebook never gained a cell instead of a misleading `[no-cell]`.
- `edit` reports the cell fingerprint before and after writing, and `read` includes it, so a stale index is visible in the result.
- Focus helpers click the notebook panel and the active cell before `i,i`, `Ctrl+S` and toolbar actions, because a re-rendered notebook can keep focus on the dock strip; `kernel interrupt` falls back to the notebook shortcut when the toolbar button does not stop the kernel.

## 0.4.5

- The page half reports a diagnostics line in its `started` report (which Client services resolved, the bridge base URL, and the HTTP status of a probe poll); an unreachable bridge now names its own cause in the tool result instead of sending the user to DevTools.
- A `[no-bridge]` tool failure lists the candidate failure classes (route missing, 401/403 refusal, 503 authentication unavailable, wrong origin) so the next step is obvious.

## 0.4.4

- Stop calling `connection.requestRejection` from the route handlers. DSH 0.3 removed that method from `connection` (the request-source policy now runs in the `webserver/authorize` admission event before the handler), so the lookup threw and the plugin's own fence answered every bridge request `403 forbidden`. The handler now uses it only on older releases that still provide it; 0.3 admission already enforces the source policy on these `auth: 'anonymous'` routes.

## 0.4.3

- Declare the bridge routes `auth: 'anonymous'`. DSH 0.3 gives every named route an admission policy that defaults to `required`, so the browser half's long poll was answered 403 and the tool reported "the plugin's page half never reported in". Older releases ignore the extra field, and `connection` source checks plus the plugin's own fence still apply.

## 0.4.2

- Widen the DSH requirement to `>=0.2.2-rc.1 <0.4.0` so DSH 0.3.0-rc.1 loads the plugin. The right-sidebar tab registry, tab info, the `sidebar.right.pane.tab` slot, and the tool registration used here are unchanged in 0.3.0-rc.1; tool execution and the panel still need field verification on that release.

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
