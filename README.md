# Workspace panel for JupyterLab

[![GitHub Actions](https://github.com/stellarshenson/jupyterlab_workspace_manager_extension/actions/workflows/build.yml/badge.svg)](https://github.com/stellarshenson/jupyterlab_workspace_manager_extension/actions/workflows/build.yml)
[![npm version](https://img.shields.io/npm/v/@stellarshenson/jupyterlab-workspace-manager-extension.svg)](https://www.npmjs.com/package/@stellarshenson/jupyterlab-workspace-manager-extension)
[![PyPI version](https://img.shields.io/pypi/v/jupyterlab-workspace-manager-extension.svg?cache=20261025)](https://pypi.org/project/jupyterlab-workspace-manager-extension/)
[![Total PyPI downloads](https://static.pepy.tech/badge/jupyterlab-workspace-manager-extension)](https://pepy.tech/project/jupyterlab-workspace-manager-extension)
[![JupyterLab 4](https://img.shields.io/badge/JupyterLab-4-orange.svg)](https://jupyterlab.readthedocs.io/en/stable/)
[![Brought To You By KOLOMOLO](https://img.shields.io/badge/Brought%20To%20You%20By-KOLOMOLO-00ffff?style=flat)](https://kolomolo.com)
[![Donate PayPal](https://img.shields.io/badge/Donate-PayPal-blue?style=flat)](https://www.paypal.com/donate/?hosted_button_id=B4KPBJDLLXTSA)

This extension replaces the built-in Running Terminals and Kernels sidebar with a panel organised by workspace: a WORKSPACES section with one card per workspace, then KERNELS, TERMINALS and LANGUAGE SERVERS sections listing everything that runs. One section is always open and takes the height of the panel, while the bands of the other three stay in view above and below it; the mouse wheel scrolls the open section and, at the end of its list, folds it into its band and opens the next one.

![The workspace panel](docs/images/panel-full-window.png)

_Fig 1 - The workspace panel beside a notebook of the workspace this window shows_

## Why a workspace panel

Developers and data scientists now run several projects at once: they start an agent on one project and work on another while it runs. Each project holds its own tabs, terminals and kernels in a JupyterLab workspace, and the built-in Running panel lists all of them in one flat list, so a terminal from one project sits beside a kernel from another with nothing to tell them apart.

The panel groups them by workspace: what each project holds, what is running in it, and how long ago it was used, with one click to switch to it.

## Features

- **Workspace section** - an edge tab at the panel's left edge with the colour strip, the name and its row count in brackets, the age and, while the card is open, the purpose; the header and the rows carry the workspace colour; this window's card has an outline, and every other card is dimmed to a fainter tint and ink
- **Triangle** - opens or closes a workspace card; on a section band it shows whether that section is open
- **Several cards** - any number of workspace cards stay open at once, closing one leaves the others open, and the open set comes back after a reload
- **Drag to copy** - drag a row's icon into a terminal: a file or kernel row inserts its path, a terminal row its working directory, a page row its URL, a proxy URL included
- **Clean bands** - an eraser on the TERMINALS and KERNELS bands removes only their detached items, kernels only when idle, after the usual confirmation
- **Delete and rename** - this window's workspace can be deleted, the default recreated as usual, and Set description renames the workspace through JupyterLab's own rename, moving its purpose, colour and hidden state
- **Return where you were** - a workspace remembers each file's scroll, selected cell and cursor and restores them when the window returns to it, and its card keeps tab names current while it is away, a terminal's title as its running process rewrites it included
- **Tab rows** - an open card lists its tabs in one list, each marked by its icon; another workspace's card draws a saved Settings Editor, Log Console, Contextual Help, Licenses, Plugin Manager, LSP Diagnostics, code viewer or page tab with the icon and name its own window shows, and a server-proxy or Help tab moved there from this window keeps the icon it showed here until that workspace opens it, otherwise the web-page globe; a Launcher tab is no row and no part of the count; a document with a running kernel shows the kernel icon beside its own icon and the kernel's state, and a right-click offers Close tab, Detach from workspace, Move to workspace, and Stop terminal or Shut down kernel; Detach from workspace takes the tab out and leaves its terminal or kernel running, and Move to workspace sends the tab to another workspace, a web page tab of `server-proxy:open`, the Help menu or `workspace-page:open` included; a tab JupyterLab does not save in a workspace is refused, and is opened again by hand in the other workspace; the row of this window's current tab carries a pale tint; a click on a row of another workspace's card opens that item here too - a document, a terminal, a console, a web page or a kernel's document - without switching the window, and the source workspace keeps it
- **Header** - a click on the name of another workspace switches this window to it, a click on this window's workspace opens its card or closes it, and a header carries the eye, open while the workspace is shown and crossed while it is hidden, which hides it or shows it again
- **Menu** - a right-click on the header, or the context-menu key on the focused header, opens it: open, open in a new browser tab, clear workspace, set description, colour, hide, move up, move down, delete
- **Card order** - the cards keep one fixed order that switching workspaces does not change, a drag or Move up and Move down moves a card, and a new workspace goes last
- **Hide** - a hidden workspace leaves the panel, and the number of hidden workspaces sits under the last card of WORKSPACES
- **Kernels, terminals and language servers** - three sections docked below the workspaces, always in view, for every running kernel and terminal, in a workspace or not, and the running language servers, each section with its count; the KERNELS and TERMINALS bands carry a shut down menu with Shut down all and Shut down detached, detached meaning no workspace holds the item, and the LANGUAGE SERVERS band a single shut down all, so a background terminal or a headless kernel with no tab stays listed; the WORKSPACES band carries a clean up button that removes the other workspaces after a confirmation
- **One section at a time** - a click on a folded band, or Enter or Space on it, opens that section and folds the open one, and a click on the open band leaves it open and stops a running scroll; the open section takes the height the four bands leave, the wheel anywhere over the panel scrolls its list, and at the end of the list each further scroll eases the next section's first rows further into view until, at 48 px, or at half the height of an open list under 88 px when that is at least 3 px, the section folds into its band and opens the next one, while a scroll that stops short lets them spring back; a section whose list cannot scroll, with no rows or rows that fit, is at its end both ways; a swipe that ends inside the fold opens one section, a new movement during the fold ends it at once and acts, momentum after a lift never turns a section, and a scroll that goes on past the fold carries on in the new section; a reload keeps the same section open
- **Kernel rows** - a KERNELS row shows the status dot, the name, the memory and the time; select it for the kernel type, the document and the CPU use
- **Terminal rows** - a TERMINALS row of a numbered terminal shows its number in a small rectangle badge, in the colour of the first workspace that holds the terminal, or in an empty box when no workspace does, and a named terminal its name; a card row drops that label and shows the name of its tab, or the process running in it while the tab has no name of its own; the path of that process stands in the free width with its end in view, and the time since its last activity follows, all without selection; a TERMINALS row draws one swatch per workspace that holds the terminal, in that workspace's colour, with a plain chip for a holder without one
- **Tooltips** - hover a tab, terminal, kernel or language server for its details on several lines; a terminal's shows its number, tab, process, command, path, memory, last activity with the exact time, and a Workspaces line naming every workspace that holds it or none; a kernel's adds a memory line
- **Filter** - shows the workspaces whose name, purpose or rows match, and opens each of them
- **New workspace** - the + button on the WORKSPACES band, left of the clean up button, creates a workspace and asks for its name and an optional description
- **Command line** - the `jupyterlab-workspace` tool drives the same workspaces, terminals and kernels from a shell, switches a window to a workspace and activates a tab
- **Lab pages** - the `workspace-page:open` command takes the arguments of `server-proxy:open`, `{url, title?, id?, newBrowserTab?}`, beside `icon?` and `policy?`, and shows a locally served page in a main-area tab; a page under the lab's `/proxy/<port>/` gets the sandbox `server-proxy:open` gives, so it keeps the lab session, storage, cookies and POSTs, and any other URL is sandboxed to `allow-scripts`, so its scripts run but it has no lab session, storage or cookies; `policy.sandbox` replaces either sandbox, `null` removes it, and `allow`, `referrerPolicy` and `csp` set their iframe attributes; `newBrowserTab: true` opens the URL in a new browser tab instead, and `id` becomes the id of the tab's content; opening a page on the port of an open page tab, or with its `id`, reuses that tab and loads the URL again; a page document on the lab's origin is fetched past the browser cache first, so a page the server rewrote shows its new content, while the scripts, styles and data the page loads follow their server's caching headers, so a page with separate files needs a server that sends `Cache-Control: no-store`; the tab takes the given title, or the page's own while it keeps the lab origin, and `icon` sets its icon from an image URL (svg or png), while without it the tab shows the standard page icon (a comment bubble); a page tab saves in its workspace and reopens after a browser reload with its URL, title, icon and sandbox, and a reused tab keeps its one saved entry; a malformed argument is refused before any tab opens

## Requirements

The extension needs JupyterLab 4.6 or later.

## Install

Install the package from PyPI.

```bash
pip install jupyterlab-workspace-manager-extension
```

## Command line

`jupyterlab-workspace` manages a running lab from a shell: `workspaces list`, `add`, `open`, `describe`, `remove`, `clean` and `switch`, `tabs list` and `tabs activate`, `windows list`, and `terminals` and `kernels`, each with `list` and `kill`; a kill takes a name or id, `--all`, or `--detached`, where `--all` and `--detached` print what they would kill and need `--yes`, and `--detached` selects what no saved workspace holds, for kernels only while idle, with each kernel re-read immediately before its DELETE.

Run `jupyterlab-workspace --help` for the commands, the environment variables that name the lab, and the exit codes.

## Agent skill

The `jupyterlab-workspace` command ships an agent skill at
`.agents/skills/jupyterlab-workspace-manager-extension/SKILL.md`. Link it where your agents
read skills.

After `pip install`, with the Python that runs the lab:

```bash
mkdir -p ~/.agents/skills && ln -s "$(python -c 'import sys; print(sys.prefix)')/share/jupyter/agents/skills/jupyterlab-workspace-manager-extension" ~/.agents/skills/jupyterlab-workspace-manager-extension
```

From a clone:

```bash
ln -s "$PWD/.agents/skills/jupyterlab-workspace-manager-extension" ~/.claude/skills/jupyterlab-workspace-manager-extension
```

## Uninstall

Remove the package.

```bash
pip uninstall jupyterlab-workspace-manager-extension
```
