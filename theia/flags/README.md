# theia-flags

Native Eclipse Theia Electron startup extension verified against Theia 1.77.0. The build fails if the upstream Theia Electron startup, window, and extension install code it overrides or relies on changes from that version.

It adds resident startup behavior plus a VS Code compatible CLI layer. During the application build, the extension patches the Theia 1.77.0 Electron bootstrap generator to validate CLI arguments before Electron acquires the single instance lock. Unknown options now print the error and usage to the invoking terminal and exit with status 1, even when another Theia instance is running. The build fails if the expected bootstrap layout changes.

Resident process flags:

- `--keep-warm` keeps one Electron main process and its Theia backend alive after the last window closes. Starting with only this flag opens no workspace and no visible window.
- `--keep-warmer` includes `--keep-warm` behavior and also keeps one hidden empty Theia frontend renderer preloaded. It still keeps no project workspace open.
- `--daemon` relaunches the requested invocation as a detached process with standard input and output disconnected from the terminal.
- `--quit` asks the resident keep warm instance to quit.
- `--restore` reopens workspaces from the previous session without closing or replacing currently open workspaces. It can be combined with `--keep-warm`, `--keep-warmer`, and `--daemon`.

VS Code compatible flags:

- `-h`, `--help`
- `-v`, `--version`
- `-n`, `--new-window`
- `-r`, `--reuse-window`
- `-g`, `--goto <file:line[:column]>`
- `-d`, `--diff <file1> <file2>`
- `-w`, `--wait` waits for the requested file editor tab to close, or for the requested window to close when opening a folder or an empty window. It works with an existing resident process and from a cold start.
- `--list-extensions`
- `--show-versions`
- `--install-extension <publisher.name[@version]|file.vsix>`
- `--uninstall-extension <publisher.name[@version]>`
- `--user-data-dir <dir>`
- `--disable-gpu`

The existing Theia `--version` behavior is preserved. `--user-data-dir` sets both Electron's `userData` path and `THEIA_CONFIG_DIR`, while the narrower Theia `--electronUserData` option keeps its original behavior.

Typical resident use:

```fish
theia --keep-warm
```

This stays attached to the terminal. Pressing `Ctrl+C` cleanly quits through Electron's normal shutdown path.

For a more aggressively preloaded resident process:

```fish
theia --keep-warmer
```

The warmer mode loads a hidden `!empty` frontend with no workspace. When a normal Theia invocation arrives, that BrowserWindow is reused for the requested workspace instead of creating a new renderer process.

To start either mode and immediately return to the shell:

```fish
theia --keep-warmer --daemon
```

A later normal invocation is routed to the resident process:

```fish
theia
theia /path/to/project
```

To start the resident process and restore the previous session in a single invocation:

```fish
theia --keep-warm --restore --daemon
```

`theia --restore` reopens saved session workspaces that are not already open and keeps the current windows. Already open workspaces are not duplicated. The first explicit target opened while no editor window exists replaces the saved session, so run `--restore` before opening other targets to get the previous session back.

A plain `theia` invocation on a fresh process restores all workspace windows from the previous session. The same restoration happens on the first plain `theia` invocation after starting a resident keep warm process. An explicit file, folder, workspace, `--new-window`, `--reuse-window`, `--goto`, or `--diff` suppresses automatic previous session restoration. Closing the last visible window leaves the backend resident in keep warm mode. In warmer mode, a new hidden empty frontend is prepared after the last visible window closes.

Window selection can be made explicit:

```fish
theia --new-window /path/to/project
theia --reuse-window /path/to/project
```

By default, opening a folder or workspace uses Theia’s normal workspace opening behavior: existing workspace windows remain open, and the initial startup window or a hidden warmer renderer can be reused. Use `--reuse-window` to explicitly replace the active workspace. When only the hidden warmer renderer exists, `--new-window` may reuse it because there is no existing visible user window. When another visible window exists, `--new-window` creates an additional window.

Files can be opened at a location or compared:

```fish
theia --goto src/main.ts:40:8
theia --diff old.txt new.txt
```

`--diff` accepts nonexistent file paths without creating files on disk. Missing sides use empty untitled buffers, including the Git `/dev/null` marker. The comparison requests window focus before opening the editor and flashes the taskbar entry if the window manager denies activation.

Git can use Theia as its commit message editor:

```fish
git config --global core.editor 'theia --wait'
```

The command does not return until the requested editor tab closes. Save the file before closing the tab to keep your changes. Closing the full Theia window also completes the wait. Editor moves and replacements for the same file do not finish the wait, and pending saves must finish before Git continues. Multiple files can be passed to `--wait`, in which case all of them must close. An explicit folder or empty window request waits for the selected window to close or reload. A failed open or interrupted editor connection returns a nonzero exit status, so Git does not continue as though editing succeeded. Pressing `Ctrl+C` aborts the waiting command without forcibly closing the editor. `--wait` also works with `--goto`, `--diff`, `--new-window`, and `--reuse-window`. The launcher uses a private local socket for completion, so waiting does not block the running Theia instance or require polling.

Extension management is available without opening a visible Theia window:

```fish
theia --list-extensions
theia --list-extensions --show-versions
theia --install-extension eamodio.gitlens
theia --install-extension ./foo.vsix
theia --uninstall-extension eamodio.gitlens
```

Extension management is backend only. The launcher runs these commands with Electron in Node mode, so they do not start Electron main, create a BrowserWindow, load frontend contributions, or touch the warmer renderer. If a Theia backend is already running for the same configuration directory, the short lived CLI backend forwards the command to that resident backend and waits for its result. Otherwise it performs the operation locally and exits before starting an HTTP server.

An isolated user data environment can be selected with:

```fish
theia --user-data-dir /tmp/theia-test
```

This changes both Electron user data and Theia configuration storage. Because Theia derives its user extension directory from the configuration directory, this currently isolates user extensions too.

Hardware acceleration can be disabled for a newly started Theia process with:

```fish
theia --disable-gpu
```

A normal `--disable-gpu` launch bypasses the resident keep warm instance because GPU acceleration has to be configured before Electron starts.

To stop a resident instance:

```fish
theia --quit
```

Normal Theia launches share one Electron main process for the same user data directory. Additional `theia` invocations are routed into that process using Electron's single instance payload so the original command line is preserved. `--disable-gpu` remains an independent process because hardware acceleration has to be configured before Electron starts.

## File opening and retained sessions

Nonexistent file arguments such as `theia new-file.py` and `theia --goto new-file.py:12` open an unsaved untitled editor without creating the file on disk. This also works with `--wait`. When the resident process has no editor windows, opening an explicit target replaces the saved session of previously closed workspaces; invoking `--restore` first still restores that session.

## Opening files into a newly created window

The frontend now waits for Theia's `ready` application state before reporting its window ID to the Electron main process. The main process holds CLI open requests until this registration completes. This prevents the editor layout initialization and restoration from replacing files opened too early when no editor window already exists. The same handshake covers initial startup, resident processes, warm renderers, and new window requests.

On a cold file launch, the initial startup window is initialized by Theia before receiving editor requests. The native splash screen and initial window visibility remain under Theia’s control; the extension only forces existing or preloaded editor windows to the foreground.
