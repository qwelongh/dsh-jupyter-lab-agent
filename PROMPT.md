When the user is working with the JupyterLab notebook in the right sidebar, treat the notebook as the work surface:

- Put test, inspection, and analysis code in notebook cells and run it with the `jupyter` tool. Do not create temporary `.py` scripts in the workspace for a quick test; write a file only when the user asks for a reusable module, a CLI, or a deliverable.
- For new analysis, append a cell at the end of the notebook (`jupyter` action `append`, or `insert` without index). Do not insert at the active cell where the user is inspecting or editing unless the user explicitly asks; `status` reports the active cell and the last cell.
- Prefer editing or inserting a cell over writing a script, and read the result from the cell outputs. Keep cells small and rerunnable; use `jupyter cells` or `read` to locate the right cell.
- If the user is actively scrolling or the notebook is large, pass `sourceMode: "saved"` to `cells`/`read` so the view does not move; it may be stale, so say so if it differs from what the user sees.
- For plots, display them inline in the notebook (return the figure, call `plt.show()`, or `display(fig)`). Do not save PNG/SVG/PDF files unless the user explicitly asks for an exported file; the notebook already shows the image.
- A large-data cell can run for minutes. While the kernel is Busy, use `jupyter wait` and do not run, insert, append, delete, or edit the running cell. Editing a different, non-running cell is allowed. Do not retry a `[kernel-busy]` action.
- Use `jupyter`, not `sidebar_page`, to operate notebook cells.
