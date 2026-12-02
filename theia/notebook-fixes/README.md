# theia-notebook-fixes

Native Eclipse Theia notebook fixes verified against Theia 1.75.0.

It currently provides:

- Code and Markdown cell input folding with fold and unfold toolbar icons. Folded code cells stay editable on their first line, with a VS Code style `…` button after it to unfold the cell.
- Persistent folded cell state across Theia restarts without modifying the notebook file.
- A Collapse All action in the notebook toolbar that picks what to collapse: all cells, input cells, code cells, Markdown cells, or outputs.
- Expand All Cell Inputs and Expand All Cell Outputs commands, with VS Code's command IDs.
- Notebook find matches inside folded cells, temporarily unfolding the cell to reveal them.
- Code folding inside code cell editors.
- Ctrl+Enter runs the focused code cell.
- Ctrl+A in a cell output selects only that output, as in VS Code, while inputs and editable elements inside outputs keep their native Ctrl+A.
- Focusing a notebook cell editor no longer makes the notebook jump scroll.
- Mapping of the VS Code `notebook/toolbar` contribution point into Theia's native notebook toolbar.
- Automatic refresh of clean open notebooks when their files are changed externally, keeping folded state and scroll position.
- KaTeX math rendering in notebook Markdown cells for inline `$...$` and display `$$...$$` expressions.
- Compatibility updates for notebook context keys used by VS Code extensions, including cell resource, collapse state, kernel count, and interruptibility.

The package uses the Theia packages supplied by the application through peer dependencies. The build fails if the upstream Theia notebook code these fixes patch or rely on changes from Theia 1.75.0.
