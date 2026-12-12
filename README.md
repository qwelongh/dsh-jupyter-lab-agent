# dsh-jupyter-lab-agent

Cell-level agent control for a JupyterLab notebook open in the DSH right Sidebar.

The `jupyter` tool reads and changes the live document and runs code in the same kernel you see. No second server, no token: the plugin works inside the authenticated JupyterLab page already in the Sidebar's native browser.

## Install

From GitHub:

```sh
git clone https://github.com/qwelongh/dsh-jupyter-lab-agent.git
dsh plugin --profile <profile> add ./dsh-jupyter-lab-agent
```

Or clone it and install the local directory from **Settings > Plugins > Add plugin**.

From a local checkout without git:

```sh
dsh plugin --profile <profile> add D:\path\to\dsh-jupyter-lab-agent
```

From npm, once the first npm release exists:

```sh
dsh plugin --profile <profile> add dsh-jupyter-lab-agent
```

Maintainers: see [PUBLISHING.md](PUBLISHING.md) for the one-time npm bootstrap and trusted-publishing setup.

## Use

1. Open the JupyterLab notebook in the right Sidebar browser (or use the plugin's **JupyterLab** guide card and its address box).
2. Ask the agent, for example: *"list the cells and fix the pandas call in cell 3, then run it."*
3. The panel shows the notebook, kernel, and cells; select a row to reveal it in JupyterLab.

## Tool

`jupyter` with actions `status`, `cells`, `read`, `outputs`, `edit`, `insert`, `append`, `delete`, `run`, `wait`, `kernel`, `save`, `focus`, `open`, `diagnose`. Indices are zero-based. `run` waits for long cells (default 180 s); if it returns `running`, call `wait` until the kernel is idle. The tool refuses `run`/`insert`/`delete` while the kernel is busy instead of queueing work.

For new analysis, use `append` (or `insert` without `index`) so the cell goes at the end; `status` reports the active and last cell. Reads are auto by default: the saved file when the notebook is clean (fast, no scrolling) and live rendered cells when it has unsaved changes (accurate, may briefly scroll). Pass `sourceMode: "saved"` or `"live"` to force one.

Reads do not move the notebook view when the saved file is used. Focus-stealing actions wait up to 2.5 seconds for you to pause, then proceed; they no longer fail with `[user-editing]`.

The page bridge keeps polling while a long command runs, and an interrupted tool call cancels its wait loop within about a second; `jupyter status` stays answerable throughout, so an interrupted call does not leave the plugin disconnected.

See [docs/DETAIL.md](docs/DETAIL.md) for behavior, safety, and limits.

## Preset workflow instructions

The plugin contributes a system-prompt section that asks the agent to use notebook cells for tests, keep plots inline instead of saving image files, and wait on long-running cells. The shipped text is [`PROMPT.md`](PROMPT.md); edit it to change the default and the next turn picks the change up without restarting DSH.

For a personal prompt outside the installed package, create `jupyter-lab-agent-prompt.md` in the DSH profile directory (`DSH_PROFILE_DIR`, normally `~/.dsh/profiles/<profile>/`). It wins over `PROMPT.md`. Leave it empty to disable the workflow section.

The waiting/tool-choice section is built in and is not affected by these files.

## Limits

Desktop only (native Sidebar browser), JupyterLab 4.x, one active notebook. Native run/edit/save need the Sidebar visible; the plugin reveals the JupyterLab tab for those actions.