# JupyterLab cells

A DeepSeek Harness plugin that gives the agent cell-level control over the JupyterLab notebook you already have open in the right Sidebar.

It does not start a second Jupyter server and it does not ask for a token. The plugin works inside the authenticated JupyterLab page in the Sidebar's native browser, so the agent sees the same unsaved document and the same kernel you do.

## What you can do

Open JupyterLab in the right Sidebar browser, then ask the agent to work on the notebook. The agent can:

- list the cells with their types, execution counts, source previews and output summaries;
- read a cell's full source and outputs;
- replace a cell's source in the live document (the change appears immediately);
- insert a code, markdown or raw cell at any position;
- delete cells;
- run one cell, a list of cells, or the whole notebook and wait for the result;
- wait for a long-running cell to finish and then read its outputs;
- interrupt or restart the kernel;
- save the notebook;
- reveal and select a cell in JupyterLab so the two of you can look at the same place.

The `jupyter` tool exposes these as actions: `status`, `cells`, `read`, `outputs`, `edit`, `insert`, `delete`, `run`, `wait`, `kernel`, `save`, `focus`, `open`, `diagnose`. Cell indices are zero-based in notebook order.

## The panel

The plugin adds a **JupyterLab** card to the Sidebar guide and a `JupyterLab` tab. The panel shows the attached notebook, its kernel, whether there are unsaved changes, and a cell list. Select a row to reveal that cell in JupyterLab; the panel also offers refresh, show JupyterLab, save, and an address box that opens a JupyterLab URL in the Sidebar browser.

Use it beside JupyterLab in the other Sidebar pane: split the Sidebar, keep JupyterLab on one side and the cell list on the other.

## How it works

The page half locates the native Sidebar browser guest that shows JupyterLab, reads the live DOM (`.jp-Cell`, CodeMirror `.cm-content`, `.jp-OutputArea`), and edits source through the CodeMirror contenteditable. JupyterLab accepts run, insert, delete, save and kernel commands only from trusted input, so the plugin sends native guest input at the target cell and toolbar. Outputs are read back from the rendered output area.

## Preset workflow instructions

The plugin adds a system-prompt section with a default notebook workflow: run test code in cells rather than writing scratch scripts, read results from cell outputs, show plots inline rather than saving image files, and wait on long-running cells.

- [`PROMPT.md`](../PROMPT.md) is the shipped text. It is read on every prompt assembly, so edits apply on the next turn without a restart.
- `jupyter-lab-agent-prompt.md` in the profile directory (`DSH_PROFILE_DIR`) overrides it. An empty override disables the section.
- The waiting/tool-choice paragraph is built in and is not affected by these files.

## Limits

- Desktop only. Page control needs the native Electron webview the Desktop Sidebar browser provides; the Web profile can only manage tabs.
- JupyterLab 4.x is the supported target. The plugin uses class names shared by the 4.x notebook components; a future or heavily customized build may need new selectors. `jupyter` action `diagnose` reports which parts were found.
- A JupyterLab page must be open in the Sidebar of the calling conversation. Workbooks in another browser or another conversation are not touched.
- Native input needs the Sidebar visible and the JupyterLab tab focused; the plugin reveals it for edit, run and save operations.
- CodeMirror renders only the visible lines of a very tall cell and JupyterLab unrenders cells far outside the viewport. The plugin scrolls to a cell before reading it, but the source of a cell larger than one screen may be truncated. Use `read` on that cell after scrolling to it.
- Only the active notebook of the JupyterLab page is controlled. Classic Notebook and nbclassic are not supported.
- Image outputs are returned as attachments only when `includeImages` is set; at most four per call.
- Outputs are capped per output by `maxChars` (default 20000, up to 100000). A long **error** output keeps the end of its traceback, so the exception line (for example `KeyError: ...`) is not lost; a long normal output keeps its beginning. Raise `maxChars` when the middle of a long traceback matters.
- A large-data cell can run for minutes. `run` waits up to `timeoutMs` (default 180000) and reports the kernel status. If it returns `running`, use `wait` (optionally with the cell index) until the kernel is idle, then read the outputs. While the kernel is busy the plugin rejects `run`, `insert`, `delete`, and editing the running cell with `[kernel-busy]`, so nothing is queued or scrambled; editing another cell and reading remain allowed.
- Reads use `sourceMode: auto` by default: when the notebook is clean, `cells` reads the saved `.ipynb` through the Jupyter contents API (fast, no scrolling, every cell); when it has unsaved changes, reads use the live rendered cells (accurate, may briefly scroll and stops at a 45-second budget with `truncated`). Force `live` or `saved` when needed; saved content on a dirty notebook is marked `stale`.
- For new analysis use `append` (or `insert` without `index`). `status` and `cells` report the active cell and the last cell, and `cells` marks the last one; do not insert at the user's active cell unless they ask.
- Focus-stealing actions (`run`, `edit`, `insert`, `append`, `delete`, `save`, `focus`, kernel commands) wait up to 2.5 seconds for the user to pause, then proceed. There is no hard `[user-editing]` error, and agent-driven input is not counted as user activity.
- The bridge keeps long-polling while a command runs. Interrupting or timing out a tool call sends a per-command cancel id; the page stops its wait loops and drops that queued command, so `status` stays answerable and the plugin reconnects without reloading the Harness page.