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

The package is not published to npm; `private` stays set on purpose.

## Use

1. Open the JupyterLab notebook in the right Sidebar browser (or use the plugin's **JupyterLab** guide card and its address box).
2. Ask the agent, for example: *"list the cells and fix the pandas call in cell 3, then run it."*
3. The panel shows the notebook, kernel, and cells; select a row to reveal it in JupyterLab.

## Tool

`jupyter` with actions `status`, `cells`, `read`, `outputs`, `edit`, `insert`, `delete`, `run`, `wait`, `kernel`, `save`, `focus`, `open`, `diagnose`. Indices are zero-based. `run` waits for long cells (default 180 s); if it returns `running`, call `wait` until the kernel is idle. The tool refuses `run`/`insert`/`delete` while the kernel is busy instead of queueing work.

See [docs/DETAIL.md](docs/DETAIL.md) for behavior, safety, and limits.

## Limits

Desktop only (native Sidebar browser), JupyterLab 4.x, one active notebook. Native run/edit/save need the Sidebar visible; the plugin reveals the JupyterLab tab for those actions.