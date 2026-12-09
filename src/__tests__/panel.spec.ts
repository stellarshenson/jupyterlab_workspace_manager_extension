// the tsconfig only auto-includes jest types; pull in node's for the real setImmediate
/// <reference types="node" />
import { readFileSync } from 'fs';
import { join } from 'path';

import { WidgetTracker } from '@jupyterlab/apputils';
import { PageConfig } from '@jupyterlab/coreutils';
import { RunningSessionManagers } from '@jupyterlab/running';
import { ServerConnection, WorkspaceManager } from '@jupyterlab/services';
import {
  dangerDialog,
  dismissDialog,
  waitForDialog
} from '@jupyterlab/testutils';
import { nullTranslator } from '@jupyterlab/translation';
import {
  copyrightIcon,
  extensionIcon,
  inspectorIcon,
  LabIcon,
  listIcon,
  markdownIcon,
  pythonIcon,
  settingsIcon,
  textEditorIcon
} from '@jupyterlab/ui-components';
import { CommandRegistry } from '@lumino/commands';
import { MimeData } from '@lumino/coreutils';
import { Drag } from '@lumino/dragdrop';
import { MessageLoop } from '@lumino/messaging';
import { Signal } from '@lumino/signaling';
import { Menu, Widget } from '@lumino/widgets';

import { pageIcon } from '../icons';
import plugins from '../index';
import { withoutTabs } from '../model/model';
import { NAME_RULE } from '../model/new';
import { openPage } from '../page';
import * as dialogs from '../panel/dialogs';
import { workspaceMenu } from '../panel/menus';
import {
  keepCard,
  PATH_MIME,
  storedCards,
  TEXT_MIME,
  WorkspacePanel
} from '../panel/panel';
import { forget, keep, recall } from '../panel/position';

const { setImmediate: realImmediate } = jest.requireActual('timers');
/** Let every pending request and render finish; immune to fake timers. */
const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => realImmediate(resolve));
  }
};

const NS = 'jupyterlab-workspace-manager-extension';
/** Where the panel keeps the file positions; the position module keeps the key private. */
const POSITIONS =
  '@stellarshenson/jupyterlab-workspace-manager-extension:positions';
/** Where the panel keeps the open cards; the panel module keeps the key private. */
const OPEN_CARDS =
  '@stellarshenson/jupyterlab-workspace-manager-extension:open-cards';
const trans = nullTranslator.load(
  '@stellarshenson/jupyterlab-workspace-manager-extension'
);
const MARKUP = '<img src=x onerror=alert(1)>';
const iso = (minutesAgo: number) =>
  new Date(Date.now() - minutesAgo * 60000).toISOString();
/** The labels of the rows under `root`. */
const rowLabels = (root: HTMLElement) =>
  Array.from(root.querySelectorAll('.jp-WorkspaceManager-rowLabel')).map(
    label => label.textContent
  );
/** The Last activity line of a terminal's tooltip, for a terminal active under a minute ago. */
const activeNow = (terminal: { last_activity?: string }) =>
  `Last activity: now (${new Date(terminal.last_activity!).toLocaleString()})`;

/** A saved workspace whose main area holds `keys`, with their saved data. */
function workspace(id: string, minutesAgo: number, keys: string[] = []) {
  const data: any = {
    'layout-restorer:data': {
      main: { dock: { type: 'tab-area', currentIndex: 0, widgets: keys } }
    }
  };
  for (const key of keys) {
    const [kind, rest] = [key.split(':')[0], key.slice(key.indexOf(':') + 1)];
    data[key] = { data: kind === 'terminal' ? { name: rest } : { path: rest } };
  }
  return { data, metadata: { id, last_modified: iso(minutesAgo) } };
}

interface IServer {
  workspaces: any[];
  records: any;
  terminals: any[];
  kernels: any[];
  sessions: any[];
  /** the extension's `kernels` route: memory and CPU per kernel id */
  resources?: any;
  /** answer 404 on every route of the server extension */
  absent?: boolean;
  /** answer 500 on the extension's `kernels` route */
  resourcesFailing?: boolean;
  /** answer 500 on the extension's `meta` route, the records request */
  recordsFailing?: boolean;
  /** answer 500 on /api/kernels; `once` answers 500 to the next request only */
  failing?: boolean | 'once';
  /** the switch requests this window's next read delivers */
  switches?: { workspace: string | null; tab: string | null }[];
  /** the workspaces other windows show in the presence route */
  presence?: string[];
  /** answer 500 on the extension's `presence` route */
  presenceFailing?: boolean;
  /** what the panel saved last, per workspace id */
  saved?: { [id: string]: any };
  /** answer 500 to a save of this workspace */
  saveFailing?: string;
}

/** A fake Jupyter server behind `settings.fetch`; it logs every request. */
function fakeServer(server: IServer) {
  const log: string[] = [];
  let held: (() => void)[] | null = null;
  let holding: (method: string) => boolean = () => true;
  const reply = (status: number, body: unknown) =>
    ({
      ok: status < 300,
      status,
      statusText: '',
      headers: new Headers(),
      // a copy, as a real server sends: a later change to `server` must not reach data the panel holds
      json: async () =>
        body === undefined ? body : JSON.parse(JSON.stringify(body)),
      text: async () => (body === undefined ? '' : JSON.stringify(body))
    }) as unknown as Response;
  const route = (method: string, path: string, body: any): Response => {
    if (path.includes(NS)) {
      if (server.absent) {
        return reply(404, { message: 'Not Found' });
      }
      if (path.endsWith('/switch')) {
        // the route drops a request whose workspace file is gone and does not mark it delivered
        const all = server.switches ?? [];
        const requests = all.filter(
          s =>
            !s.workspace ||
            server.workspaces.some(w => w.metadata.id === s.workspace)
        );
        server.switches = all.filter(s => !requests.includes(s));
        return reply(200, { requests });
      }
      if (path.endsWith('/presence')) {
        if (method === 'POST') {
          if (server.presenceFailing) {
            return reply(500, { message: 'Unhandled error' });
          }
          // a claim is refused for a workspace another window shows
          const claim = JSON.parse(body);
          return claim.claim &&
            (server.presence ?? []).includes(claim.workspace)
            ? reply(409, {
                message: `workspace ${claim.workspace} is open in another window`
              })
            : reply(204, undefined);
        }
        return reply(200, { workspaces: server.presence ?? [] });
      }
      if (path.endsWith('/meta')) {
        return server.recordsFailing
          ? reply(500, { message: 'Unhandled error' })
          : reply(200, server.records);
      }
      if (path.endsWith('/terminals')) {
        return reply(200, server.terminals);
      }
      if (path.endsWith('/kernels')) {
        return server.resourcesFailing
          ? reply(500, { message: 'Unhandled error' })
          : reply(200, server.resources ?? {});
      }
      if (method === 'PATCH') {
        const id = decodeURIComponent(path.split('/').pop()!);
        server.records[id] = { ...server.records[id], ...JSON.parse(body) };
        return reply(200, server.records[id]);
      }
      return reply(200, { workspaces: [] });
    }
    if (path.endsWith('/api/workspaces')) {
      return reply(200, {
        workspaces: {
          ids: server.workspaces.map(w => w.metadata.id),
          values: server.workspaces
        }
      });
    }
    if (path.includes('/api/workspaces/')) {
      const id = decodeURIComponent(path.split('/').pop()!);
      if (method === 'PUT' && server.saveFailing === id) {
        return reply(500, { message: 'Unhandled error' });
      }
      if (method === 'PUT') {
        (server.saved ??= {})[id] = JSON.parse(body);
      }
      if (method !== 'GET') {
        return reply(204, undefined);
      }
      // jupyterlab_server answers a missing workspace with an empty one, no last_modified
      return reply(
        200,
        server.workspaces.find(w => w.metadata.id === id) ?? {
          data: {},
          metadata: { id: '/' + id }
        }
      );
    }
    if (path.endsWith('/api/terminals')) {
      return reply(
        200,
        server.terminals.map(({ name, last_activity }) => ({
          name,
          last_activity
        }))
      );
    }
    if (path.endsWith('/api/kernels')) {
      const failing = server.failing;
      if (failing === 'once') {
        server.failing = false;
      }
      return failing
        ? reply(500, { message: 'Unhandled error' })
        : reply(200, server.kernels);
    }
    if (path.endsWith('/api/sessions')) {
      return reply(200, server.sessions);
    }
    return reply(404, { message: 'Not Found' });
  };
  const fetch = async (request: Request) => {
    const path = new URL(request.url).pathname;
    log.push(`${request.method} ${path}`);
    const body = request.method === 'GET' ? null : await request.text();
    // answered as the server stands when the request arrives; a held one is delivered on release
    const response = route(request.method, path, body);
    if (held && holding(request.method)) {
      await new Promise<void>(resolve => held!.push(resolve));
    }
    return response;
  };
  const settings = ServerConnection.makeSettings({
    baseUrl: 'http://localhost/',
    wsUrl: 'ws://localhost/',
    appUrl: 'lab',
    fetch: fetch as any
  });
  return {
    settings,
    log,
    /** the number of reloads: each one lists the workspaces once */
    reloads: () => log.filter(l => l.endsWith('/lab/api/workspaces')).length,
    /** hold the requests of these methods, every request without them */
    hold: (methods?: string[]) => {
      held = [];
      holding = method => !methods || methods.includes(method);
    },
    release: () => {
      const waiting = held ?? [];
      held = null;
      waiting.forEach(resolve => resolve());
    }
  };
}

const PYTHON = 'Python 3 (ipykernel)';

function fakeApp(settings: ServerConnection.ISettings, live: Widget[] = []) {
  return {
    serviceManager: {
      serverSettings: settings,
      kernelspecs: {
        specs: {
          default: 'python3',
          kernelspecs: {
            python3: {
              name: 'python3',
              display_name: PYTHON,
              language: 'python',
              argv: [],
              resources: {}
            }
          }
        },
        specsChanged: new Signal<any, any>({})
      },
      terminals: { shutdown: jest.fn(async () => undefined) },
      kernels: { shutdown: jest.fn(async () => undefined) }
    },
    shell: {
      widgets: (area: string) =>
        (area === 'main' ? live : [])[Symbol.iterator](),
      add: jest.fn(),
      activateById: jest.fn(),
      currentWidget: null,
      currentChanged: new Signal<any, any>({})
    },
    // the panel applies the stored positions once the app has restored
    restored: Promise.resolve(),
    commands: new CommandRegistry(),
    docRegistry: { getFileTypesForPath: () => [] }
  } as any;
}

/**
 * default, this window's workspace, whose rows follow the live tabs; auto-6
 * holding a document and terminal 1; a kernel in no workspace.
 */
function standard(): IServer {
  return {
    workspaces: [
      workspace('default', 1),
      workspace('auto-6', 60 * 24 * 3, ['terminal:1', 'editor:docs/README.md'])
    ],
    records: {
      'auto-6': { colour: 'peach', purpose: 'Firmware upload tests' }
    },
    terminals: [{ name: '1', last_activity: iso(0), process: 'claude' }],
    kernels: [
      {
        id: 'k1',
        name: 'python3',
        last_activity: iso(5),
        execution_state: 'idle',
        connections: 0
      }
    ],
    sessions: []
  };
}

/** A fake section of another extension whose items have only a label. */
const manager = (name: string, labels: string[]) => ({
  name,
  running: () => labels.map(label => ({ label: () => label, icon: () => '' })),
  refreshRunning: () => undefined,
  runningChanged: new Signal<any, any>({}),
  shutdownAll: () => undefined
});

let panels: WorkspacePanel[] = [];

async function mount(
  server: IServer,
  options: {
    live?: Widget[];
    managers?: RunningSessionManagers;
    /** the unsaved-document prompt is Cancelled: every document stays open */
    cancelClose?: boolean;
    /** the layout restorer, with the name it saves each tracked tab under */
    restorer?: unknown;
    /** the state database: the layout is read from it before a switch */
    state?: unknown;
  } = {}
) {
  const fake = fakeServer(server);
  const app = fakeApp(fake.settings, options.live);
  const live = options.live ?? [];
  // the manager closes documents and prompts for unsaved work; a non-document
  // tab has no context, so the panel closes it itself
  const docManager = {
    contextForWidget: (widget: Widget) =>
      widget.hasClass('jp-NotebookPanel')
        ? { path: (widget as any).context?.path }
        : undefined,
    closeAll: async () => {
      if (options.cancelClose) {
        return;
      }
      for (const widget of [...live]) {
        if (widget.hasClass('jp-NotebookPanel')) {
          live.splice(live.indexOf(widget), 1);
          widget.dispose();
        }
      }
    }
  };
  const panel = new WorkspacePanel({
    app,
    docManager: docManager as any,
    current: 'default',
    window: 'w1',
    managers: options.managers ?? null,
    restorer: options.restorer as any,
    state: options.state as any,
    trans
  });
  panels.push(panel);
  Widget.attach(panel, document.body);
  await settle();
  return { panel, fake, app, ...fake };
}

/**
 * A state database with the layout restorer that fills it as JupyterLab's do:
 * shell.saveLayout() hands the live right sidebar over, and the restorer writes
 * its open panel into the state database under the name it registered with.
 */
function rightSidebar() {
  const entries: { [key: string]: any } = {};
  const inspector = { id: 'jp-property-inspector' };
  const debuggerPanel = { id: 'jp-debugger-sidebar' };
  const names = new Map<any, string>([
    [inspector, 'jp-property-inspector'],
    [debuggerPanel, 'debugger-sidebar']
  ]);
  const layout = {
    rightArea: {
      collapsed: false,
      visible: true,
      currentWidget: inspector,
      widgets: [inspector, debuggerPanel]
    }
  };
  const restorer = {
    save: jest.fn(async (saved: any) => {
      const area = saved.rightArea;
      entries['layout-restorer:data'] = {
        right: {
          collapsed: area.collapsed,
          visible: area.visible,
          current: names.get(area.currentWidget),
          widgets: area.widgets.map((widget: any) => names.get(widget))
        }
      };
    })
  };
  const state = { toJSON: jest.fn(async () => ({ ...entries })) };
  return { restorer, state, layout };
}

/** Choose the item at `index` of the open menu by keyboard; Lumino reads keyCode. */
function chooseMenuItem(index: number) {
  const menu = document.querySelector('.jp-WorkspaceManager-menu')!;
  for (let i = 0; i <= index; i++) {
    pressKey(menu, 40); // ArrowDown
  }
  pressKey(menu, 13); // Enter
}

function pressKey(menu: Element, keyCode: number) {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true
  });
  Object.defineProperty(event, 'keyCode', { value: keyCode });
  menu.dispatchEvent(event);
}

/** The labels of the items of the open menus, the submenu's after its parent's. */
const menuLabels = () =>
  Array.from(
    document.querySelectorAll('.jp-WorkspaceManager-menu .lm-Menu-itemLabel')
  ).map(l => l.textContent);

/** Choose workspace `name` in the Move to workspace submenu at `index` of the open row menu. */
function moveTo(index: number, name: string) {
  chooseMenuItem(index);
  const menus = document.querySelectorAll('.jp-WorkspaceManager-menu');
  const submenu = menus[menus.length - 1];
  const labels = Array.from(submenu.querySelectorAll('.lm-Menu-itemLabel'));
  // the keyboard opens a submenu with its first item active
  for (let i = labels.findIndex(l => l.textContent === name); i > 0; i--) {
    pressKey(submenu, 40); // ArrowDown
  }
  pressKey(submenu, 13); // Enter
}

/** The shell moves its current tab, which it does on the focus event. */
function current(app: any, widget: Widget | null) {
  app.shell.currentWidget = widget;
  app.shell.currentChanged.emit({ oldValue: null, newValue: widget });
}

/** A tab of this window showing `path`, attached, holding a focusable element; `notebook` makes it a notebook's. */
function liveTab(path: string, notebook = false) {
  const tab = new Widget();
  (tab as any).context = { path };
  tab.title.label = path;
  if (notebook) {
    tab.addClass('jp-NotebookPanel');
  }
  const input = tab.node.appendChild(document.createElement('input'));
  Widget.attach(tab, document.body);
  return { tab, input };
}

/**
 * A tab of this window showing an editor at `path`, its scroller at `scroll`
 * and its cursor at `cursor`.
 */
function liveEditor(path: string, scroll = 0, cursor = { line: 2, column: 4 }) {
  const { tab, input } = liveTab(path);
  const scrollDOM = document.createElement('div');
  scrollDOM.scrollTop = scroll;
  const setCursorPosition = jest.fn();
  (tab as any).content = {
    editor: {
      getCursorPosition: () => cursor,
      setCursorPosition,
      editor: { scrollDOM }
    }
  };
  return { tab, input, scrollDOM, setCursorPosition };
}

/** A tab of this window showing a rendered markdown page at `path`, its scroller at `scroll`. */
function liveMarkdown(path: string, scroll = 0) {
  const { tab, input } = liveTab(path);
  const content = new Widget();
  content.addClass('jp-MarkdownViewer');
  (tab as any).content = content;
  const scrolled = document.createElement('div');
  scrolled.className = 'jp-RenderedMarkdown';
  scrolled.scrollTop = scroll;
  tab.node.appendChild(scrolled);
  return { tab, input, scrolled };
}

/**
 * A native dragstart whose dataTransfer is a stub: the card header drag stays
 * native (ACC-DRAG-323-TEXT-DROP), and jsdom has no DataTransfer or DragEvent,
 * so the stub records every setData call and the MIME types the handler set.
 */
function dragStart(element: Element) {
  const data = new Map<string, string>();
  const transfer = {
    effectAllowed: 'none',
    calls: [] as [string, string][],
    get types(): string[] {
      return Array.from(data.keys());
    },
    setData(type: string, value: string) {
      transfer.calls.push([type, value]);
      data.set(type, value);
    },
    getData(type: string) {
      return data.get(type) ?? '';
    }
  };
  const event = new Event('dragstart', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  element.dispatchEvent(event);
  return transfer;
}

/** The drag handle of the row keyed `key` under `root`. */
const rowDrag = (root: ParentNode, key: string) =>
  root.querySelector<HTMLElement>(
    `[data-row-key="${key}"] .jp-WorkspaceManager-rowDrag`
  );

/**
 * A row drag: a mousedown on the icon handle, a document mousemove past the
 * 4 px threshold and the mouseup; returns the MimeData the Lumino Drag was
 * built with, or null when no drag started (ACC-DRAG-319-FILE-PATH). jsdom
 * cannot run Drag.start, so it is stubbed and the drag object read instead.
 */
function rowDragStart(handle: HTMLElement, dx = 8): MimeData | null {
  let mimeData: MimeData | null = null;
  const start = jest
    .spyOn(Drag.prototype, 'start')
    .mockImplementation(function (this: Drag) {
      mimeData = this.mimeData;
      return Promise.resolve('none' as const);
    });
  handle.dispatchEvent(
    new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 10,
      clientY: 10
    })
  );
  document.dispatchEvent(
    new MouseEvent('mousemove', {
      bubbles: true,
      clientX: 10 + dx,
      clientY: 10
    })
  );
  document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  start.mockRestore();
  return mimeData;
}

const dialogText = () => document.querySelector('.jp-Dialog')?.textContent;
const dialogBody = () => document.querySelector('.jp-Dialog-body')?.textContent;

const $ = (panel: Widget, selector: string) =>
  panel.node.querySelector<HTMLElement>(selector);
const $$ = (panel: Widget, selector: string) =>
  Array.from(panel.node.querySelectorAll<HTMLElement>(selector));
const card = (panel: Widget, key: string) => $(panel, `[data-key="${key}"]`)!;
/** The workspace cards, top to bottom. */
const order = (panel: Widget) =>
  $$(panel, '[data-workspace]').map(c => c.dataset.workspace);
const header = (panel: Widget, key: string) =>
  card(panel, key).querySelector<HTMLElement>(
    '.jp-WorkspaceManager-cardHeader'
  )!;
/** Open the workspace menu: a right-click on the card header, which carries no ... button (ACC-ACCORD-283-NO-DOTS). */
const openMenu = (panel: Widget, key: string) =>
  header(panel, key).dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      button: 2,
      clientX: 8,
      clientY: 8
    })
  );
/** The triangle of a card: it opens or closes the card. */
const triangle = (panel: Widget, key: string) =>
  header(panel, key).querySelector<HTMLElement>('.jp-WorkspaceManager-caret')!;
/** A section of the panel: workspaces, kernels, terminals or servers. */
const section = (panel: Widget, key: string) =>
  $(panel, `[data-section="${key}"]`);
const sectionHeader = (panel: Widget, key: string) =>
  section(panel, key)!.querySelector<HTMLElement>(
    '.jp-WorkspaceManager-sectionHeader'
  )!;
const sectionBody = (panel: Widget, key: string) =>
  section(panel, key)!.querySelector<HTMLElement>(
    '.jp-WorkspaceManager-sectionBody'
  )!;
const sectionCount = (panel: Widget, key: string) =>
  section(panel, key)!.querySelector<HTMLElement>(
    '.jp-WorkspaceManager-sectionCount'
  )!.textContent;
/** Open a section through its header, as a click does; its body. */
const openSection = (panel: Widget, key: string) => {
  if (sectionHeader(panel, key).getAttribute('aria-expanded') !== 'true') {
    sectionHeader(panel, key).click();
  }
  return sectionBody(panel, key);
};

/**
 * Lay the harmonica out as a browser does: the list column `list` px, each band
 * 22 px, and `rows` px of rows in the open list. jsdom lays nothing out, so the
 * panel's fractional measurement answers from these stubs; the resize re-measures.
 */
function harmonicaLayout(panel: Widget, list: number, rows: number): void {
  const listNode = $(panel, '.jp-WorkspaceManager-list')!;
  listNode.getBoundingClientRect = () => ({ height: list }) as DOMRect;
  for (const s of $$(panel, '.jp-WorkspaceManager-section')) {
    s.getBoundingClientRect = () => ({ height: 22 }) as DOMRect;
  }
  for (const b of $$(panel, '.jp-WorkspaceManager-sectionBody')) {
    b.getBoundingClientRect = () => ({ height: 0 }) as DOMRect;
    Object.defineProperty(b, 'scrollHeight', {
      value: rows,
      configurable: true
    });
  }
  MessageLoop.sendMessage(panel, Widget.ResizeMessage.UnknownSize);
}

/** A wheel event over the panel, as the harmonica's global gesture sees it. */
function wheel(
  panel: Widget,
  deltaY: number,
  deltaMode = 0,
  deltaX = 0,
  timeStamp = Date.now()
): WheelEvent {
  const event = new WheelEvent('wheel', {
    deltaY,
    deltaMode,
    deltaX,
    cancelable: true,
    bubbles: true
  });
  Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  panel.node.dispatchEvent(event);
  return event;
}

/** The steps, the lift and the coast-out event that starts a glide over the panel. */
async function glide(panel: Widget): Promise<HTMLElement> {
  const body = sectionBody(panel, 'workspaces');
  wheel(panel, 40);
  await jest.advanceTimersByTimeAsync(16);
  wheel(panel, 30);
  await jest.advanceTimersByTimeAsync(16);
  wheel(panel, 20);
  await jest.advanceTimersByTimeAsync(16);
  wheel(panel, 0);
  await jest.advanceTimersByTimeAsync(16);
  wheel(panel, 10);
  await jest.advanceTimersByTimeAsync(16);
  expect(body.scrollTop).toBeGreaterThan(90);
  return body;
}
/** The power button of a section's header: Shut down on KERNELS and TERMINALS, Shut down all on LANGUAGE SERVERS. */
const bandPower = (panel: Widget, key: string) =>
  Array.from(sectionHeader(panel, key).querySelectorAll('button')).find(
    b =>
      b.getAttribute('aria-label') === 'Shut down' ||
      b.getAttribute('aria-label') === 'Shut down all'
  )!;
/** The clean eraser of the TERMINALS or KERNELS band (ACC-PANEL-327-TERM-CLEAN, ACC-PANEL-328-KERNEL-CLEAN). */
const bandEraser = (panel: Widget, key: 'terminals' | 'kernels') =>
  Array.from(sectionHeader(panel, key).querySelectorAll('button')).find(
    b => b.getAttribute('aria-label') === `Clean up ${key}`
  )! as HTMLButtonElement;
/** Shut a section down: KERNELS and TERMINALS open their menu, where Shut down all is the first entry; LANGUAGE SERVERS opens its dialog directly. */
const shutDownAll = (panel: Widget, key: string) => {
  bandPower(panel, key).click();
  if (key !== 'servers') {
    chooseMenuItem(0); // Shut down all
  }
};
/** The clear-console button of the WORKSPACES band. */
const cleanButton = (panel: Widget) =>
  Array.from(
    sectionHeader(panel, 'workspaces').querySelectorAll('button')
  ).find(b => b.getAttribute('aria-label') === 'Clean up workspaces')!;
const refreshButton = (panel: Widget) =>
  $(panel, 'button[aria-label="Refresh"]') as HTMLButtonElement;

afterEach(() => {
  panels.forEach(p => p.dispose());
  panels = [];
  document.body.innerHTML = '';
  jest.useRealTimers();
  jest.restoreAllMocks();
  // the open state of the sections is kept here
  localStorage.clear();
  // so are the file positions across a switch
  sessionStorage.clear();
});

describe('panel', () => {
  it('ACC-PANEL-4-OTHERS: sections of other extensions are not listed: the panel shows the workspace cards and the Kernels, Terminals and Language servers sections only', async () => {
    const managers = new RunningSessionManagers();
    managers.add(manager('Debug sessions', ['debug-a', 'debug-b']));
    managers.add(manager('Language servers', ['pylsp (python)']));
    for (const name of ['Open Tabs', 'Kernels', 'Terminals', 'Workspaces']) {
      managers.add(manager(name, [`item of ${name}`]));
    }
    const { panel } = await mount(standard(), { managers });

    expect($$(panel, '[data-section]').map(s => s.dataset.section)).toEqual([
      'workspaces',
      'kernels',
      'terminals',
      'servers'
    ]);
    const text = panel.node.textContent!;
    expect(text).not.toContain('DEBUG SESSIONS');
    expect(text).not.toContain('debug-a');
    expect(text).not.toContain('item of');
    // the replaced sections' own items are not shown either
    expect(text).not.toContain('OTHER SESSIONS');
  });

  it('ACC-LISTS-158-LANG-LISTED: language servers are listed in the LANGUAGE SERVERS section, never inside a workspace card', async () => {
    const managers = new RunningSessionManagers();
    managers.add(
      manager('Language servers', ['pylsp (python)', 'bash-lsp (bash)'])
    );
    const { panel } = await mount(standard(), { managers });

    expect(sectionHeader(panel, 'servers').textContent).toContain(
      'LANGUAGE SERVERS'
    );
    expect(sectionCount(panel, 'servers')).toBe('(2)');
    // no workspace card holds a language server
    for (const key of ['w:default', 'w:auto-6']) {
      expect(card(panel, key).textContent).not.toContain('pylsp');
    }
    const body = openSection(panel, 'servers');
    const rows = Array.from(
      body.querySelectorAll<HTMLElement>('.jp-WorkspaceManager-row')
    );
    expect(rows.map(r => r.textContent)).toEqual([
      'pylsp (python)',
      'bash-lsp (bash)'
    ]);
    // ACC-PANEL-185: the label gives the id and the language, one per line
    expect(rows.map(r => r.title)).toEqual(['pylsp\npython', 'bash-lsp\nbash']);
  });

  it('ACC-LISTS-160-LANG-ONLY: the LANGUAGE SERVERS section shows when it holds a language server and no terminal or kernel is in no workspace', async () => {
    const server = standard();
    // the kernel of a notebook of auto-6; terminal 1 is in auto-6 already
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:1',
      'notebook:a.ipynb'
    ]);
    const managers = new RunningSessionManagers();
    managers.add(manager('Language servers', ['pylsp (python)']));
    const { panel } = await mount(server, { managers });

    // ACC-PANEL-193-SECTIONS-SHOWN: KERNELS and TERMINALS stay, listing auto-6's
    expect($$(panel, '[data-section]').map(s => s.dataset.section)).toEqual([
      'workspaces',
      'kernels',
      'terminals',
      'servers'
    ]);
    const body = openSection(panel, 'servers');
    expect(
      Array.from(
        body.querySelectorAll<HTMLElement>('.jp-WorkspaceManager-row')
      ).map(r => r.textContent)
    ).toEqual(['pylsp (python)']);
  });

  it('ACC-LISTS-161-LANG-ACTIONS: a language server row keeps its shutdown button; the section header Shut down all asks, then shuts all down', async () => {
    const managers = new RunningSessionManagers();
    const shutdown = jest.fn();
    const shutdownAll = jest.fn();
    managers.add({
      ...manager('Language servers', []),
      running: () => [
        { label: () => 'pylsp (python)', icon: () => '', shutdown }
      ],
      shutdownAll,
      shutdownLabel: 'Shut Down',
      shutdownAllLabel: 'Shut Down All',
      shutdownAllConfirmationText:
        'Are you sure you want to permanently shut down all running language servers?'
    });
    const { panel } = await mount(standard(), { managers });

    openSection(panel, 'servers')
      .querySelector<HTMLElement>('button[aria-label="Shut Down"]')!
      .click();
    expect(shutdown).toHaveBeenCalledTimes(1);

    const all = bandPower(panel, 'servers');
    all.click();
    await waitForDialog();
    expect(dialogText()).toContain('shut down all running language servers?');
    await dismissDialog();
    await settle();
    expect(shutdownAll).not.toHaveBeenCalled();
    all.click();
    await dangerDialog();
    await settle();
    expect(shutdownAll).toHaveBeenCalledTimes(1);
  });

  /** The clean-up example of DQ-22: this window's workspace holds two tabs, two terminals and a kernel, iconprobe2 is deleted and auto-6 is kept by another window. */
  function cleanup(): IServer {
    return {
      workspaces: [
        workspace('default', 1),
        workspace('iconprobe2', 30, ['notebook:notebooks/probe.ipynb']),
        workspace('auto-6', 60 * 24 * 3, ['terminal:1'])
      ],
      records: {},
      terminals: [
        { name: '7', last_activity: iso(0), process: 'vim' },
        { name: '11', last_activity: iso(0), process: 'htop' },
        { name: '1', last_activity: iso(0), process: 'claude' }
      ],
      kernels: [
        {
          id: 'k1',
          name: 'python3',
          last_activity: iso(5),
          execution_state: 'idle',
          connections: 0
        }
      ],
      sessions: [
        {
          id: 's1',
          name: 'design.ipynb',
          path: 'notebooks/design.ipynb',
          type: 'notebook',
          kernel: { id: 'k1', name: 'python3' }
        }
      ],
      presence: ['auto-6']
    };
  }

  /** The live tabs of this window for `cleanup`: a document, a notebook with its kernel and two terminals. */
  function cleanupWidgets(): Widget[] {
    const doc = new Widget();
    (doc as any).context = { path: 'docs/README.md' };
    doc.title.label = 'README.md';
    const notebook = new Widget();
    notebook.title.label = 'design.ipynb';
    (notebook as any).context = { path: 'notebooks/design.ipynb' };
    (notebook as any).hasClass = (name: string) => name === 'jp-NotebookPanel';
    const terminal = (name: string) => {
      const tab = new Widget();
      (tab as any).content = {
        hasClass: (name: string) => name === 'jp-Terminal',
        session: { name }
      };
      return tab;
    };
    return [doc, notebook, terminal('7'), terminal('11')];
  }

  it('ACC-ACCORD-221-CLEAN-BUTTON: the WORKSPACES band ends with Clean up workspaces, disabled while nothing would change and enabled by another workspace, a tab or a language server', async () => {
    const alone = (): IServer => ({
      workspaces: [workspace('default', 1)],
      records: {},
      terminals: [],
      kernels: [],
      sessions: []
    });
    const empty = await mount(alone());
    const button = cleanButton(empty.panel);
    expect(button.getAttribute('aria-label')).toBe('Clean up workspaces');
    expect(button.disabled).toBe(true);

    // a workspace to delete
    const second = await mount({
      ...alone(),
      workspaces: [workspace('default', 1), workspace('other', 2)]
    });
    expect(cleanButton(second.panel).disabled).toBe(false);

    // a tab this window's workspace holds
    const doc = new Widget();
    (doc as any).context = { path: 'docs/README.md' };
    doc.title.label = 'README.md';
    const third = await mount(alone(), { live: [doc] });
    expect(cleanButton(third.panel).disabled).toBe(false);

    // a running language server
    const managers = new RunningSessionManagers();
    managers.add(manager('Language servers', ['pylsp (python)']));
    const fourth = await mount(alone(), { managers });
    expect(cleanButton(fourth.panel).disabled).toBe(false);
  });

  it('ACC-PANEL-297-NEW-BAND: the WORKSPACES header carries New workspace immediately before the eraser, and the toolbar carries none', async () => {
    const { panel } = await mount(standard());
    expect(
      Array.from(
        sectionHeader(panel, 'workspaces').querySelectorAll('button')
      ).map(b => b.getAttribute('aria-label'))
    ).toEqual(['New workspace', 'Clean up workspaces']);
    expect(
      panel.toolbar.node.querySelector('[aria-label="New workspace"]')
    ).toBeNull();
  });

  it('ACC-ACCORD-16-ROTATION: the load gives a workspace without a colour the colour after the last given, skipping the colour of the card before it, and a stored colour stays', async () => {
    const server = standard();
    server.workspaces.push(workspace('auto-5', 60));
    server.workspaces.push(workspace('auto-7', 30));
    server.records = {
      '/last-colour': 'sky',
      'auto-5': { colour: 'sky', position: 0 },
      'auto-6': { colour: 'lavender', position: 1 }
    };
    const { panel } = await mount(server);
    // auto-7 sorts after auto-6, so its card takes the colour after sky that
    // is not its neighbour's lavender: rose
    expect(order(panel)).toEqual(['auto-5', 'auto-6', 'auto-7', 'default']);
    expect(server.records['auto-7'].colour).toBe('rose');
    expect(server.records['auto-7'].colour).not.toBe('lavender');
    expect(card(panel, 'w:auto-7').classList.contains('jp-mod-rose')).toBe(
      true
    );
    expect(card(panel, 'w:auto-7').classList.contains('jp-mod-lavender')).toBe(
      false
    );
    // the stored colours of the cards before it stay
    expect(server.records['auto-5'].colour).toBe('sky');
    expect(server.records['auto-6'].colour).toBe('lavender');
  });

  it('ACC-ACCORD-16-ROTATION: the + button gives a new workspace a colour other than the last card colour', async () => {
    const server = standard();
    server.workspaces = [
      workspace('default', 1),
      workspace('auto-5', 60),
      workspace('auto-6', 60 * 24 * 3, ['terminal:1', 'editor:docs/README.md'])
    ];
    // auto-6 sorts last: its lavender is the colour the new card must skip
    server.records = {
      '/last-colour': 'sky',
      default: { colour: 'sky', position: 1 },
      'auto-5': { colour: 'sky', position: 0 },
      'auto-6': { colour: 'lavender', position: 2 }
    };
    const { panel } = await mount(server);
    const ask = jest
      .spyOn(dialogs, 'newWorkspaceDialog')
      .mockResolvedValue({ name: 'auto-8', purpose: '' });
    await (panel as any).newWorkspace();
    expect(ask).toHaveBeenCalledTimes(1);
    // the new card goes last, after auto-6: its colour is the one after sky
    // that is not its neighbour's lavender, rose
    expect(server.records['auto-8'].colour).toBe('rose');
    expect(server.records['auto-8'].colour).not.toBe('lavender');
  });

  it("ACC-ACCORD-16-ROTATION: the load gives the workspace after a hidden card the colour after the last given, skipping the hidden card's colour, and the + button gives a new workspace the colour after the last card, not that card's", async () => {
    const server = standard();
    server.workspaces.push(workspace('auto-5', 60));
    server.workspaces.push(workspace('auto-7', 30));
    // auto-6 hides between auto-5 and auto-7: its lavender is what auto-7 must skip
    server.records = {
      '/last-colour': 'sky',
      default: { colour: 'mint', position: 0 },
      'auto-5': { colour: 'sky', position: 1 },
      'auto-6': { colour: 'lavender', position: 2, hidden: true },
      'auto-7': { position: 3 }
    };
    const { panel } = await mount(server);
    // the hidden auto-6 shows no card; it still takes part in the colour order
    expect(order(panel)).toEqual(['default', 'auto-5', 'auto-7']);
    // auto-7 sorts after auto-6, so its card takes the colour after sky that
    // is not its hidden neighbour's lavender: rose
    expect(server.records['auto-7'].colour).toBe('rose');
    expect(server.records['auto-7'].colour).not.toBe('lavender');
    // the stored colours of the cards around it stay
    expect(server.records['auto-5'].colour).toBe('sky');
    expect(server.records['auto-6'].colour).toBe('lavender');
    const ask = jest
      .spyOn(dialogs, 'newWorkspaceDialog')
      .mockResolvedValue({ name: 'auto-8', purpose: '' });
    await (panel as any).newWorkspace();
    expect(ask).toHaveBeenCalledTimes(1);
    // the new card goes last, after auto-7: its colour is the one after rose,
    // not its predecessor's rose: peach
    expect(server.records['auto-8'].colour).toBe('peach');
    expect(server.records['auto-8'].colour).not.toBe('rose');
  });

  it('ACC-ACCORD-222-CLEAN-DIALOG: the clear-console button asks with a dialog titled Clean up workspaces that counts the workspaces and names each one, what it holds and its outcome, Clean up at the far left and Cancel at the right', async () => {
    const { panel, fake } = await mount(cleanup(), { live: cleanupWidgets() });
    cleanButton(panel).click();
    await waitForDialog();

    const dialog = document.querySelector('.jp-Dialog')!;
    expect(dialog.querySelector('.jp-Dialog-header')!.textContent).toBe(
      'Clean up workspaces'
    );
    expect(
      dialog.querySelector('.jp-WorkspaceManager-cleanupSummary')!.textContent
    ).toBe(
      'Clean up 3 workspaces? 1 is deleted, default is emptied, and auto-6 is kept because another window shows it.'
    );
    const rows = new Map(
      Array.from(
        dialog.querySelectorAll<HTMLElement>('.jp-WorkspaceManager-cleanupRow')
      ).map(row => [
        row.querySelector('.jp-WorkspaceManager-cleanupName')!.textContent!,
        {
          outcome: row.querySelector('.jp-WorkspaceManager-cleanupOutcome')!
            .textContent,
          holds: Array.from(
            row.querySelectorAll<HTMLElement>(
              '.jp-WorkspaceManager-cleanupHolds'
            )
          ).map(hold => hold.textContent)
        }
      ])
    );
    expect(rows.get('default')).toEqual({
      outcome: 'emptied',
      holds: [
        'Tabs: docs/README.md, notebooks/design.ipynb',
        'Terminals: terminal 7, terminal 11',
        `Kernels: ${PYTHON} (design.ipynb)`
      ]
    });
    expect(rows.get('iconprobe2')).toEqual({
      outcome: 'deleted',
      holds: ['Tabs: notebooks/probe.ipynb', 'Terminals: none', 'Kernels: none']
    });
    expect(rows.get('auto-6')).toEqual({
      outcome: 'kept',
      holds: ['Tabs: none', 'Terminals: terminal 1', 'Kernels: none']
    });
    // one line after the rows says the language servers restart on demand
    const notes = Array.from(
      dialog.querySelectorAll<HTMLElement>('.jp-WorkspaceManager-cleanupNote'),
      note => note.textContent
    );
    expect(notes).toEqual(['Language servers restart on demand']);

    const buttons = Array.from(
      dialog.querySelectorAll<HTMLElement>('.jp-Dialog-button')
    );
    expect(buttons.map(b => b.textContent)).toEqual(['Clean up', 'Cancel']);
    expect(buttons[0].classList).toContain('jp-WorkspaceManager-danger');
    expect(buttons[1].classList).toContain('jp-WorkspaceManager-secondary');

    // nothing happens without the confirmation
    await dismissDialog();
    await settle();
    expect(
      fake.log.filter(l => l.startsWith('DELETE /lab/api/workspaces/'))
    ).toEqual([]);

    // the line is unconditional: a confirmation with no kept workspace says it too
    const unkept = cleanup();
    unkept.presence = [];
    const second = await mount(unkept, { live: cleanupWidgets() });
    cleanButton(second.panel).click();
    await waitForDialog();
    expect(
      document.querySelector<HTMLElement>('.jp-WorkspaceManager-cleanupNote')
        ?.textContent
    ).toBe('Language servers restart on demand');
    await dismissDialog();
    await settle();
  });

  it('ACC-ACCORD-222-CLEAN-NAME: the clean-up dialog carries an accessible name, which apputils gives only a string body', async () => {
    const { panel } = await mount(cleanup(), { live: cleanupWidgets() });
    cleanButton(panel).click();
    await waitForDialog();

    expect(
      document.querySelector('.jp-Dialog')!.getAttribute('aria-label')
    ).toBe('Clean up workspaces');

    await dismissDialog();
    await settle();
  });

  it('DEF-PANEL-56-ABSENT-BROOM: without the server extension the clear-console button refuses before the dialog and deletes nothing', async () => {
    const server = { ...standard(), absent: true };
    const { panel, log } = await mount(server);
    expect(card(panel, 'w:auto-6')).toBeTruthy();

    cleanButton(panel).click();
    await waitForDialog();
    expect(dialogText()).toContain(
      'Clean up needs the server extension: it cannot tell which workspaces another window shows.'
    );

    await dismissDialog();
    await settle();
    expect(
      log.filter(l => l.startsWith('DELETE /lab/api/workspaces/'))
    ).toEqual([]);
    expect(card(panel, 'w:auto-6')).toBeTruthy();
  });

  it('DEF-PANEL-58-ABSENT-MENU: without the server extension Clear workspace refuses', async () => {
    const { panel } = await mount({ ...standard(), absent: true });
    openMenu(panel, 'w:auto-6');
    chooseMenuItem(2); // Clear workspace
    await waitForDialog();
    expect(dialogText()).toContain(
      'Clear workspace is refused: the server extension is not available, so the panel cannot tell which workspaces another window shows.'
    );
    await dismissDialog();
    await settle();
  });

  it('DEF-PANEL-58-ABSENT-MENU: without the server extension Close tab refuses', async () => {
    const { panel } = await mount({ ...standard(), absent: true });
    triangle(panel, 'w:auto-6').click();
    await settle();
    const row = Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    ).find(r => r.textContent!.includes('README.md'))!;
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    chooseMenuItem(0); // Close tab
    await waitForDialog();
    expect(dialogText()).toContain(
      'Close tab is refused: the server extension is not available, so the panel cannot tell which workspaces another window shows.'
    );
    await dismissDialog();
    await settle();
  });

  it('DEF-PANEL-58-ABSENT-MENU: without the server extension Delete issues no delete', async () => {
    const { panel, log } = await mount({ ...standard(), absent: true });
    log.length = 0;
    openMenu(panel, 'w:auto-6');
    // Open workspace, Open in new browser tab, Clear workspace, Set description...,
    // Colour, Hide workspace, Move down, Delete workspace
    chooseMenuItem(7);
    // the first Enter arms Confirm delete, the second deletes
    const menu = document.querySelector<HTMLElement>(
      '.jp-WorkspaceManager-menu'
    )!;
    const enter = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true
    });
    Object.defineProperty(enter, 'keyCode', { value: 13 });
    menu.dispatchEvent(enter);
    await settle();
    expect(
      log.filter(l => l.startsWith('DELETE /lab/api/workspaces/'))
    ).toEqual([]);
    expect(card(panel, 'w:auto-6')).toBeTruthy();
    await waitForDialog();
    expect(dialogText()).toContain(
      'Delete workspace is refused: the server extension is not available, so the panel cannot tell which workspaces another window shows.'
    );
    await dismissDialog();
    await settle();
  });

  it('DEF-PANEL-58-ABSENT-MENU: without the server extension Open workspace still opens the workspace', async () => {
    const { panel } = await mount({ ...standard(), absent: true });
    const url = jest
      .spyOn(panel as any, '_url')
      .mockImplementation(() => '#opened-auto-6');
    openMenu(panel, 'w:auto-6');
    chooseMenuItem(0); // Open workspace
    await settle();
    expect(url).toHaveBeenCalledWith('auto-6');
  });

  it('ACC-ACCORD-223-CLEAN-ACTION: the confirmation deletes every other workspace and empties this one, closing its tabs and shutting down its terminals, kernels and language servers', async () => {
    const managers = new RunningSessionManagers();
    const shutdownAll = jest.fn();
    managers.add({
      ...manager('Language servers', ['pylsp (python)']),
      shutdownAll
    });
    const { panel, app, fake } = await mount(cleanup(), {
      live: cleanupWidgets(),
      managers
    });
    const closeAll = jest.fn();
    app.commands.addCommand('application:close-all', {
      execute: closeAll
    });

    cleanButton(panel).click();
    await waitForDialog();
    await dangerDialog();
    await settle();

    // every workspace but this one and the one another window shows
    expect(
      fake.log.filter(l => l.startsWith('DELETE /lab/api/workspaces/'))
    ).toEqual(['DELETE /lab/api/workspaces/iconprobe2']);
    expect(closeAll).toHaveBeenCalledTimes(1);
    expect(
      app.serviceManager.terminals.shutdown.mock.calls.map((c: any[]) => c[0])
    ).toEqual(['7', '11']);
    expect(app.serviceManager.kernels.shutdown).toHaveBeenCalledWith('k1');
    expect(shutdownAll).toHaveBeenCalledTimes(1);
  });

  it('ACC-ACCORD-223-CLEAN-ACTION: a terminal that ended mid-clean-up does not stop the kernel, language-server and tab shutdowns', async () => {
    const managers = new RunningSessionManagers();
    const shutdownAll = jest.fn();
    managers.add({
      ...manager('Language servers', ['pylsp (python)']),
      shutdownAll
    });
    const { panel, app } = await mount(cleanup(), {
      live: cleanupWidgets(),
      managers
    });
    const closeAll = jest.fn();
    app.commands.addCommand('application:close-all', { execute: closeAll });
    // terminal 7 ended while the dialog was open: the server answers its shutdown with 404
    app.serviceManager.terminals.shutdown.mockImplementation(
      async (name: string) => {
        if (name === '7') {
          throw new Error('Terminal not found');
        }
      }
    );

    cleanButton(panel).click();
    await waitForDialog();
    await dangerDialog();
    await settle();

    expect(app.serviceManager.kernels.shutdown).toHaveBeenCalledWith('k1');
    expect(shutdownAll).toHaveBeenCalledTimes(1);
    expect(closeAll).toHaveBeenCalledTimes(1);
  });

  it('ACC-ACCORD-223-CLEAN-ACTION: a workspace created while the confirmation is open is not deleted', async () => {
    const server = cleanup();
    const { panel, fake, app } = await mount(server, {
      live: cleanupWidgets()
    });
    // the clean-up ends by closing this window's tabs
    app.commands.addCommand('application:close-all', { execute: jest.fn() });

    cleanButton(panel).click();
    await waitForDialog();
    // another window creates a workspace while the dialog waits for its answer
    server.workspaces.push(workspace('created-since', 1));
    await dangerDialog();
    await settle();

    expect(
      fake.log.filter(l => l.startsWith('DELETE /lab/api/workspaces/'))
    ).toEqual(['DELETE /lab/api/workspaces/iconprobe2']);
  });

  it('ACC-PANEL-207-BUTTON-ARROWS: ArrowDown and ArrowUp pressed on a row button move the focus between rows; Enter and Space on the button stay with it and do not open the row', async () => {
    const managers = new RunningSessionManagers();
    const shutdown = jest.fn();
    const open = jest.fn();
    managers.add({
      ...manager('Language servers', []),
      running: () => [
        { label: () => 'pylsp (python)', icon: () => '', shutdown, open },
        { label: () => 'bash-lsp (bash)', icon: () => '', shutdown, open }
      ],
      shutdownLabel: 'Shut Down'
    });
    const { panel } = await mount(standard(), { managers });
    const rows = Array.from(
      openSection(panel, 'servers').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    const button = (row: HTMLElement) =>
      row.querySelector<HTMLElement>('button')!;
    const key = (target: HTMLElement, name: string) =>
      target.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: name,
          bubbles: true,
          cancelable: true
        })
      );

    button(rows[0]).focus();
    key(button(rows[0]), 'ArrowDown');
    expect(document.activeElement).toBe(rows[1]);
    key(button(rows[1]), 'ArrowUp');
    expect(document.activeElement).toBe(rows[0]);

    // Enter and Space stay with the button: the row's own Enter does not open it
    button(rows[0]).focus();
    key(button(rows[0]), 'Enter');
    key(button(rows[0]), ' ');
    expect(open).not.toHaveBeenCalled();
    // the browser activates the button; its click shuts that server down and opens nothing
    button(rows[0]).click();
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
  });

  it('ACC-PANEL-157-OTHERS-ACTIONS: a row of the KERNELS and TERMINALS sections keeps its shutdown action, and each section header carries Shut down all', async () => {
    const server = standard();
    server.terminals.push({
      name: '9',
      last_activity: iso(0),
      process: 'htop'
    });
    const { panel, app } = await mount(server);

    // terminal 9, in no workspace: terminal 1 above it is auto-6's
    const terminals = openSection(panel, 'terminals');
    terminals
      .querySelectorAll<HTMLElement>('.jp-WorkspaceManager-row')[1]
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    chooseMenuItem(0); // Shut down terminal
    await settle();
    expect(app.serviceManager.terminals.shutdown).toHaveBeenCalledWith('9');

    const kernels = openSection(panel, 'kernels');
    kernels
      .querySelector<HTMLElement>('.jp-WorkspaceManager-row')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    chooseMenuItem(0); // Shut down kernel
    await settle();
    expect(app.serviceManager.kernels.shutdown).toHaveBeenCalledWith('k1');

    // the KERNELS and TERMINALS bands carry the Shut down menu; LANGUAGE SERVERS keeps Shut down all
    for (const key of ['kernels', 'terminals']) {
      const power = bandPower(panel, key);
      expect(power.getAttribute('aria-label')).toBe('Shut down');
      expect(power.title).toBe('Shut down');
    }
    expect(bandPower(panel, 'servers').getAttribute('aria-label')).toBe(
      'Shut down all'
    );
  });

  it('DEF-PANEL-10-SHARED-VIEW, DEF-PANEL-69-TABS-SAMEFILE: each open tab of one file has its own row and count; its click and Close tab act on that tab alone', async () => {
    // a third file whose name is the key the second view of a.md takes
    const views = ['a.md', 'a.md', 'a.md#2'].map((path, i) => {
      const view = new Widget();
      view.id = `view-${i}`;
      view.title.label = path;
      (view as any).context = { path };
      return view;
    });
    const closed = views.map(v => jest.spyOn(v, 'close'));
    const error = jest.spyOn(console, 'error');
    const { panel, app } = await mount(standard(), { live: views });
    header(panel, 'w:default').click();
    const rows = () =>
      card(panel, 'w:default').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      );
    expect(rows()).toHaveLength(3);
    expect(
      header(panel, 'w:default').querySelector('.jp-WorkspaceManager-count')!
        .textContent
    ).toBe('(3)');
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();

    rows().forEach((row, i) => {
      row.click();
      expect(app.shell.activateById).toHaveBeenLastCalledWith(`view-${i}`);
    });

    rows()[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    chooseMenuItem(0); // Close tab
    await settle();
    expect(closed.map(close => close.mock.calls.length)).toEqual([0, 1, 0]);
  });

  it('DEF-PANEL-11-SHUTDOWN-STALE: Shut down all shuts down the terminals running when the user confirms', async () => {
    const server = standard();
    // terminal 1 of auto-6 and two terminals in no workspace
    server.terminals.push(
      { name: '9', last_activity: iso(0), process: 'htop' },
      { name: '8', last_activity: iso(0), process: 'fish' }
    );
    const { panel, app } = await mount(server);
    openSection(panel, 'terminals');
    shutDownAll(panel, 'terminals');
    await waitForDialog();
    expect(dialogText()).toContain('Shut down 3 terminals.');
    // while the dialog is open, terminal 9 ends
    server.terminals = server.terminals.filter(t => t.name !== '9');
    await dangerDialog();
    await settle();
    expect(app.serviceManager.terminals.shutdown.mock.calls).toEqual([
      ['1'],
      ['8']
    ]);
    expect(app.serviceManager.kernels.shutdown).not.toHaveBeenCalled();
  });

  it('ACC-PANEL-193-SECTIONS-SHOWN: with no kernel, terminal or language server the four sections show in order, each says it is empty, and Shut down all is disabled', async () => {
    const server = standard();
    server.terminals = [];
    server.kernels = [];
    // no language server manager is registered
    const { panel } = await mount(server);
    expect($$(panel, '[data-section]').map(s => s.dataset.section)).toEqual([
      'workspaces',
      'kernels',
      'terminals',
      'servers'
    ]);
    for (const [key, text] of [
      ['kernels', 'No kernels'],
      ['terminals', 'No terminals'],
      ['servers', 'No language servers']
    ]) {
      expect(sectionCount(panel, key)).toBe('(0)');
      expect(bandPower(panel, key).disabled).toBe(true);
      expect(openSection(panel, key).textContent).toBe(text);
    }
  });

  it('ACC-PANEL-182-SECTION-HEADS, ACC-PANEL-229-EXCLUSIVE, overridden by ACC-PANEL-307-HARMONICA-LAYOUT and ACC-PANEL-312-HARMONICA-CLICK: WORKSPACES opens by default; a click opens a section at once, with no fold; a click on the open header leaves it open; a new panel keeps the state', async () => {
    const { panel } = await mount(standard());
    const expanded = (p: Widget) =>
      ['workspaces', 'kernels', 'terminals', 'servers'].map(key =>
        sectionHeader(p, key).getAttribute('aria-expanded')
      );
    expect(expanded(panel)).toEqual(['true', 'false', 'false', 'false']);
    expect($$(panel, '.jp-WorkspaceManager-sectionBody')).toHaveLength(1);
    sectionHeader(panel, 'kernels').click();
    // the click opens the section at once: only its body stays, no fold runs
    expect(expanded(panel)).toEqual(['false', 'true', 'false', 'false']);
    expect(
      section(panel, 'workspaces')!.querySelector(
        '.jp-WorkspaceManager-sectionBody'
      )
    ).toBeNull();
    expect($$(panel, '.jp-WorkspaceManager-sectionBody')).toHaveLength(1);
    expect(sectionBody(panel, 'kernels').scrollTop).toBe(0);
    sectionHeader(panel, 'terminals').click();
    expect(expanded(panel)).toEqual(['false', 'false', 'true', 'false']);
    // a click on the open header: the section stays open, never all four closed
    sectionHeader(panel, 'terminals').click();
    expect(expanded(panel)).toEqual(['false', 'false', 'true', 'false']);
    // the next page of this browser opens the same section
    const { panel: next } = await mount(standard());
    expect(expanded(next)).toEqual(['false', 'false', 'true', 'false']);
    sectionHeader(next, 'workspaces').click();
    expect(expanded(next)).toEqual(['true', 'false', 'false', 'false']);
    const { panel: again } = await mount(standard());
    expect(expanded(again)).toEqual(['true', 'false', 'false', 'false']);
  });

  it('ACC-PANEL-308-HARMONICA-WHEEL: the wheel over the panel scrolls the open list and is cancelled; a deltaY 0 and deltaX 0 event after steps reaches the reader and is not dropped, so the event after it glides instead of scrolling', async () => {
    const { panel } = await mount(standard());
    harmonicaLayout(panel, 200, 2000);
    const body = sectionBody(panel, 'workspaces');
    expect(wheel(panel, 40).defaultPrevented).toBe(true);
    expect(body.scrollTop).toBe(40);
    jest.useFakeTimers();
    try {
      // the lift is read and not cancelled
      expect(wheel(panel, 0).defaultPrevented).toBe(false);
      await jest.advanceTimersByTimeAsync(16);
      // the coast-out event after it is cancelled and moves nothing itself: the
      // glide moves the rows on
      const before = body.scrollTop;
      expect(wheel(panel, 10).defaultPrevented).toBe(true);
      expect(body.scrollTop).toBe(before);
      await jest.advanceTimersByTimeAsync(16);
      expect(body.scrollTop).toBeGreaterThan(before);
      await jest.advanceTimersByTimeAsync(200);
    } finally {
      jest.useRealTimers();
    }
  });

  it('ACC-PANEL-422-HARMONICA-STOPS: a press, a hide, a detach, a resize and a band click stop the glide', async () => {
    jest.useFakeTimers();
    try {
      // a press in the panel
      {
        const { panel } = await mount(standard());
        harmonicaLayout(panel, 200, 2000);
        const body = await glide(panel);
        body.dispatchEvent(
          new MouseEvent('mousedown', {
            bubbles: true,
            cancelable: true,
            button: 0
          })
        );
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        const resting = body.scrollTop;
        await jest.advanceTimersByTimeAsync(200);
        expect(body.scrollTop).toBe(resting);
      }
      // a hide
      {
        const { panel } = await mount(standard());
        harmonicaLayout(panel, 200, 2000);
        const body = await glide(panel);
        MessageLoop.sendMessage(panel, Widget.Msg.AfterHide);
        const resting = body.scrollTop;
        await jest.advanceTimersByTimeAsync(200);
        expect(body.scrollTop).toBe(resting);
      }
      // a detach
      {
        const { panel } = await mount(standard());
        harmonicaLayout(panel, 200, 2000);
        const body = await glide(panel);
        Widget.detach(panel);
        const resting = body.scrollTop;
        await jest.advanceTimersByTimeAsync(200);
        expect(body.scrollTop).toBe(resting);
      }
      // a resize
      {
        const { panel } = await mount(standard());
        harmonicaLayout(panel, 200, 2000);
        const body = await glide(panel);
        MessageLoop.sendMessage(panel, Widget.ResizeMessage.UnknownSize);
        const resting = body.scrollTop;
        await jest.advanceTimersByTimeAsync(200);
        expect(body.scrollTop).toBe(resting);
      }
      // a band click opens its section at once and stops the glide
      {
        const { panel } = await mount(standard());
        harmonicaLayout(panel, 200, 2000);
        await glide(panel);
        sectionHeader(panel, 'kernels').click();
        expect(
          sectionHeader(panel, 'kernels').getAttribute('aria-expanded')
        ).toBe('true');
        const kernels = sectionBody(panel, 'kernels');
        expect(kernels.scrollTop).toBe(0);
        await jest.advanceTimersByTimeAsync(200);
        expect(kernels.scrollTop).toBe(0);
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('ACC-PANEL-423-HARMONICA-REDRAW: a refresh that lands during a glide waits, then draws where the rows rest', async () => {
    jest.useFakeTimers();
    try {
      const server = standard();
      const { panel } = await mount(server);
      harmonicaLayout(panel, 200, 4000);
      const body = await glide(panel);
      // a change read now waits: a redraw would replace the viewports under the glide
      server.workspaces.push(workspace('second', 60));
      const refreshing = panel.refresh();
      await jest.advanceTimersByTimeAsync(16);
      expect($(panel, '[data-workspace="second"]')).toBeNull();
      const gliding = body.scrollTop;
      await jest.advanceTimersByTimeAsync(16);
      expect(body.scrollTop).toBeGreaterThan(gliding);
      // no let-go event comes: the coast stop ends the glide, and the held-back
      // redraw runs with the rows where they came to rest
      await jest.advanceTimersByTimeAsync(200);
      expect($(panel, '[data-workspace="second"]')).not.toBeNull();
      const rested = sectionBody(panel, 'workspaces').scrollTop;
      await jest.advanceTimersByTimeAsync(100);
      expect(sectionBody(panel, 'workspaces').scrollTop).toBe(rested);
      await jest.advanceTimersByTimeAsync(500);
      await refreshing;
    } finally {
      jest.useRealTimers();
    }
  });

  it('ACC-PANEL-423-HARMONICA-REDRAW: a refresh between the events of a swipe keeps the glide and the coast state', async () => {
    jest.useFakeTimers();
    try {
      const server = standard();
      const { panel } = await mount(server);
      harmonicaLayout(panel, 200, 4000);
      const body = sectionBody(panel, 'workspaces');
      // two events of a swipe; nothing animates between them
      wheel(panel, 40);
      await jest.advanceTimersByTimeAsync(16);
      wheel(panel, 30);
      await jest.advanceTimersByTimeAsync(16);
      expect(body.scrollTop).toBe(70);
      // a redraw is no press: it draws the rows where the swipe left them and
      // keeps the swipe's coast state
      server.workspaces.push(workspace('second', 60));
      const refreshing = panel.refresh();
      await jest.advanceTimersByTimeAsync(16);
      expect($(panel, '[data-workspace="second"]')).not.toBeNull();
      expect(body.scrollTop).toBe(70);
      // the rest of the same swipe scrolls and the lift starts its glide
      wheel(panel, 20);
      await jest.advanceTimersByTimeAsync(16);
      wheel(panel, 0);
      await jest.advanceTimersByTimeAsync(16);
      wheel(panel, 10);
      await jest.advanceTimersByTimeAsync(16);
      expect(body.scrollTop).toBeGreaterThan(90);
      await jest.advanceTimersByTimeAsync(300);
      await jest.advanceTimersByTimeAsync(500);
      await refreshing;
    } finally {
      jest.useRealTimers();
    }
  });

  it('ACC-PANEL-208-SECTION-STORE: a localStorage that throws, or an unreadable stored state, opens WORKSPACES alone, and a click opens one section and closes the other', async () => {
    const expanded = (p: Widget) =>
      ['workspaces', 'kernels', 'terminals', 'servers'].map(key =>
        sectionHeader(p, key).getAttribute('aria-expanded')
      );
    const failing = [
      jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('denied');
      }),
      jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('denied');
      })
    ];
    const { panel } = await mount(standard());
    expect(expanded(panel)).toEqual(['true', 'false', 'false', 'false']);
    sectionHeader(panel, 'kernels').click();
    expect(expanded(panel)).toEqual(['false', 'true', 'false', 'false']);
    failing.forEach(spy => spy.mockRestore());

    for (const stored of ['{', '{"kernels": false}']) {
      localStorage.setItem(
        '@stellarshenson/jupyterlab-workspace-manager-extension:closed-sections',
        stored
      );
      const { panel: other } = await mount(standard());
      expect(expanded(other)).toEqual(['true', 'false', 'false', 'false']);
      sectionHeader(other, 'servers').click();
      expect(expanded(other)).toEqual(['false', 'false', 'false', 'true']);
    }
  });

  it('ACC-ACCORD-317-CARD-STORE: the stored-cards reader takes a JSON array of strings only; the writer adds or removes one id on the value it reads and leaves it as it was when the write throws', () => {
    const key =
      '@stellarshenson/jupyterlab-workspace-manager-extension:open-cards';
    // a missing value, an unreadable one, and one that is not an array of strings: no id
    expect(storedCards()).toEqual([]);
    for (const stored of ['{', '5', '[1]']) {
      localStorage.setItem(key, stored);
      expect(storedCards()).toEqual([]);
    }
    localStorage.setItem(key, '["a","b"]');
    expect(storedCards()).toEqual(['a', 'b']);

    // the writer changes one id on the value it reads
    keepCard('c', true);
    expect(storedCards()).toEqual(['a', 'b', 'c']);
    keepCard('a', false);
    expect(storedCards()).toEqual(['b', 'c']);
    keepCard('b', true);
    expect(storedCards()).toEqual(['c', 'b']);

    // a read that throws is no id, and the writer does not throw
    const read = jest
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementation(() => {
        throw new Error('denied');
      });
    expect(storedCards()).toEqual([]);
    expect(() => keepCard('d', true)).not.toThrow();
    read.mockRestore();

    // a write that throws leaves the stored value as it was
    localStorage.setItem(key, '["b"]');
    const write = jest
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('denied');
      });
    expect(() => keepCard('d', true)).not.toThrow();
    write.mockRestore();
    expect(storedCards()).toEqual(['b']);
  });

  it('ACC-LISTS-194-ALL-TERMINALS, ACC-LISTS-195-ALL-KERNELS: TERMINALS and KERNELS list what a workspace holds too; such a row acts as in its card; the card counts stay', async () => {
    const server = standard();
    // terminal 2 open in this window; the kernel's notebook is in auto-6
    server.terminals.push({ name: '2', last_activity: iso(0), process: 'vim' });
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:1',
      'notebook:a.ipynb'
    ]);
    const tab = new Widget();
    tab.id = 'terminal-2';
    (tab as any).content = {
      hasClass: (name: string) => name === 'jp-Terminal',
      session: { name: '2' }
    };
    const { panel, app } = await mount(server, { live: [tab] });
    const execute = jest.spyOn(app.commands, 'execute');
    app.commands.addCommand('docmanager:open', { execute: () => undefined });

    const terminals = Array.from(
      openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    expect(terminals.map(r => r.title.split('\n')[0])).toEqual([
      'terminal 1',
      'terminal 2'
    ]);
    // terminal 2 is this window's: the row activates its tab, as in the card
    terminals[1].click();
    expect(app.shell.activateById).toHaveBeenCalledWith('terminal-2');
    expect(execute).not.toHaveBeenCalled();

    const kernels = Array.from(
      openSection(panel, 'kernels').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    expect(kernels.map(r => r.title.split('\n')[0])).toEqual([PYTHON]);
    // a kernel held only by auto-6: its KERNELS row opens the notebook here, no switch
    const openWorkspace = jest.spyOn(panel as any, '_openWorkspace');
    kernels[0].click();
    expect(execute).toHaveBeenCalledWith('docmanager:open', {
      path: 'a.ipynb'
    });
    expect(openWorkspace).not.toHaveBeenCalled();

    openSection(panel, 'workspaces');
    // the name carries the number of the card's rows, folded or open (ACC-ACCORD-276-NAME-COUNT)
    const count = (key: string) =>
      header(panel, key).querySelector('.jp-WorkspaceManager-count')!
        .textContent;
    expect(count('w:auto-6')).toBe('(2)');
    expect(count('w:default')).toBe('(1)');
  });

  it('ACC-KERNEL-151-ROW-CLICK, ACC-LISTS-195-ALL-KERNELS: a KERNELS row of a console kernel held by another workspace opens the console here with console:create and its saved data, and does not switch', async () => {
    const server = standard();
    const path = 'console-1-7f3a';
    const data = {
      path,
      name: 'Console 1',
      kernelPreference: { name: 'python3' }
    };
    server.sessions.push({
      id: 's1',
      name: 'Console 1',
      path,
      type: 'console',
      kernel: server.kernels[0]
    });
    server.workspaces[1] = workspace('auto-6', 60, [`console:${path}`]);
    server.workspaces[1].data[`console:${path}`].data = data;
    const { panel, app } = await mount(server);
    const create = jest.fn();
    app.commands.addCommand('console:create', {
      execute: (args: any) => {
        create(args);
        return new Widget();
      }
    });
    const rows = Array.from(
      openSection(panel, 'kernels').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    expect(
      rows.map(
        r => r.querySelector('.jp-WorkspaceManager-rowLabel')!.textContent
      )
    ).toEqual(['Console 1']);
    // a console has no tab here: the row opens it here from the source's saved entry
    const openWorkspace = jest
      .spyOn(panel as any, '_openWorkspace')
      .mockResolvedValue(undefined);
    rows[0].click();
    await settle();
    expect(create).toHaveBeenCalledWith(data);
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(dialogText()).toBeUndefined();
  });

  it("ACC-LISTS-40-ROW-OTHER: a document row of another workspace's card opens the file here with its saved factory, and writes no workspace", async () => {
    const server = standard();
    // a second window on auto-6 must not turn the row click into a refusal
    server.presence = ['auto-6'];
    server.workspaces[1].data['editor:docs/README.md'].data.factory = 'Editor';
    const { panel, app, log } = await mount(server);
    const open = jest.fn();
    app.commands.addCommand('docmanager:open', {
      execute: (args: any) => {
        open(args);
        return new Widget();
      }
    });
    const openWorkspace = jest
      .spyOn(panel as any, '_openWorkspace')
      .mockResolvedValue(undefined);
    const refused = jest.spyOn(panel as any, '_refused');
    const rowOfKey = (key: string) =>
      $$(panel, '[data-key="w:auto-6"] .jp-WorkspaceManager-row').find(
        r => r.dataset.rowKey === key
      )!;
    triangle(panel, 'w:auto-6').click();
    // the panel's own load writes colours and positions; the click must add no write
    const before = log.length;
    rowOfKey('editor:docs/README.md').click();
    await settle();
    expect(open).toHaveBeenCalledWith({
      path: 'docs/README.md',
      factory: 'Editor'
    });
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(refused).not.toHaveBeenCalled();
    expect(dialogText()).toBeUndefined();
    expect(log.slice(before)).not.toContain(
      'POST /jupyterlab-workspace-manager-extension/presence'
    );
    expect(log.slice(before)).not.toContain('PUT /lab/api/workspaces/auto-6');
    expect(log.slice(before)).not.toContain(
      'PATCH /jupyterlab-workspace-manager-extension/meta/auto-6'
    );
    expect(server.saved?.['auto-6']).toBeUndefined();
  });

  it("ACC-LISTS-40-ROW-OTHER: a console row of another workspace's card opens the console here with console:create and its saved data", async () => {
    const server = standard();
    const path = 'dir/console-1-0b1c2d3e';
    const data = {
      path,
      name: 'Console 1',
      kernelPreference: { name: 'python3' }
    };
    server.workspaces[1] = workspace('auto-6', 60, [`console:${path}`]);
    server.workspaces[1].data[`console:${path}`].data = data;
    const live: Widget[] = [];
    const { panel, app } = await mount(server, { live });
    const create = jest.fn();
    app.commands.addCommand('console:create', {
      execute: (args: any) => {
        create(args);
        return new Widget();
      }
    });
    const openWorkspace = jest
      .spyOn(panel as any, '_openWorkspace')
      .mockResolvedValue(undefined);
    triangle(panel, 'w:auto-6').click();
    const row = () =>
      $$(panel, '[data-key="w:auto-6"] .jp-WorkspaceManager-row').find(
        r => r.dataset.rowKey === `console:${path}`
      )!;
    row().click();
    await settle();
    expect(create).toHaveBeenCalledWith(data);
    // a second click with that console live here activates its tab, never opens a second
    const console = new Widget();
    console.addClass('jp-ConsolePanel');
    (console as any).sessionContext = { path };
    live.push(console);
    (panel as any)._liveTabs();
    row().click();
    await settle();
    expect(create).toHaveBeenCalledTimes(1);
    expect(app.shell.activateById).toHaveBeenCalledWith(console.id);
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(dialogText()).toBeUndefined();
  });

  it("ACC-LISTS-40-ROW-OTHER: a web page row of another workspace's card runs its restore command with the saved data", async () => {
    const server = standard();
    const key = 'workspace-page:page-1';
    const data = {
      url: 'https://example.com/row',
      title: 'Page 1',
      id: 'page-1'
    };
    server.workspaces[1] = workspace('auto-6', 60, [key]);
    server.workspaces[1].data[key].data = data;
    const { panel, app } = await mount(server);
    const open = jest.fn();
    app.commands.addCommand('workspace-page:open', {
      execute: (args: any) => {
        open(args);
        return new Widget();
      }
    });
    const openWorkspace = jest
      .spyOn(panel as any, '_openWorkspace')
      .mockResolvedValue(undefined);
    triangle(panel, 'w:auto-6').click();
    const row = $$(
      panel,
      '[data-key="w:auto-6"] .jp-WorkspaceManager-row'
    ).find(r => r.dataset.rowKey === key)!;
    row.click();
    await settle();
    expect(open).toHaveBeenCalledWith(data);
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(dialogText()).toBeUndefined();
  });

  it('ACC-LISTS-40-ROW-OTHER, ACC-KERNEL-151-ROW-CLICK: a KERNELS row of a notebook kernel held by another workspace opens its notebook here with its saved factory, not that workspace', async () => {
    const server = standard();
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.workspaces[1] = workspace('auto-6', 60, ['notebook:a.ipynb']);
    server.workspaces[1].data['notebook:a.ipynb'].data.factory = 'Notebook';
    const { panel, app } = await mount(server);
    const open = jest.fn();
    app.commands.addCommand('docmanager:open', {
      execute: (args: any) => {
        open(args);
        return new Widget();
      }
    });
    const openWorkspace = jest
      .spyOn(panel as any, '_openWorkspace')
      .mockResolvedValue(undefined);
    const row = openSection(panel, 'kernels').querySelector<HTMLElement>(
      '.jp-WorkspaceManager-row'
    )!;
    expect(row.title.startsWith(PYTHON)).toBe(true);
    row.click();
    await settle();
    expect(open).toHaveBeenCalledWith({
      path: 'a.ipynb',
      factory: 'Notebook'
    });
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(dialogText()).toBeUndefined();
  });

  it('ACC-LISTS-40-ROW-OTHER, ACC-KERNEL-151-ROW-CLICK: a kernel row of a card holding a console before its notebook opens the notebook, never console:create', async () => {
    const server = standard();
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    // the card saves the console first: the first saved key must not take the kernel's click
    server.workspaces[1] = workspace('auto-6', 60, [
      'console:a.ipynb',
      'notebook:a.ipynb'
    ]);
    server.workspaces[1].data['console:a.ipynb'].data = {
      path: 'a.ipynb',
      name: 'Console 1',
      kernelPreference: { name: 'python3' }
    };
    server.workspaces[1].data['notebook:a.ipynb'].data.factory = 'Notebook';
    const { panel, app } = await mount(server);
    const open = jest.fn();
    app.commands.addCommand('docmanager:open', {
      execute: (args: any) => {
        open(args);
        return new Widget();
      }
    });
    const create = jest.fn();
    app.commands.addCommand('console:create', {
      execute: (args: any) => {
        create(args);
        return new Widget();
      }
    });
    const openWorkspace = jest
      .spyOn(panel as any, '_openWorkspace')
      .mockResolvedValue(undefined);
    const row = openSection(panel, 'kernels').querySelector<HTMLElement>(
      '.jp-WorkspaceManager-row'
    )!;
    expect(row).toBeDefined();
    row.click();
    await settle();
    expect(open).toHaveBeenCalledWith({
      path: 'a.ipynb',
      factory: 'Notebook'
    });
    expect(create).not.toHaveBeenCalled();
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(dialogText()).toBeUndefined();
  });

  it('ACC-LISTS-40-ROW-OTHER: a saved entry this window cannot open names it and switches nothing', async () => {
    const server = standard();
    const key = 'setting-editor:setting-editor';
    server.workspaces[1] = workspace('auto-6', 60, [key]);
    const { panel } = await mount(server);
    const openWorkspace = jest
      .spyOn(panel as any, '_openWorkspace')
      .mockResolvedValue(undefined);
    triangle(panel, 'w:auto-6').click();
    const row = $$(
      panel,
      '[data-key="w:auto-6"] .jp-WorkspaceManager-row'
    ).find(r => r.dataset.rowKey === key)!;
    expect(row).toBeDefined();
    row.click();
    await waitForDialog();
    try {
      expect(dialogText()).toContain('Workspace manager');
      expect(dialogText()).toContain('Settings');
      expect(dialogText()).not.toContain(key);
      expect(dialogText()).toContain('auto-6');
      expect(openWorkspace).not.toHaveBeenCalled();
    } finally {
      await dismissDialog();
    }
  });

  it("ACC-LISTS-40-ROW-OTHER, ACC-TERM-215-TAB-MATCH: a terminal row of another workspace's card opens the terminal here, never switching, claiming or writing the source; a terminal already open here is activated, and a row of this window's card activates it", async () => {
    const server = standard();
    const { panel, app, log } = await mount(server);
    const created: any[] = [];
    app.commands.addCommand('terminal:create-new', {
      execute: (args: any) => {
        created.push(args);
        const tab = new Widget();
        tab.id = `new-${args.name}`;
        (tab as any).content = {
          hasClass: (name: string) => name === 'jp-Terminal',
          session: { name: args.name }
        };
        return tab;
      }
    });
    const openWorkspace = jest
      .spyOn(panel as any, '_openWorkspace')
      .mockResolvedValue(undefined);
    const refused = jest.spyOn(panel as any, '_refused');
    const terminalRow = (scope: Widget, key: string) =>
      $$(scope, `[data-key="${key}"] .jp-WorkspaceManager-row`).find(r =>
        r.title.startsWith('terminal 1\n')
      )!;
    // another workspace's card: the row opens the terminal here, with no claim and no save of the source
    triangle(panel, 'w:auto-6').click();
    const other = terminalRow(panel, 'w:auto-6');
    expect(other).toBeDefined();
    // the panel's own load writes colours and positions; the click must add no write
    const before = log.length;
    other.click();
    await settle();
    expect(created).toEqual([{ name: '1' }]);
    expect(app.shell.activateById).toHaveBeenCalledWith('new-1');
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(refused).not.toHaveBeenCalled();
    expect(log.slice(before)).not.toContain(
      'POST /jupyterlab-workspace-manager-extension/presence'
    );
    expect(log.slice(before)).not.toContain('PUT /lab/api/workspaces/auto-6');
    expect(log.slice(before)).not.toContain(
      'PATCH /jupyterlab-workspace-manager-extension/meta/auto-6'
    );
    expect(dialogText()).toBeUndefined();

    // a terminal already open here: the row activates that tab and opens no second one
    const terminal = new Widget();
    terminal.id = 'terminal-1';
    terminal.title.label = 'terminal 1';
    (terminal as any).content = {
      hasClass: (name: string) => name === 'jp-Terminal',
      session: { name: '1' }
    };
    const second = await mount(server, { live: [terminal] });
    const openAgain = jest
      .spyOn(second.panel as any, '_openWorkspace')
      .mockResolvedValue(undefined);
    // the first panel kept auto-6's card open, and the second panel reads that stored state
    if (!card(second.panel, 'w:auto-6').classList.contains('jp-mod-open')) {
      triangle(second.panel, 'w:auto-6').click();
    }
    terminalRow(second.panel, 'w:auto-6').click();
    await settle();
    expect(second.app.shell.activateById).toHaveBeenCalledWith('terminal-1');
    expect(created).toEqual([{ name: '1' }]);
    expect(openAgain).not.toHaveBeenCalled();
    // this window's card: the row activates the terminal's tab
    triangle(second.panel, 'w:default').click();
    terminalRow(second.panel, 'w:default').click();
    expect(second.app.shell.activateById).toHaveBeenCalledWith('terminal-1');
  });

  it('ACC-TERM-215-TAB-MATCH: a terminal row activates the tab of its running terminal, never the kept tab of an ended one; without such a tab it opens one', async () => {
    const server = standard();
    server.terminals.push({ name: '2', last_activity: iso(0), process: 'vim' });
    // both terminals ended and left their tabs open: the connection is disposed
    const ended = (name: string) => {
      const tab = new Widget();
      tab.id = `stale-${name}`;
      (tab as any).content = {
        hasClass: (c: string) => c === 'jp-Terminal',
        session: { name, isDisposed: true }
      };
      return tab;
    };
    const created: Widget[] = [];
    const { panel, app } = await mount(server, {
      live: [ended('1'), ended('2')]
    });
    // terminal:open would activate the kept tab of an ended connection: the rows must not use it
    const opened: string[] = [];
    app.commands.addCommand('terminal:open', {
      execute: (args: any) => {
        opened.push(args.name);
      }
    });
    app.commands.addCommand('terminal:create-new', {
      execute: (args: any) => {
        const tab = new Widget();
        tab.id = `new-${args.name}`;
        (tab as any).content = {
          hasClass: (c: string) => c === 'jp-Terminal',
          session: { name: args.name }
        };
        created.push(tab);
        return tab;
      }
    });

    // this window's card: terminal 1 has a row, from its kept tab, though that tab is stale
    if (!card(panel, 'w:default').classList.contains('jp-mod-open')) {
      triangle(panel, 'w:default').click();
    }
    const cardRow = Array.from(
      card(panel, 'w:default').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    ).find(r => r.title.startsWith('terminal 1'))!;
    cardRow.click();
    await settle();
    expect(app.shell.activateById).toHaveBeenCalledWith('new-1');
    expect(app.shell.activateById).not.toHaveBeenCalledWith('stale-1');

    // the TERMINALS section: the same rule, and no such tab exists for terminal 2 either
    const sectionRow = Array.from(
      openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    ).find(r => r.title.startsWith('terminal 2'))!;
    sectionRow.click();
    await settle();
    expect(app.shell.activateById).toHaveBeenCalledWith('new-2');
    expect(app.shell.activateById).not.toHaveBeenCalledWith('stale-2');
    // each row opened a tab, since no open tab of its terminal existed
    expect(created.map(t => t.id)).toEqual(['new-1', 'new-2']);
    expect(opened).toEqual([]);
  });

  it('ACC-TERM-216-TAB-KEPT: a row activates the tab it opened on every later click, until the terminal ends or the tab closes; then it opens a new tab', async () => {
    const created: Widget[] = [];
    const server = standard();
    // terminal 9 is in no workspace: its TERMINALS row opens a tab, not a workspace
    server.terminals.push({
      name: '9',
      last_activity: iso(0),
      process: 'htop'
    });
    const { panel, app } = await mount(server);
    // terminal:open would find a tab by name alone: the rows must not use it
    const opened: string[] = [];
    app.commands.addCommand('terminal:open', {
      execute: (args: any) => {
        opened.push(args.name);
      }
    });
    app.commands.addCommand('terminal:create-new', {
      execute: (args: any) => {
        const tab = new Widget();
        tab.id = `new-${created.length + 1}`;
        (tab as any).content = {
          hasClass: (c: string) => c === 'jp-Terminal',
          session: { name: args.name }
        };
        created.push(tab);
        return tab;
      }
    });
    const row = () =>
      Array.from(
        openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      ).find(r => r.title.startsWith('terminal 9'))!;

    row().click();
    await settle();
    expect(app.shell.activateById.mock.calls).toEqual([['new-1']]);
    // the first tab is no longer active: the row activates it again, opening no second tab
    row().click();
    await settle();
    expect(app.shell.activateById.mock.calls).toEqual([['new-1'], ['new-1']]);
    expect(created).toHaveLength(1);

    // the terminal ends: the kept tab's connection is disposed, so the row opens a new tab
    (created[0] as any).content.session.isDisposed = true;
    row().click();
    await settle();
    expect(created).toHaveLength(2);
    expect(app.shell.activateById.mock.calls.slice(-1)).toEqual([['new-2']]);

    // the tab closes: the row opens a new tab again
    created[1].dispose();
    row().click();
    await settle();
    expect(created).toHaveLength(3);
    expect(app.shell.activateById.mock.calls.slice(-1)).toEqual([['new-3']]);
    expect(opened).toEqual([]);
  });

  it('DEF-PANEL-76-TWO-TABS: a second click on a terminal row while its tab is opening joins the first and opens no second tab; once the opening settles, by success or failure, a call opens a tab again', async () => {
    const server = standard();
    server.terminals.push({
      name: '9',
      last_activity: iso(0),
      process: 'htop'
    });
    const { panel, app } = await mount(server);
    const opening: {
      resolve: (tab: Widget) => void;
      reject: (reason: Error) => void;
    }[] = [];
    app.commands.addCommand('terminal:create-new', {
      execute: () =>
        new Promise((resolve, reject) => opening.push({ resolve, reject }))
    });
    const row = () =>
      Array.from(
        openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      ).find(r => r.title.startsWith('terminal 9'))!;

    row().click();
    row().click();
    await settle();
    expect(opening).toHaveLength(1);

    const tab = new Widget();
    tab.id = 'new-1';
    (tab as any).content = {
      hasClass: (c: string) => c === 'jp-Terminal',
      session: { name: '9' }
    };
    opening[0].resolve(tab);
    await settle();
    expect(app.shell.activateById.mock.calls).toEqual([['new-1']]);

    // settled by success: the tab closes, and a call opens a tab; called
    // directly from here so the test holds the rejection
    tab.dispose();
    const open = () => (panel as any)._openTerminal('9') as Promise<void>;
    const failed = open();
    await settle();
    expect(opening).toHaveLength(2);

    // settled by failure: a call opens a tab
    opening[1].reject(new Error('refused'));
    await expect(failed).rejects.toThrow('refused');
    void open();
    await settle();
    expect(opening).toHaveLength(3);
  });

  it('ACC-PANEL-7-REFRESH-BUSY: the refresh button turns and waits for the requests, at least 500 ms', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const { panel, hold, release } = await mount(standard());
    const button = refreshButton(panel);
    expect(button.disabled).toBe(false);

    // requests answered at once: disabled and turning for 500 ms
    hold();
    button.click();
    expect(button.disabled).toBe(true);
    expect(button.classList).toContain('jp-mod-spinning');
    release();
    await settle();
    jest.advanceTimersByTime(499);
    await settle();
    expect(button.disabled).toBe(true);
    expect(button.classList).toContain('jp-mod-spinning');
    jest.advanceTimersByTime(1);
    await settle();
    expect(button.disabled).toBe(false);
    expect(button.classList).not.toContain('jp-mod-spinning');

    // requests held past 500 ms: disabled until they return
    hold();
    button.click();
    await settle();
    jest.advanceTimersByTime(800);
    await settle();
    expect(button.disabled).toBe(true);
    release();
    await settle();
    expect(button.disabled).toBe(false);
    expect(button.classList).not.toContain('jp-mod-spinning');
  });

  it('ACC-ACCORD-241-MANY-OPEN: a triangle opens or closes only its own card, and every other open card stays open', async () => {
    const server = standard();
    server.workspaces.push(workspace('third', 5));
    const { panel } = await mount(server);
    openSection(panel, 'workspaces');
    const open = (key: string) =>
      card(panel, key).classList.contains('jp-mod-open');
    const expanded = (key: string) =>
      triangle(panel, key).getAttribute('aria-expanded');

    triangle(panel, 'w:auto-6').click();
    triangle(panel, 'w:default').click();
    expect([open('w:auto-6'), open('w:default')]).toEqual([true, true]);
    expect([expanded('w:auto-6'), expanded('w:default')]).toEqual([
      'true',
      'true'
    ]);

    triangle(panel, 'w:auto-6').click();
    expect([open('w:auto-6'), open('w:default')]).toEqual([false, true]);
    expect([expanded('w:auto-6'), expanded('w:default')]).toEqual([
      'false',
      'true'
    ]);
  });

  it('ACC-PANEL-8-POLL: a visible panel reloads every 10 s without the turning icon and keeps the section scroll, the closed section, the focus, the selected row, the open cards and the menu', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    const { panel, reloads, hold, release } = await mount(server);
    expect(reloads()).toBe(1);

    hold();
    jest.advanceTimersByTime(10000);
    await settle();
    expect(reloads()).toBe(2);
    expect(refreshButton(panel).classList).not.toContain('jp-mod-spinning');
    expect(refreshButton(panel).disabled).toBe(false);
    release();
    await settle();

    // cards open, a row focused, the WORKSPACES list scrolled, KERNELS closed by default
    triangle(panel, 'w:auto-6').click();
    triangle(panel, 'w:default').click();
    const list = sectionBody(panel, 'workspaces');
    list.scrollTop = 40;
    expect(section(panel, 'kernels')!.textContent).not.toContain('k1');
    const row = card(panel, 'w:auto-6').querySelector<HTMLElement>(
      '.jp-WorkspaceManager-row'
    )!;
    row.focus();
    expect(document.activeElement).toBe(row);
    expect($$(panel, '.jp-mod-selected')).toEqual([row]);
    // the next reload brings a change: a second terminal in the open card
    server.workspaces[1] = workspace('auto-6', 0, [
      'terminal:1',
      'terminal:2',
      'editor:docs/README.md'
    ]);
    server.terminals.push({
      name: '2',
      last_activity: iso(0),
      process: 'fish'
    });
    jest.advanceTimersByTime(10000);
    await settle();
    expect(reloads()).toBe(3);
    // a card row of a numbered terminal drops its tN (ACC-TERM-275-CARD-LABEL): its key names it
    expect(
      Array.from(
        card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      ).map(r => r.dataset.rowKey)
    ).toContain('terminal:2');
    expect(sectionBody(panel, 'workspaces')).toBe(list);
    expect(list.scrollTop).toBe(40);
    expect(sectionHeader(panel, 'kernels').getAttribute('aria-expanded')).toBe(
      'false'
    );
    expect(section(panel, 'kernels')!.textContent).not.toContain('k1');
    expect(document.activeElement).toBe(row);
    expect($$(panel, '.jp-mod-selected')).toEqual([row]);
    expect(card(panel, 'w:auto-6').classList).toContain('jp-mod-open');
    expect(triangle(panel, 'w:auto-6').getAttribute('aria-expanded')).toBe(
      'true'
    );
    expect(card(panel, 'w:default').classList).toContain('jp-mod-open');
    expect(triangle(panel, 'w:default').getAttribute('aria-expanded')).toBe(
      'true'
    );

    // the ... menu open
    openMenu(panel, 'w:auto-6');
    const menu = document.querySelector('.jp-WorkspaceManager-menu');
    expect(menu?.isConnected).toBe(true);
    jest.advanceTimersByTime(10000);
    await settle();
    expect(reloads()).toBe(4);
    expect(menu?.isConnected).toBe(true);
  });

  it("ACC-PANEL-326-TABNAMES-LIVE: the next 10 s reload shows a left workspace card's new documentTitle and renamed tab in one reload, a render sends no request, and a second reload while one is in flight sends none", async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    // another workspace's saved page title and open tab, as its own window left them
    const left = (documentTitle: string, path: string) => {
      const ws = workspace('auto-6', 60, [
        'workspace-page:p1',
        `editor:${path}`
      ]);
      ws.data['workspace-page:p1'] = {
        data: { url: '/proxy/9/a.html', documentTitle }
      };
      ws.data[`editor:${path}`] = { data: { path, factory: 'Editor' } };
      return ws;
    };
    server.workspaces[1] = left('Old page', 'docs/README.md');
    const { panel, fake, reloads, hold, release } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    expect(rowLabels(card(panel, 'w:auto-6'))).toEqual([
      'Old page',
      'README.md'
    ]);

    // the workspace file changes while its card stays open in this window
    server.workspaces[1] = left('Live page', 'docs/renamed.md');
    jest.advanceTimersByTime(10000);
    await settle();
    // one poll is one reload
    expect(reloads()).toBe(2);
    expect(rowLabels(card(panel, 'w:auto-6'))).toEqual([
      'Live page',
      'renamed.md'
    ]);

    // a render reads the model and sends no request
    const sent = fake.log.length;
    (panel as any)._render();
    await settle();
    expect(fake.log.length).toBe(sent);

    // one reload in flight: the next interval tick joins it and sends nothing
    hold();
    jest.advanceTimersByTime(10000);
    await settle();
    expect(reloads()).toBe(3);
    jest.advanceTimersByTime(10000);
    await settle();
    expect(reloads()).toBe(3);
    release();
    await settle();
  });

  it('ACC-CLI-220-SWITCH-TAB: a switch request activates the tab showing its path in this window and selects its row', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const live = new Widget();
    (live as any).context = { path: 'docs/README.md' };
    live.title.label = 'README.md';
    const server = standard();
    const { panel, app } = await mount(server, { live: [live] });

    server.switches = [{ workspace: null, tab: 'docs/README.md' }];
    jest.advanceTimersByTime(1000);
    await settle();

    expect(app.shell.activateById).toHaveBeenCalledWith(live.id);
    expect(
      $$(panel, '.jp-WorkspaceManager-row.jp-mod-selected').map(
        r => r.querySelector('.jp-WorkspaceManager-rowLabel')!.textContent
      )
    ).toEqual(['README.md']);
    // the card of this window shows, holding the selected row
    expect(card(panel, 'w:default').classList).toContain('jp-mod-open');

    // ACC-LISTS-260-ROW-LIT: the row stays lit while that tab is current, and no longer
    current(app, live);
    expect($$(panel, '.jp-mod-selected')).toHaveLength(1);
    current(app, new Widget());
    expect($$(panel, '.jp-mod-selected')).toEqual([]);
  });

  it('ACC-CLI-219-SWITCH-WORKSPACE: a plain switch for a workspace newer than the last reload is applied once, and a second read consumes nothing', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    const { panel, fake } = await mount(server);
    const pending =
      '@stellarshenson/jupyterlab-workspace-manager-extension:pending-tab';
    sessionStorage.removeItem(pending);
    // created after the panel's last reload: the panel's model does not list it
    server.workspaces.push(workspace('created-since', 1));
    // a hash keeps jsdom in the page: the test reads the switch, not the navigation
    let atUrl = -1;
    const url = jest.spyOn(panel as any, '_url').mockImplementation(() => {
      atUrl = fake.log.length;
      return '#switched-created-since';
    });

    server.switches = [{ workspace: 'created-since', tab: null }];
    jest.advanceTimersByTime(1000);
    await settle();

    expect(url).toHaveBeenCalledTimes(1);
    expect(url).toHaveBeenCalledWith('created-since');
    // the window published the target before its page left
    const posted = fake.log.indexOf(`POST /${NS}/presence`);
    expect(posted).toBeGreaterThanOrEqual(0);
    expect(posted).toBeLessThan(atUrl);
    // a plain switch stores no pending tab
    expect(sessionStorage.getItem(pending)).toBeNull();

    // the server marked the request delivered: the next read returns nothing and nothing moves again
    jest.advanceTimersByTime(1000);
    await settle();
    expect(url).toHaveBeenCalledTimes(1);
    expect(fake.log.filter(l => l.endsWith('/switch'))).toHaveLength(2);
  });

  it('ACC-CLI-219-SWITCH-WORKSPACE: a request naming a deleted workspace is dropped by the server and not delivered', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    const { panel } = await mount(server);
    const pending =
      '@stellarshenson/jupyterlab-workspace-manager-extension:pending-tab';
    sessionStorage.removeItem(pending);
    const url = jest.spyOn(panel as any, '_url');

    server.switches = [{ workspace: 'deleted-since', tab: 'docs/README.md' }];
    jest.advanceTimersByTime(1000);
    await settle();

    expect(url).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(pending)).toBeNull();
    // not delivered and not marked read: the request still waits for a workspace of that name
    expect(server.switches).toEqual([
      { workspace: 'deleted-since', tab: 'docs/README.md' }
    ]);
  });

  it('ACC-CLI-219-SWITCH-WORKSPACE: a switch to a workspace another window shows is refused and stores no pending tab', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    server.presence = ['auto-6'];
    const { panel, app } = await mount(server);
    const pending =
      '@stellarshenson/jupyterlab-workspace-manager-extension:pending-tab';
    sessionStorage.removeItem(pending);
    const url = jest.spyOn(panel as any, '_url');

    server.switches = [{ workspace: 'auto-6', tab: 'docs/README.md' }];
    jest.advanceTimersByTime(1000);
    await settle();

    expect(url).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(pending)).toBeNull();
    expect(app.shell.activateById).not.toHaveBeenCalled();
    try {
      expect(dialogBody()).toContain('is open in another browser window');
      expect(dialogBody()).toContain('workspace auto-6');
    } finally {
      await dismissDialog();
    }
  });

  it('ACC-CLI-219-SWITCH-WORKSPACE: a failed presence request leaves the window where it is, stores no pending tab and shows no refusal dialog', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    server.presenceFailing = true;
    const { panel } = await mount(server);
    const pending =
      '@stellarshenson/jupyterlab-workspace-manager-extension:pending-tab';
    sessionStorage.removeItem(pending);
    const url = jest.spyOn(panel as any, '_url');

    server.switches = [{ workspace: 'auto-6', tab: 'docs/README.md' }];
    jest.advanceTimersByTime(1000);
    await settle();

    expect(url).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(pending)).toBeNull();
    expect(document.querySelector('.jp-Dialog')).toBeNull();
  });

  it('DEF-PANEL-110-RIGHT-PANEL: a card switch and a CLI switch write the open right sidebar panel into the workspace file before the page leaves', async () => {
    const server = standard();
    const { restorer, state, layout } = rightSidebar();
    const { panel, app, fake, settings } = await mount(server, {
      restorer,
      state
    });
    app.shell.saveLayout = jest.fn(() => layout);
    app.serviceManager.workspaces = new WorkspaceManager({
      serverSettings: settings
    });
    // a hash keeps jsdom in the page: the test reads the save, not the navigation
    let atUrl = -1;
    const url = jest.spyOn(panel as any, '_url').mockImplementation(() => {
      atUrl = fake.log.length;
      return '#switched-auto-6';
    });
    const expectSaved = () => {
      expect(url).toHaveBeenCalledWith('auto-6');
      const put = fake.log.indexOf('PUT /lab/api/workspaces/default');
      expect(put).toBeGreaterThanOrEqual(0);
      // the write completed before the page could leave
      expect(put).toBeLessThan(atUrl);
      expect(
        server.saved!['default'].data['layout-restorer:data'].right
      ).toMatchObject({ current: 'jp-property-inspector', collapsed: false });
    };

    // the card header of another workspace
    header(panel, 'w:auto-6').click();
    await settle();
    expectSaved();

    // the CLI's switch request, on the same panel
    fake.log.length = 0;
    atUrl = -1;
    await (panel as any)._apply({ workspace: 'auto-6', tab: null });
    await settle();
    expectSaved();
    // both departures flushed the live layout through the restorer
    expect(app.shell.saveLayout).toHaveBeenCalledTimes(2);
    expect(restorer.save).toHaveBeenCalledWith(layout);
    expect(restorer.save).toHaveBeenCalledTimes(2);
  });

  it('DEF-PANEL-111-TABNAMES-LEFT: the departure save writes each live terminal title into its saved entry', async () => {
    const server = standard();
    server.workspaces[0] = workspace('default', 1, ['terminal:1']);
    const tab = new Widget();
    tab.title.label = 'wm-live-title';
    (tab as any).content = {
      hasClass: () => true,
      session: { name: '1' }
    };
    const entries = {
      'layout-restorer:data': {
        main: {
          dock: { type: 'tab-area', currentIndex: 0, widgets: ['terminal:1'] }
        }
      },
      'terminal:1': { data: { name: '1' } }
    };
    const state = {
      toJSON: async () => JSON.parse(JSON.stringify(entries)),
      save: jest.fn(async () => undefined)
    };
    const { panel, app, fake, settings } = await mount(server, {
      live: [tab],
      state
    });
    app.serviceManager.workspaces = new WorkspaceManager({
      serverSettings: settings
    });
    const url = jest
      .spyOn(panel as any, '_url')
      .mockImplementation(() => '#switched-auto-6');

    header(panel, 'w:auto-6').click();
    await settle();

    expect(url).toHaveBeenCalledWith('auto-6');
    const put = fake.log.indexOf('PUT /lab/api/workspaces/default');
    expect(put).toBeGreaterThanOrEqual(0);
    // the title the process wrote into the tab bar is saved; the name stays
    expect(server.saved!.default.data['terminal:1']).toEqual({
      data: { name: '1', title: 'wm-live-title' }
    });
    // the host state DB holds the same entry, so JupyterLab's own save carries the title
    expect(state.save).toHaveBeenCalledWith('terminal:1', {
      data: { name: '1', title: 'wm-live-title' }
    });
  });

  it('ACC-HIDDEN-53-UNHIDE: a reload that started before Show workspace again does not hide the card again', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    server.workspaces.push(workspace('fb-review', 5));
    server.records['fb-review'] = { colour: 'mint', hidden: true };
    const { panel, reloads, hold, release } = await mount(server);
    $(panel, 'button[aria-label="Show hidden workspaces"]')!.click();
    const hidden = () =>
      card(panel, 'w:fb-review').classList.contains('jp-mod-hiddenWorkspace');
    expect(hidden()).toBe(true);

    // a poll reaches the server while the workspace is hidden; its answers wait
    hold(['GET']);
    jest.advanceTimersByTime(10000);
    await settle();
    expect(reloads()).toBe(2);
    card(panel, 'w:fb-review')
      .querySelector<HTMLElement>('button[aria-label="Show workspace again"]')!
      .click();
    await settle();
    expect(server.records['fb-review'].hidden).toBe(false);
    expect(hidden()).toBe(false);

    // the poll's answers, older than the change, arrive; a reload after the change follows
    release();
    await settle();
    expect(reloads()).toBe(3);
    expect(hidden()).toBe(false);
  });

  it('ACC-PANEL-9-POLL-HIDDEN: a hidden panel stops its 10 s reload but keeps reading switch requests; shown, it reloads once', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const { panel, log, reloads } = await mount(standard());
    expect(reloads()).toBe(1);
    panel.hide();
    log.length = 0;
    jest.advanceTimersByTime(60000);
    await settle();
    // the switch poll ignores visibility; the 10 s reload does not
    expect(log.filter(l => !l.endsWith('/switch'))).toEqual([]);
    expect(log.some(l => l.endsWith('/switch'))).toBe(true);
    panel.show();
    await settle();
    expect(reloads()).toBe(1);
  });

  it('a reload saves the layout only when the names its live tabs save under differ from the workspace keys', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    server.workspaces[0] = workspace('default', 1, ['editor:docs/README.md']);
    const editor = liveEditor('docs/README.md');
    // the restorer's own map of the names it saves, as LayoutRestorer.add fills it
    const restorer = {
      _widgets: new Map([['editor:docs/README.md', editor.tab]])
    };
    const { app } = await mount(server, { live: [editor.tab], restorer });
    const saveLayout = jest.fn(() => ({ main: {} }));
    app.shell.saveLayout = saveLayout;

    // the live editor saves under the workspace's key, whatever its live key reads
    jest.advanceTimersByTime(10000);
    await settle();
    expect(saveLayout).not.toHaveBeenCalled();

    // the workspace no longer holds the key: the next reload saves
    server.workspaces[0].data['layout-restorer:data'].main.dock.widgets = [];
    jest.advanceTimersByTime(10000);
    await settle();
    expect(saveLayout).toHaveBeenCalledTimes(1);
  });

  it('ACC-PANEL-95-SERVER-ABSENT: without the server extension the cards list workspaces, terminals by name and kernels', async () => {
    PageConfig.setOption('terminalsAvailable', 'true');
    const server = { ...standard(), absent: true };
    const { panel, log } = await mount(server);
    expect(log).toContain('GET /api/terminals');
    expect(card(panel, 'w:default')).toBeTruthy();
    expect(card(panel, 'w:auto-6')).toBeTruthy();
    triangle(panel, 'w:auto-6').click();
    const rows = $$(panel, '.jp-WorkspaceManager-row').map(r => r.textContent);
    expect(rows).toContain('now');
    expect(card(panel, 'w:auto-6').textContent).not.toContain('claude');
    expect(openSection(panel, 'kernels').textContent).toContain('k1');
  });

  it('ACC-PANEL-96-LOAD-ERROR, DEF-PANEL-2-PARTIAL-RELOAD: a failed list keeps its rows under one line naming it, the other lists update; the next good reload removes the line', async () => {
    const server = standard();
    const { panel } = await mount(server);
    expect(openSection(panel, 'kernels').textContent).toContain('k1');
    expect($(panel, '.jp-WorkspaceManager-error')).toBeNull();

    // the kernel list fails while its kernel ends and a terminal starts
    server.failing = true;
    server.kernels = [];
    server.terminals.push({
      name: '9',
      last_activity: iso(0),
      process: 'htop'
    });
    await panel.refresh();
    const lines = $$(panel, '.jp-WorkspaceManager-error');
    expect(lines.map(l => l.textContent)).toEqual([
      'Reload failed: kernels (Unhandled error)'
    ]);
    // the KERNELS section keeps its last rows under the line
    expect(sectionBody(panel, 'kernels').textContent).toContain('k1');
    // the TERMINALS section lists the new terminal
    expect(rowLabels(openSection(panel, 'terminals'))).toContain('9');

    server.failing = false;
    await panel.refresh();
    expect($(panel, '.jp-WorkspaceManager-error')).toBeNull();
    expect(sectionCount(panel, 'kernels')).toBe('(0)');
    expect(rowLabels(sectionBody(panel, 'terminals'))).toContain('9');
  });

  it('ACC-CULLER-65-CULLED: a kernel list that answers 500 once, as jupyter_server does while a kernel starts, is asked again and shows no line', async () => {
    const server = standard();
    const { panel, log } = await mount(server);
    openSection(panel, 'kernels');

    server.failing = 'once';
    server.kernels.push({ ...server.kernels[0], id: 'k2', name: 'julia' });
    log.length = 0;
    await panel.refresh();
    expect(log.filter(l => l.endsWith('/api/kernels'))).toHaveLength(2);
    expect($(panel, '.jp-WorkspaceManager-error')).toBeNull();
    expect(sectionBody(panel, 'kernels').textContent).toContain('k2');
  });

  it('DEF-PANEL-1-REFRESH-STALE: a refresh pressed while a poll load is in flight shows data asked for after the press', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    const { panel, reloads, hold, release } = await mount(server);

    // a poll reaches the server; its answers wait
    hold();
    jest.advanceTimersByTime(10000);
    await settle();
    expect(reloads()).toBe(2);
    // a terminal starts after the poll asked, then refresh is pressed
    server.terminals.push({
      name: '9',
      last_activity: iso(0),
      process: 'htop'
    });
    refreshButton(panel).click();
    release();
    await settle();
    expect(reloads()).toBe(3);
    expect(rowLabels(openSection(panel, 'terminals'))).toContain('9');
    jest.advanceTimersByTime(500);
    await settle();
    expect(refreshButton(panel).disabled).toBe(false);
  });

  it('DEF-PANEL-4-DELETED-REVIVED: Clear workspace on a card whose workspace was deleted since the last reload does not save it again', async () => {
    const server = standard();
    server.workspaces.push(workspace('W', 5, ['editor:a.md']));
    const { panel, log } = await mount(server);
    server.workspaces.pop();
    openMenu(panel, 'w:W');
    chooseMenuItem(2); // Clear workspace
    await settle();
    expect(log).toContain('GET /lab/api/workspaces/W');
    expect(log.filter(l => l.startsWith('PUT'))).toEqual([]);
    expect($(panel, '[data-key="w:W"]')).toBeNull();
    // close the error: a dialog left open holds back every later one
    await dismissDialog();
  });

  it('ACC-ACCORD-276-NAME-COUNT: a card holding two documents and a terminal reads name (3) folded or open, with no count glyphs', async () => {
    const server = standard();
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:1',
      'editor:docs/README.md',
      'editor:docs/notes.md'
    ]);
    const { panel } = await mount(server);
    const head = header(panel, 'w:auto-6');
    const counter = () =>
      head.querySelector('.jp-WorkspaceManager-count')!.textContent;
    // right after the name span, folded
    expect(
      head.querySelector('.jp-WorkspaceManager-name')!.nextElementSibling!
        .className
    ).toBe('jp-WorkspaceManager-count');
    expect(counter()).toBe('(3)');
    expect(
      head.querySelectorAll('.jp-WorkspaceManager-count svg')
    ).toHaveLength(0);
    triangle(panel, 'w:auto-6').click();
    expect(counter()).toBe('(3)');
  });

  it("ACC-ACCORD-300-NO-LAUNCHER: a Launcher tab of this window is no row of its card and no count, and a launcher key of another workspace's saved layout neither", async () => {
    const server = standard();
    server.workspaces[1] = workspace('auto-6', 60, [
      'launcher:launcher',
      'terminal:1',
      'editor:docs/README.md'
    ]);
    // the Launcher as JupyterLab opens it: a main-area tab whose content is the jp-Launcher widget
    const launcher = new Widget();
    launcher.id = 'launcher-0';
    launcher.title.label = 'Launcher';
    (launcher as any).content = new Widget();
    (launcher as any).content.addClass('jp-Launcher');
    const { tab } = liveTab('a.txt');
    const { panel } = await mount(server, { live: [launcher, tab] });
    const count = (key: string) =>
      header(panel, key).querySelector('.jp-WorkspaceManager-count')!
        .textContent;
    expect(count('w:default')).toBe('(1)');
    expect(count('w:auto-6')).toBe('(2)');
    triangle(panel, 'w:default').click();
    triangle(panel, 'w:auto-6').click();
    expect(rowLabels(card(panel, 'w:default'))).toEqual(['a.txt']);
    expect(rowLabels(card(panel, 'w:auto-6'))).not.toContain('launcher');
    // a card's numbered terminal row renders no label span (ACC-TERM-302-ICON-GAP): count the rows
    expect(
      card(panel, 'w:auto-6').querySelectorAll('.jp-WorkspaceManager-row')
    ).toHaveLength(2);
    launcher.dispose();
    tab.dispose();
  });

  it('ACC-HIDDEN-301-EYE-STATE: the card eye shows the open eye on a shown workspace and the crossed eye on a hidden one, names the action and carries aria-pressed for hidden; a click toggles; the disabled eye of this window shows the open eye', async () => {
    const { panel } = await mount(standard());
    const eye = (key: string) =>
      header(panel, key).querySelector<HTMLButtonElement>(
        '.jp-WorkspaceManager-cardActions button'
      )!;
    const glyph = (key: string) =>
      eye(key).querySelector('svg')!.getAttribute('data-icon');
    const OPEN = '@stellarshenson/jupyterlab-workspace-manager-extension:eye';
    const CROSSED =
      '@stellarshenson/jupyterlab-workspace-manager-extension:eye-off';
    const state = (key: string) => [
      glyph(key),
      eye(key).getAttribute('aria-label'),
      eye(key).title,
      eye(key).getAttribute('aria-pressed'),
      eye(key).disabled
    ];
    expect(state('w:default')).toEqual([
      OPEN,
      'Hide workspace',
      'Hide workspace',
      'false',
      true
    ]);
    expect(state('w:auto-6')).toEqual([
      OPEN,
      'Hide workspace',
      'Hide workspace',
      'false',
      false
    ]);
    // a click hides it; shown among the others, the hidden card's eye is crossed
    eye('w:auto-6').click();
    await settle();
    $(panel, 'button[aria-label="Show hidden workspaces"]')!.click();
    expect(state('w:auto-6')).toEqual([
      CROSSED,
      'Show workspace again',
      'Show workspace again',
      'true',
      false
    ]);
    // a click shows it again
    eye('w:auto-6').click();
    await settle();
    expect(state('w:auto-6')).toEqual([
      OPEN,
      'Hide workspace',
      'Hide workspace',
      'false',
      false
    ]);
  });

  it('ACC-PANEL-168-COUNT-BRACKETS, ACC-ACCORD-22-COUNTS, ACC-ACCORD-70-COUNT-TABS: a section count reads (N), a card name its row count (N), a filtered card (N of M)', async () => {
    const { panel } = await mount(standard());
    expect(sectionCount(panel, 'workspaces')).toBe('(2)');
    expect(sectionCount(panel, 'kernels')).toBe('(1)');
    const count = () =>
      header(panel, 'w:auto-6').querySelector('.jp-WorkspaceManager-count')!
        .textContent;
    // the count stands on a folded card and does not change when it opens
    expect(count()).toBe('(2)');

    triangle(panel, 'w:auto-6').click();
    expect(count()).toBe('(2)');
    // one flat list of the card's tabs, no group labels
    const rows = () =>
      Array.from(
        card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      ).map(r => r.dataset.rowKey);
    expect(rows()).toEqual(['editor:docs/README.md', 'terminal:1']);
    expect($(panel, '.jp-WorkspaceManager-groupLabel')).toBeNull();

    $(panel, 'button[aria-label="Filter"]')!.click();
    const input = $(panel, '.jp-WorkspaceManager-filterInput')!;
    // React reads a typed value through the input event
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!.call(input, 'claude');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(sectionCount(panel, 'workspaces')).toBe('(1)');
    expect(
      header(panel, 'w:auto-6').querySelector('.jp-WorkspaceManager-counts')!
        .textContent
    ).toBe('(1 of 2)');
  });

  it('ACC-KERNEL-156-DISPLAY-NAME, ACC-PANEL-168-COUNT-BRACKETS: a query that matches only a kernel shows its document row, and the filtered count counts the rows drawn', async () => {
    const server = standard();
    server.kernels = [
      {
        id: 'k1',
        name: 'julia-1.10',
        last_activity: iso(5),
        execution_state: 'idle',
        connections: 0
      }
    ];
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:1',
      'notebook:a.ipynb'
    ]);
    const { panel } = await mount(server);
    $(panel, 'button[aria-label="Filter"]')!.click();
    const input = $(panel, '.jp-WorkspaceManager-filterInput')!;
    // React reads a typed value through the input event
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!.call(input, 'julia-1.10');
    input.dispatchEvent(new Event('input', { bubbles: true }));

    // the kernel matches, so its notebook's tab is the one row drawn; no kernel row and no empty card
    const rows = card(panel, 'w:auto-6').querySelectorAll(
      '.jp-WorkspaceManager-row'
    );
    expect(rows).toHaveLength(1);
    expect(
      rows[0].querySelector('.jp-WorkspaceManager-rowLabel')!.textContent
    ).toBe('a.ipynb');
    expect(
      header(panel, 'w:auto-6').querySelector('.jp-WorkspaceManager-counts')!
        .textContent
    ).toBe('(1 of 2)');
  });

  it.each([
    [
      '6 terminal tabs and no document',
      ['1', '2', '3', '4', '5', '6'].map(n => `terminal:${n}`),
      '(6)',
      [
        'terminal:1',
        'terminal:2',
        'terminal:3',
        'terminal:4',
        'terminal:5',
        'terminal:6'
      ]
    ],
    [
      'documents and terminals',
      ['editor:a.md', 'editor:b.md', 'terminal:1'],
      '(3)',
      ['editor:a.md', 'editor:b.md', 'terminal:1']
    ],
    [
      'a key the layout repeats for a second New View of one document',
      ['editor:a.md', 'editor:a.md'],
      '(1)',
      ['editor:a.md']
    ],
    [
      'a saved key of a terminal that no longer runs',
      ['terminal:1', 'terminal:2', 'terminal:ended'],
      '(2)',
      ['terminal:1', 'terminal:2']
    ]
  ])(
    'ACC-ACCORD-70-COUNT-TABS: the row count of a saved layout with %s',
    async (_, keys, shown, flat) => {
      const server = standard();
      server.workspaces[1] = workspace('auto-6', 60, keys);
      server.terminals = ['1', '2', '3', '4', '5', '6'].map(name => ({
        name,
        last_activity: iso(0),
        process: 'claude'
      }));
      const { panel } = await mount(server);
      triangle(panel, 'w:auto-6').click();
      expect(
        header(panel, 'w:auto-6').querySelector('.jp-WorkspaceManager-count')!
          .textContent
      ).toBe(shown);
      expect(
        Array.from(
          card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
            '.jp-WorkspaceManager-row'
          )
        ).map(r => r.dataset.rowKey)
      ).toEqual(flat);
    }
  );

  it('ACC-ACCORD-101-PURPOSE-TEXT:a workspace name, a purpose, a terminal tab title, a process name, a file name and a folder holding markup show as text', async () => {
    const server = standard();
    server.records.default = { purpose: MARKUP };
    server.workspaces[0] = workspace('default', 1, [
      'terminal:1',
      `editor:${MARKUP}/${MARKUP}.md`
    ]);
    server.workspaces.push(workspace(MARKUP, 2));
    server.terminals[0].process = MARKUP;
    const terminal = new Widget();
    terminal.title.label = MARKUP;
    (terminal as any).content = {
      hasClass: () => true,
      session: { name: '1' }
    };
    const doc = new Widget();
    doc.title.label = `${MARKUP}.md`;
    (doc as any).context = { path: `${MARKUP}/${MARKUP}.md` };
    const { panel } = await mount(server, { live: [terminal, doc] });
    header(panel, 'w:default').click();

    expect(panel.node.querySelector('img')).toBeNull();
    expect(
      header(panel, `w:${MARKUP}`).querySelector('.jp-WorkspaceManager-name')!
        .textContent
    ).toBe(MARKUP);
    expect(
      header(panel, 'w:default').querySelector('.jp-WorkspaceManager-purpose')!
        .textContent
    ).toBe(MARKUP);
    const labels = $$(panel, '.jp-WorkspaceManager-rowLabel').map(
      l => l.textContent
    );
    expect(labels).toContain(`${MARKUP}.md`);
    // the folder of the document in its selected row's detail line, the process of the terminal in its row's line
    const rows = card(panel, 'w:default').querySelectorAll<HTMLElement>(
      '.jp-WorkspaceManager-row'
    );
    rows[0].focus();
    expect(
      $(panel, '.jp-mod-selected .jp-WorkspaceManager-rowDetail')!.textContent
    ).toBe(MARKUP);
    expect(
      rows[1].querySelector('.jp-WorkspaceManager-rowProcess')!.textContent
    ).toBe(MARKUP);
    expect(panel.node.querySelector('img')).toBeNull();
    const terminalRow = $$(panel, '.jp-WorkspaceManager-row').find(r =>
      r.title.startsWith('terminal 1\n')
    )!;
    expect(terminalRow.title).toBe(
      [
        'terminal 1',
        `Tab: ${MARKUP}`,
        `Process: ${MARKUP}`,
        'Memory: -',
        activeNow(server.terminals[0]),
        'Workspaces: default, auto-6'
      ].join('\n')
    );
  });

  it('ACC-TERM-275-CARD-LABEL: a card row of terminal 7 carries no t7, a named terminal keeps its name, and a TERMINALS row shows its number in a badge', async () => {
    const server = standard();
    server.terminals = [
      { name: '7', last_activity: iso(0), process: 'claude' },
      { name: 'build', last_activity: iso(0), process: 'make' }
    ];
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:7',
      'terminal:build'
    ]);
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const rows = Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    const label = (r: HTMLElement) =>
      r.querySelector('.jp-WorkspaceManager-rowLabel')?.textContent;
    // the card row of terminal 7 renders no label span (ACC-TERM-302-ICON-GAP)
    expect(rows.map(label)).toEqual([undefined, 'build']);
    // the tooltip's first line keeps the number
    expect(rows.map(r => r.title.split('\n')[0])).toEqual([
      'terminal 7',
      'terminal build'
    ]);
    const listed = Array.from(
      openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    expect(listed.map(label)).toEqual(['7', 'build']);
    // the filter keeps the number, in a card and in TERMINALS
    openSection(panel, 'workspaces');
    $(panel, 'button[aria-label="Filter"]')!.click();
    const input = $(panel, '.jp-WorkspaceManager-filterInput')!;
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!.call(input, 't7');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(
      Array.from(
        card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      ).map(r => r.dataset.rowKey)
    ).toEqual(['terminal:7']);
  });

  it('ACC-TERM-302-ICON-GAP: a card row of terminal 7 renders no label span, so its process span follows the icon; a row with a label keeps its span', async () => {
    const server = standard();
    server.terminals = [
      { name: '7', last_activity: iso(0), process: 'claude' },
      { name: 'build', last_activity: iso(0), process: 'make' }
    ];
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:7',
      'terminal:build'
    ]);
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const row = (key: string) =>
      card(panel, 'w:auto-6').querySelector<HTMLElement>(
        `.jp-WorkspaceManager-row[data-row-key="${key}"]`
      )!;
    // the element after the icon: the process for terminal 7, the label for build
    const afterIcon = (r: HTMLElement) =>
      r.querySelector('.jp-WorkspaceManager-rowIcon')!.nextElementSibling!;
    expect(
      row('terminal:7').querySelector('.jp-WorkspaceManager-rowLabel')
    ).toBeNull();
    expect(afterIcon(row('terminal:7')).className).toBe(
      'jp-WorkspaceManager-rowProcess'
    );
    expect(afterIcon(row('terminal:7')).textContent).toBe('claude');
    expect(afterIcon(row('terminal:build')).className).toBe(
      'jp-WorkspaceManager-rowLabel'
    );
    expect(afterIcon(row('terminal:build')).textContent).toBe('build');
    expect(afterIcon(row('terminal:build')).nextElementSibling!.className).toBe(
      'jp-WorkspaceManager-rowProcess'
    );
  });

  it('ACC-TERM-285-NUMBER-BADGE: a TERMINALS row of terminal 7 draws its number in a box badge that assistive technology reads as 7, a card row draws no label', async () => {
    const server = standard();
    server.terminals = [
      { name: '7', last_activity: iso(0), process: 'claude' },
      { name: 'build', last_activity: iso(0), process: 'make' }
    ];
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:7',
      'terminal:build'
    ]);
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const cardRows = Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    // a card row keeps no label span, so no badge either (ACC-TERM-302-ICON-GAP)
    expect(
      cardRows.map(
        r => r.querySelector('.jp-WorkspaceManager-rowLabel')?.textContent
      )
    ).toEqual([undefined, 'build']);
    expect(
      cardRows[0].querySelector('.jp-WorkspaceManager-terminalBadge')
    ).toBeNull();
    const listed = Array.from(
      openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    const label = listed[0].querySelector<HTMLElement>(
      '.jp-WorkspaceManager-rowLabel'
    )!;
    expect(label.textContent).toBe('7');
    const badge = label.querySelector<SVGElement>(
      '.jp-WorkspaceManager-terminalBadge'
    )!;
    expect(badge.getAttribute('role')).toBe('img');
    expect(badge.getAttribute('aria-label')).toBe('7');
    expect(badge.getAttribute('viewBox')).toBe('0 0 20 15');
    expect(badge.querySelector('text')!.textContent).toBe('7');
    expect(badge.querySelector('rect')!.getAttribute('rx')).toBe('3');
    expect(badge.querySelector('rect')!.getAttribute('stroke-width')).toBe(
      '1.2'
    );
    // a named terminal keeps its name and takes no badge
    expect(
      listed[1].querySelector('.jp-WorkspaceManager-rowLabel')!.textContent
    ).toBe('build');
    expect(
      listed[1].querySelector('.jp-WorkspaceManager-terminalBadge')
    ).toBeNull();
    // the tooltip's first line keeps the terminal number
    expect(listed[0].title.split('\n')[0]).toBe('terminal 7');
  });

  it('ACC-TERM-290-BADGE-TINT: a listed numbered terminal takes the first holding workspace colour in the model order, an unheld one keeps the empty box, and the badge is 18 x 13.5 px filled with the 24 % wash', async () => {
    const server = standard();
    server.terminals = [
      { name: '7', last_activity: iso(0), process: 'claude' },
      { name: '9', last_activity: iso(0), process: 'htop' }
    ];
    // auto-5 sorts first by position and is sky; auto-6 holds 7 too and is peach
    server.workspaces[1] = workspace('auto-6', 60 * 24 * 3, ['terminal:7']);
    server.workspaces.push(workspace('auto-5', 60, ['terminal:7']));
    server.records['auto-6'].position = 1;
    server.records['auto-5'] = { colour: 'sky', position: 0 };
    const { panel } = await mount(server);
    const rows = Array.from(
      openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    const badge = (row: HTMLElement) =>
      row.querySelector<SVGElement>('.jp-WorkspaceManager-terminalBadge')!;
    // 7 takes the first holder's colour, not the second's
    expect(Array.from(badge(rows[0]).classList)).toEqual([
      'jp-WorkspaceManager-terminalBadge',
      'jp-mod-sky',
      'jp-mod-coloured'
    ]);
    // the tooltip names the holders in the badge's order
    expect(rows[0].title).toContain('Workspaces: auto-5, auto-6');
    // 9 is in no workspace: the empty box, no colour class
    expect(Array.from(badge(rows[1]).classList)).toEqual([
      'jp-WorkspaceManager-terminalBadge'
    ]);
    // the box is 18 x 13.5 px and a coloured rect takes the card header's 24 % wash
    const sheet = readFileSync(
      join(__dirname, '..', '..', 'style', 'base.css'),
      'utf8'
    );
    const rule = sheet
      .match(/\.jp-WorkspaceManager-terminalBadge\s*\{([^}]*)\}/)![1]
      .replace(/\s+/g, ' ');
    expect(rule).toContain('width: 18px;');
    expect(rule).toContain('height: 13.5px;');
    expect(sheet).toMatch(
      /\.jp-WorkspaceManager-terminalBadge\.jp-mod-coloured rect\s*\{\s*fill: var\(--wm-shade\);\s*\}/
    );
    for (const colour of [
      'rose',
      'peach',
      'lemon',
      'mint',
      'sky',
      'lavender'
    ]) {
      expect(sheet).toContain(
        `.jp-WorkspaceManager-terminalBadge.jp-mod-${colour}`
      );
    }
  });

  it('ACC-KERNEL-318-ICON-TINT: a listed kernel held by two workspaces tints its icon with the first holder’s colour at the 45 % ink, an unheld kernel and a card row keep the plain icon, and the stylesheet rules every colour', async () => {
    const server = standard();
    server.kernels.push({
      id: 'k2',
      name: 'python3',
      last_activity: iso(5),
      execution_state: 'idle',
      connections: 0
    });
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'a.ipynb',
      type: 'notebook',
      kernel: server.kernels[1]
    });
    // auto-5 sorts first by position and is sky; auto-6 holds k2 too and is peach
    server.workspaces[1] = workspace('auto-6', 60 * 24 * 3, [
      'terminal:1',
      'notebook:a.ipynb'
    ]);
    server.workspaces.push(workspace('auto-5', 60, ['notebook:a.ipynb']));
    server.records['auto-6'].position = 1;
    server.records['auto-5'] = { colour: 'sky', position: 0 };
    const { panel } = await mount(server);
    const body = openSection(panel, 'kernels');
    const icon = (root: HTMLElement, id: string) =>
      root.querySelector<HTMLElement>(
        `[data-row-key="kernel:${id}"] .jp-WorkspaceManager-rowIcon`
      )!;
    // k2 takes the first holder's colour, not the second's
    expect(Array.from(icon(body, 'k2').classList)).toEqual([
      'jp-WorkspaceManager-rowIcon',
      'jp-WorkspaceManager-kernelIcon',
      'jp-mod-sky',
      'jp-mod-coloured'
    ]);
    // k1 is in no workspace: the plain glyph, no colour class
    expect(Array.from(icon(body, 'k1').classList)).toEqual([
      'jp-WorkspaceManager-rowIcon'
    ]);
    // a card row shows the kernel as the second glyph of its tab row's icon wrapper, never a tinted icon
    openSection(panel, 'workspaces');
    triangle(panel, 'w:auto-6').click();
    const tabIcon = card(panel, 'w:auto-6').querySelector<HTMLElement>(
      '[data-row-key="notebook:a.ipynb"] .jp-WorkspaceManager-rowIcon'
    )!;
    expect(Array.from(tabIcon.classList)).toEqual([
      'jp-WorkspaceManager-rowIcon',
      'jp-WorkspaceManager-rowIcons'
    ]);
    expect(Array.from(tabIcon.lastElementChild!.classList)).toEqual([]);
    // every colour has a kernel-icon rule; the ink is the terminal badge's 45 % mix over the inverse layout colour 1, and the glyph's own fill takes it
    const sheet = readFileSync(
      join(__dirname, '..', '..', 'style', 'base.css'),
      'utf8'
    );
    for (const colour of [
      'rose',
      'peach',
      'lemon',
      'mint',
      'sky',
      'lavender'
    ]) {
      expect(sheet).toContain(
        `.jp-WorkspaceManager-kernelIcon.jp-mod-${colour}`
      );
    }
    expect(sheet).toMatch(
      /\.jp-WorkspaceManager-kernelIcon\.jp-mod-coloured\s*\{\s*color: color-mix\(in srgb, var\(--wm-hue\) 45%, var\(--jp-inverse-layout-color1\)\);\s*\}/
    );
    expect(sheet).toMatch(
      /\.jp-WorkspaceManager-kernelIcon\.jp-mod-coloured svg \[fill\]\s*\{\s*fill: currentcolor;\s*\}/
    );
  });

  it('ACC-TERM-291-ATTACH-TOOLTIP: a TERMINALS row always states its attachment, naming every holder or reading none, and a card row names its own workspace', async () => {
    const server = standard();
    server.terminals.push({
      name: '9',
      last_activity: iso(0),
      process: 'htop'
    });
    const { panel } = await mount(server);
    // a card row's holders include its own workspace
    triangle(panel, 'w:auto-6').click();
    const cardRow = Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    ).find(r => r.title.startsWith('terminal 1'))!;
    expect(cardRow.title).toContain('Workspaces: auto-6');
    // terminal 1 is auto-6's; terminal 9 is in no workspace
    const rows = Array.from(
      openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    const listed = (name: string) =>
      rows.find(r => r.title.startsWith(`terminal ${name}`))!;
    expect(listed('1').title).toContain('Workspaces: auto-6');
    expect(listed('9').title).toContain('Workspaces: none');
  });

  it('ACC-ACCORD-292-SHUTDOWN-MENU: the KERNELS and TERMINALS band power button opens Shut down all and Shut down detached, the detached entry disables with none, each entry shuts its own items down, and LANGUAGE SERVERS keeps its direct Shut down all', async () => {
    const server = standard();
    // terminal 1 is auto-6's, terminal 9 is in no workspace; k1 serves auto-6's notebook
    server.terminals.push({
      name: '9',
      last_activity: iso(0),
      process: 'htop'
    });
    server.workspaces[1] = workspace('auto-6', 60 * 24 * 3, [
      'notebook:a.ipynb',
      'terminal:1'
    ]);
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    const managers = new RunningSessionManagers();
    const shutdownAll = jest.fn();
    managers.add({
      ...manager('Language servers', []),
      running: () => [{ label: () => 'pylsp (python)', icon: () => '' }],
      shutdownAll,
      shutdownAllConfirmationText: 'Shut down every language server?'
    });
    const { panel, app } = await mount(server, { managers });
    const bandButton = (key: string, label: string) =>
      Array.from(sectionHeader(panel, key).querySelectorAll('button')).find(
        b => b.getAttribute('aria-label') === label
      )!;
    const items = () =>
      Array.from(
        document.querySelectorAll('.jp-WorkspaceManager-menu .lm-Menu-item')
      );

    // KERNELS: k1 is held by auto-6, so no kernel is detached
    const kernels = bandButton('kernels', 'Shut down');
    expect(kernels.title).toBe('Shut down');
    kernels.click();
    await settle();
    expect(menuLabels()).toEqual(['Shut down all', 'Shut down detached']);
    expect(items()[0].classList).toContain('jp-WorkspaceManager-danger');
    expect(items()[1].classList).toContain('jp-WorkspaceManager-danger');
    expect(items()[0].classList).not.toContain('lm-mod-disabled');
    expect(items()[1].classList).toContain('lm-mod-disabled');
    pressKey(document.querySelector('.jp-WorkspaceManager-menu')!, 27);
    await settle();

    // TERMINALS: terminal 9 is detached, so the entry is enabled and shuts only it down
    expect(bandButton('terminals', 'Shut down').title).toBe('Shut down');
    bandButton('terminals', 'Shut down').click();
    await settle();
    expect(items()[1].classList).not.toContain('lm-mod-disabled');
    chooseMenuItem(1); // Shut down detached
    await waitForDialog();
    expect(dialogText()).toContain('Shut down detached?');
    expect(dialogBody()).toContain('Shut down 1 detached terminal.');
    await dangerDialog();
    await settle();
    expect(app.serviceManager.terminals.shutdown.mock.calls).toEqual([['9']]);

    // Shut down all keeps its count and shuts every item of the section
    bandButton('terminals', 'Shut down').click();
    chooseMenuItem(0);
    await waitForDialog();
    expect(dialogText()).toContain('Shut down all?');
    expect(dialogBody()).toContain('Shut down 2 terminals.');
    await dangerDialog();
    await settle();
    expect(app.serviceManager.terminals.shutdown.mock.calls).toEqual([
      ['9'],
      ['1'],
      ['9']
    ]);

    // LANGUAGE SERVERS keeps the single Shut down all and its direct dialog
    expect(bandButton('servers', 'Shut down all').title).toBe('Shut down all');
    bandButton('servers', 'Shut down all').click();
    await waitForDialog();
    expect(dialogText()).toContain('Shut down all?');
    await dismissDialog();
    await settle();
    expect(shutdownAll).not.toHaveBeenCalled();
  });

  it('ACC-PANEL-327-TERM-CLEAN: the TERMINALS band carries the clean eraser beside the power button, disables it while every terminal is held, and a click shuts down only what is still unattached when the confirmation returns', async () => {
    const server = standard();
    const { panel, app } = await mount(server);
    // terminal 1 is auto-6's: every terminal is held, so the eraser does nothing
    const headerButtons = () =>
      Array.from(sectionHeader(panel, 'terminals').querySelectorAll('button'));
    expect(headerButtons().map(b => b.getAttribute('aria-label'))).toEqual([
      'Clean up terminals',
      'Shut down'
    ]);
    expect(
      headerButtons().map(b =>
        b.querySelector('svg')!.getAttribute('data-icon')
      )
    ).toEqual([
      '@stellarshenson/jupyterlab-workspace-manager-extension:eraser',
      '@stellarshenson/jupyterlab-workspace-manager-extension:power'
    ]);
    expect(bandEraser(panel, 'terminals').disabled).toBe(true);

    // terminal 9 is in no workspace: the eraser enables
    server.terminals.push({
      name: '9',
      last_activity: iso(0),
      process: 'htop'
    });
    await panel.refresh();
    expect(bandEraser(panel, 'terminals').disabled).toBe(false);

    // the confirmation Shut down detached asks, held open while the world changes
    let release!: (value: boolean) => void;
    const ask = jest
      .spyOn(dialogs, 'confirm')
      .mockReturnValue(new Promise<boolean>(resolve => (release = resolve)));
    bandEraser(panel, 'terminals').click();
    expect(ask).toHaveBeenCalledWith(
      'Shut down detached?',
      'Shut down 1 detached terminal.',
      'Shut down detached'
    );
    // while the dialog is open, terminal 9 is attached to auto-6 and terminal 8 starts detached
    server.workspaces[1] = workspace('auto-6', 60 * 24 * 3, [
      'terminal:1',
      'terminal:9'
    ]);
    server.terminals.push({
      name: '8',
      last_activity: iso(0),
      process: 'fish'
    });
    release(true);
    await settle();

    // the fresh read leaves 9 and 1 alone and shuts down 8 alone
    expect(app.serviceManager.terminals.shutdown.mock.calls).toEqual([['8']]);
    expect(app.serviceManager.kernels.shutdown).not.toHaveBeenCalled();
  });

  it('ACC-PANEL-328-KERNEL-CLEAN: the KERNELS eraser is disabled while no detached kernel is idle, and a click shuts down the idle detached kernel only, leaving a busy detached kernel and a held one, with the power menu unchanged', async () => {
    const server = standard();
    // k1 serves auto-6's notebook and is held; k2 is detached and busy
    server.workspaces[1] = workspace('auto-6', 60 * 24 * 3, [
      'notebook:a.ipynb',
      'terminal:1'
    ]);
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.kernels.push({
      id: 'k2',
      name: 'python3',
      last_activity: iso(2),
      execution_state: 'busy',
      connections: 0
    });
    const { panel, app } = await mount(server);
    // k1 is held and k2 is busy: no detached idle kernel, so the eraser does nothing
    expect(bandEraser(panel, 'kernels').disabled).toBe(true);

    // k3 is idle and in no workspace: the eraser enables
    server.kernels.push({
      id: 'k3',
      name: 'python3',
      last_activity: iso(2),
      execution_state: 'idle',
      connections: 0
    });
    await panel.refresh();
    expect(bandEraser(panel, 'kernels').disabled).toBe(false);

    const ask = jest.spyOn(dialogs, 'confirm').mockResolvedValue(true);
    bandEraser(panel, 'kernels').click();
    await settle();
    expect(ask).toHaveBeenCalledWith(
      'Shut down detached?',
      'Shut down 1 detached kernel.',
      'Shut down detached'
    );
    expect(app.serviceManager.kernels.shutdown.mock.calls).toEqual([['k3']]);
    expect(app.serviceManager.terminals.shutdown).not.toHaveBeenCalled();

    // the power button keeps its menu
    bandPower(panel, 'kernels').click();
    await settle();
    expect(menuLabels()).toEqual(['Shut down all', 'Shut down detached']);
    pressKey(document.querySelector('.jp-WorkspaceManager-menu')!, 27);
    await settle();
  });

  it('ACC-TERM-272-TOOLTIP-NUMBER: a numbered terminal tooltip starts with terminal 7 and its label is the 7 badge, a named one starts with terminal build', async () => {
    const server = standard();
    server.terminals = [
      { name: '7', last_activity: iso(0), process: 'claude' },
      { name: 'build', last_activity: iso(0), process: 'make' }
    ];
    const { panel } = await mount(server);
    const rows = Array.from(
      openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    expect(rows.map(r => r.title.split('\n')[0])).toEqual([
      'terminal 7',
      'terminal build'
    ]);
    expect(
      rows.map(
        r => r.querySelector('.jp-WorkspaceManager-rowLabel')!.textContent
      )
    ).toEqual(['7', 'build']);
  });

  it('ACC-LISTS-273-CURRENT-ROW: the row of the current widget carries jp-mod-current, no other row does, and a change of the current widget moves the class', async () => {
    const server = standard();
    const { tab } = liveTab('notes.md');
    const terminal = new Widget();
    terminal.title.label = 'terminal 1';
    (terminal as any).content = {
      hasClass: (name: string) => name === 'jp-Terminal',
      session: { name: '1' }
    };
    Widget.attach(terminal, document.body);
    const { panel, app } = await mount(server, { live: [tab, terminal] });
    current(app, tab);
    triangle(panel, 'w:default').click();
    const rows = () =>
      Array.from(
        card(panel, 'w:default').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      );
    // the document row first, the terminal row after it
    expect(rows()).toHaveLength(2);
    expect(rows()[0].classList).toContain('jp-mod-current');
    expect(rows()[0].getAttribute('aria-current')).toBe('true');
    expect(rows()[1].classList).not.toContain('jp-mod-current');
    expect(rows()[1].getAttribute('aria-current')).toBeNull();

    current(app, terminal);
    expect(rows()[0].classList).not.toContain('jp-mod-current');
    expect(rows()[0].getAttribute('aria-current')).toBeNull();
    expect(rows()[1].classList).toContain('jp-mod-current');
    expect(rows()[1].getAttribute('aria-current')).toBe('true');
    // another card naming the same terminal: only this window's card follows the shell
    triangle(panel, 'w:auto-6').click();
    const other = Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    ).find(r => r.title.startsWith('terminal 1\n'))!;
    expect(other).toBeDefined();
    expect(other.classList).not.toContain('jp-mod-current');
    expect(other.getAttribute('aria-current')).toBeNull();
    // no kernel row takes the current light
    expect($$(panel, '.jp-WorkspaceManager-row.jp-mod-current')).toEqual([
      rows()[1]
    ]);
    expect($$(panel, '.jp-WorkspaceManager-row[aria-current="true"]')).toEqual([
      rows()[1]
    ]);
  });

  it('ACC-KERNEL-72-GLYPH, ACC-KERNEL-156-DISPLAY-NAME, ACC-KERNEL-48-ROW, ACC-KERNEL-282-TOOLTIP-MEMORY: a kernel row shows kernelIcon and, with no session, its id in the code font; selected, the display name of its kernelspec; its tooltip the display name, the state and the memory', async () => {
    const { panel } = await mount(standard());
    const row = openSection(panel, 'kernels').querySelector<HTMLElement>(
      '.jp-WorkspaceManager-row'
    )!;
    const label = row.querySelector('.jp-WorkspaceManager-rowLabel')!;
    expect(label.textContent).toBe('k1');
    expect(label.classList).toContain('jp-WorkspaceManager-code');
    expect(row.textContent).not.toContain(PYTHON);
    row.focus();
    expect(
      row.querySelector('.jp-WorkspaceManager-rowDetail > span')!.textContent
    ).toBe(PYTHON);
    expect(row.title).toBe(`${PYTHON}\nidle\nMemory: -`);
    expect(
      row
        .querySelector('.jp-WorkspaceManager-rowIcon svg')!
        .getAttribute('data-icon')
    ).toBe('ui-components:kernel');
  });

  it('ACC-LISTS-209-ROW-LINE, ACC-TERM-42-PROCESS, ACC-KERNEL-49-STATE: an unselected tab, terminal or kernel row shows its name, a terminal its process, a kernel its state word, and the time only; a card document row shows its kernel state word and dot, in a card and in KERNELS', async () => {
    const server = standard();
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'work/a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.workspaces[1] = workspace('auto-6', 60, [
      'editor:docs/README.md',
      'terminal:1',
      'notebook:work/a.ipynb'
    ]);
    server.resources = { k1: { memory: 150 * 2 ** 20, cpu: 12.6 } };
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const text = (root: HTMLElement) =>
      Array.from(
        root.querySelectorAll<HTMLElement>('.jp-WorkspaceManager-row')
      ).map(r => r.textContent);
    expect(text(card(panel, 'w:auto-6'))).toEqual([
      'README.md',
      'a.ipynbidle5m ago',
      'claudenow'
    ]);
    expect($(panel, '.jp-WorkspaceManager-rowDetail')).toBeNull();
    // a card document row: the state word in the line, the state span's title and the dot's aria-label
    const document = Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    ).find(r => r.title === 'work/a.ipynb')!;
    const dot = document.querySelector('.jp-WorkspaceManager-dot')!;
    expect(
      document.querySelector('.jp-WorkspaceManager-state')!.textContent
    ).toBe('idle');
    expect(
      document
        .querySelector('.jp-WorkspaceManager-state')!
        .getAttribute('title')
    ).toBe('idle');
    expect(dot.getAttribute('role')).toBe('img');
    expect(dot.getAttribute('aria-label')).toBe('idle');
    expect(dot.classList).toContain('jp-mod-idle');
    // ACC-KERNEL-49-STATE: the word in the line, the title and the dot's aria-label
    const state = (root: HTMLElement) => {
      const row = root.querySelector<HTMLElement>('.jp-WorkspaceManager-row')!;
      const dot = row.querySelector('.jp-WorkspaceManager-dot')!;
      expect(row.querySelector('.jp-WorkspaceManager-state')!.textContent).toBe(
        'idle'
      );
      expect(row.title.split('\n')).toContain('idle');
      expect(dot.getAttribute('role')).toBe('img');
      expect(dot.getAttribute('aria-label')).toBe('idle');
      expect(dot.classList).toContain('jp-mod-idle');
    };
    // one section open at a time: KERNELS is opened, then TERMINALS
    expect(text(openSection(panel, 'kernels'))).toEqual([
      'a.ipynb150 MBidle5m ago'
    ]);
    state(sectionBody(panel, 'kernels'));
    expect(text(openSection(panel, 'terminals'))).toEqual(['1claudenow']);
    // the kernel type, the path and the folder, and the CPU wait for the selection; the memory does not (ACC-KERNEL-281-ROW-MEMORY)
    for (const hidden of [PYTHON, 'docs', 'work/', '%']) {
      expect(
        panel.node.querySelector('.jp-WorkspaceManager-list')!.textContent
      ).not.toContain(hidden);
    }
  });

  it('ACC-TERM-253-PATH-TOOLTIP: a terminal row with a path shows it after the process, inside a bdi, and its tooltip carries it on its Path line', async () => {
    const server = standard();
    server.terminals[0].cwd = '/home/lab/work';
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const row = $$(panel, '.jp-WorkspaceManager-row').find(r =>
      r.title.startsWith('terminal 1\n')
    )!;
    expect(row.title).toBe(
      [
        'terminal 1',
        'Process: claude',
        'Path: /home/lab/work',
        'Memory: -',
        activeNow(server.terminals[0]),
        'Workspaces: auto-6'
      ].join('\n')
    );
    expect(row.textContent).toBe('claude/home/lab/worknow');
    expect(
      row.querySelector(
        '.jp-WorkspaceManager-rowProcess + .jp-WorkspaceManager-rowPathSlot > .jp-WorkspaceManager-rowPath > bdi'
      )!.textContent
    ).toBe('/home/lab/work');
  });

  it('ACC-TERM-256-PATH-UNREAD: a terminal with cwd null or no cwd shows its row and tooltip as before, with no path element; with no process the path stays out of the line and in the tooltip', async () => {
    const server = standard();
    server.terminals.push(
      { name: '2', last_activity: iso(0), process: 'bash', cwd: null },
      { name: '3', last_activity: iso(0), process: null, cwd: '/srv' }
    );
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:1',
      'terminal:2',
      'terminal:3'
    ]);
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const rows = Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    expect(rows.map(r => r.textContent)).toEqual([
      'claudenow',
      'bashnow',
      'now'
    ]);
    const [one, two, three] = server.terminals.map(activeNow);
    expect(rows.map(r => r.title)).toEqual([
      `terminal 1\nProcess: claude\nMemory: -\n${one}\nWorkspaces: auto-6`,
      `terminal 2\nProcess: bash\nMemory: -\n${two}\nWorkspaces: auto-6`,
      `terminal 3\nPath: /srv\nMemory: -\n${three}\nWorkspaces: auto-6`
    ]);
    expect($(panel, '.jp-WorkspaceManager-rowPath')).toBeNull();
  });

  it('ACC-TERM-259-TOOLTIP-DETAILS, ACC-TERM-261-TAB-NAME: a terminal row shows its tab name, and its tooltip holds its seven lines in order in a card and in TERMINALS; a line with no value is left out, and with no last activity the exact time', async () => {
    const server = standard();
    Object.assign(server.terminals[0], {
      process: 'vim',
      command: 'vim notes.md',
      cwd: '/srv/work'
    });
    server.terminals.push(
      { name: '2', last_activity: iso(0), process: 'bash' },
      { name: '3' }
    );
    server.workspaces[0] = workspace('default', 1, ['terminal:1']);
    const tab = (name: string, title: string) => {
      const widget = new Widget();
      widget.title.label = title;
      (widget as any).content = { hasClass: () => true, session: { name } };
      return widget;
    };
    const { panel } = await mount(server, {
      live: [tab('1', 'my tab'), tab('2', 'Terminal 2')]
    });
    triangle(panel, 'w:default').click();
    const rows = () =>
      Array.from(
        panel.node.querySelectorAll<HTMLElement>('.jp-WorkspaceManager-row')
      );
    const [one, two, three] = server.terminals.map(t => t.last_activity);
    const every = [
      'terminal 1',
      'Tab: my tab',
      'Process: vim',
      'Command: vim notes.md',
      'Path: /srv/work',
      'Memory: -',
      activeNow({ last_activity: one })
    ];
    // this window's card: its own workspace first, then the other holder
    expect(rows().map(r => r.textContent)).toEqual([
      'my tab/srv/worknow',
      'bashnow'
    ]);
    expect(rows().map(r => r.title)).toEqual([
      [...every, 'Workspaces: default, auto-6'].join('\n'),
      // a default tab name says nothing, so the row falls back to the process and has no Tab line
      [
        'terminal 2',
        'Process: bash',
        'Memory: -',
        activeNow({ last_activity: two })
      ]
        .concat('Workspaces: default')
        .join('\n')
    ]);
    openSection(panel, 'terminals');
    expect(rows().map(r => r.textContent)).toEqual([
      '1my tab/srv/worknow',
      '2bashnow',
      '3never'
    ]);
    expect(rows().map(r => r.title)).toEqual([
      // a listed row names every holder in the model's order, the first one's colour on its badge
      [...every, 'Workspaces: auto-6, default'].join('\n'),
      [
        'terminal 2',
        'Process: bash',
        'Memory: -',
        activeNow({ last_activity: two })
      ]
        .concat('Workspaces: default')
        .join('\n'),
      // no process, no last activity and no workspace, which the tooltip states
      'terminal 3\nMemory: -\nLast activity: never\nWorkspaces: none'
    ]);
    expect(three).toBeUndefined();
  });

  it('ACC-TERM-259-TOOLTIP-DETAILS: a tab title and a command holding two percent signs and a space read in the tooltip as they do in the row and on the server', async () => {
    const server = standard();
    Object.assign(server.terminals[0], { command: 'echo 50%% done' });
    server.workspaces[0] = workspace('default', 1, ['terminal:1']);
    const tab = new Widget();
    tab.title.label = '50%% done';
    (tab as any).content = {
      hasClass: () => true,
      session: { name: '1' }
    };
    const { panel } = await mount(server, { live: [tab] });
    triangle(panel, 'w:default').click();
    const row = $(panel, '.jp-WorkspaceManager-row') as HTMLElement;
    expect(row.textContent).toBe('50%% donenow');
    expect(row.title.split('\n').slice(0, 4)).toEqual([
      'terminal 1',
      'Tab: 50%% done',
      'Process: claude',
      'Command: echo 50%% done'
    ]);
  });

  it('ACC-TERM-259-TOOLTIP-DETAILS: a newline in a tab name, a process or a path leaves each on its one tooltip line, and a run of carriage returns and newlines reads as one space', async () => {
    const server = standard();
    Object.assign(server.terminals[0], {
      process: 'wm-x\ny',
      cwd: '/tmp/wm-fix-a\r\n\nb'
    });
    server.workspaces[0] = workspace('default', 1, ['terminal:1']);
    const tab = new Widget();
    tab.title.label = 'first\nsecond';
    (tab as any).content = {
      hasClass: () => true,
      session: { name: '1' }
    };
    const { panel } = await mount(server, { live: [tab] });
    triangle(panel, 'w:default').click();
    const row = $(panel, '.jp-WorkspaceManager-row') as HTMLElement;
    expect(row.title.split('\n')).toEqual([
      'terminal 1',
      'Tab: first second',
      'Process: wm-x y',
      'Path: /tmp/wm-fix-a b',
      'Memory: -',
      activeNow(server.terminals[0]),
      'Workspaces: default, auto-6'
    ]);
  });

  it('ACC-LISTS-210-ROW-SELECT, ACC-TERM-42-PROCESS, ACC-TERM-44-PROCESS-UNREAD: a focused row is the one selected row and shows its detail line; the arrow keys move it; a terminal row has no detail line, its process shows once in its line, and with no readable process it shows none', async () => {
    const server = standard();
    server.terminals.push({ name: '2', last_activity: iso(0), process: null });
    server.workspaces[1] = workspace('auto-6', 60, [
      'editor:docs/README.md',
      'terminal:1',
      'terminal:2'
    ]);
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const rows = Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    const selected = () => $$(panel, '.jp-mod-selected');
    const detail = () =>
      $(panel, '.jp-mod-selected .jp-WorkspaceManager-rowDetail')
        ?.textContent ?? null;
    rows[0].focus();
    expect(selected()).toEqual([rows[0]]);
    expect(detail()).toBe('docs');
    rows[0].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })
    );
    expect(document.activeElement).toBe(rows[1]);
    expect(selected()).toEqual([rows[1]]);
    expect(detail()).toBeNull();
    expect(rows[1].textContent).toBe('claudenow');
    rows[1].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })
    );
    expect(selected()).toEqual([rows[2]]);
    expect(detail()).toBeNull();
    expect(rows[2].textContent).toBe('now');
    // a row of a section takes the selection from the card's row
    const listed = openSection(panel, 'terminals').querySelector<HTMLElement>(
      '.jp-WorkspaceManager-row'
    )!;
    listed.focus();
    expect(selected()).toEqual([listed]);
    expect(detail()).toBeNull();
    expect(listed.textContent).toBe('1claudenow');
    // a reload keeps it while its item exists
    await panel.refresh();
    expect(selected()).toEqual([listed]);
    server.terminals = server.terminals.filter(t => t.name !== '1');
    await panel.refresh();
    expect(selected()).toEqual([]);
  });

  it('ACC-LISTS-260-ROW-LIT: a row of this window stays lit while its tab takes the focus and stays current; another tab takes the light away and going back by the tab bar does not return it', async () => {
    const other = liveTab('other.md');
    const { tab, input } = liveTab('notes.md');
    const { panel, app } = await mount(standard(), {
      live: [tab, other.tab]
    });
    current(app, other.tab);
    triangle(panel, 'w:default').click();
    const row = Array.from(
      card(panel, 'w:default').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    ).find(r => r.textContent!.startsWith('notes.md'))!;
    const selected = () => $$(panel, '.jp-mod-selected');

    row.focus();
    expect(selected()).toEqual([row]);
    // the focus lands in the tab while the shell still names the other tab
    input.focus();
    expect(app.shell.currentWidget).toBe(other.tab);
    expect(selected()).toEqual([row]);
    current(app, tab);
    expect(selected()).toEqual([row]);
    await panel.refresh();
    expect(selected()).toEqual([row]);

    // the shell's current tab follows the focus
    other.input.focus();
    current(app, other.tab);
    expect(selected()).toEqual([]);
    input.focus();
    current(app, tab);
    expect(selected()).toEqual([]);
  });

  it('ACC-LISTS-260-ROW-LIT: a row with no tab is lit while it holds the focus: a browser window losing the focus keeps the light, the focus leaving for an element or for nothing takes it away, the arrow keys still move it', async () => {
    const server = standard();
    server.kernels.push({ ...server.kernels[0], id: 'k2' });
    const { tab, input } = liveTab('notes.md');
    const { panel, app } = await mount(server, { live: [tab] });
    current(app, tab);
    const rows = Array.from(
      openSection(panel, 'kernels').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    const selected = () => $$(panel, '.jp-mod-selected');

    rows[0].focus();
    expect(selected()).toEqual([rows[0]]);
    // a window that loses the focus: no target, and the row stays the active element
    rows[0].dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(selected()).toEqual([rows[0]]);
    // the shell moves its current tab while the row holds the focus
    current(app, null);
    expect(selected()).toEqual([rows[0]]);

    rows[0].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })
    );
    expect(document.activeElement).toBe(rows[1]);
    expect(selected()).toEqual([rows[1]]);

    input.focus();
    expect(selected()).toEqual([]);
    rows[1].focus();
    expect(selected()).toEqual([rows[1]]);
    rows[1].blur();
    expect(selected()).toEqual([]);
  });

  it('ACC-LISTS-260-ROW-LIT: a KERNELS row stays lit with its detail lines while the tab of its document is current, a tab its click opened included', async () => {
    const server = standard();
    server.sessions.push({
      id: 's1',
      path: 'eda.ipynb',
      name: 'eda.ipynb',
      type: 'notebook',
      kernel: { id: 'k1', name: 'python3' }
    });
    const other = liveTab('other.md');
    const live: Widget[] = [other.tab];
    const { panel, app } = await mount(server, { live });
    current(app, other.tab);
    const row = openSection(panel, 'kernels').querySelector<HTMLElement>(
      '.jp-WorkspaceManager-row'
    )!;
    const selected = () => $$(panel, '.jp-mod-selected');
    row.focus();
    expect(selected()).toEqual([row]);

    // the tab opens after the panel's last render, and takes the focus
    const { tab, input } = liveTab('eda.ipynb', true);
    live.push(tab);
    input.focus();
    expect(selected()).toEqual([row]);
    current(app, tab);
    expect(selected()).toEqual([row]);
    expect(row.querySelector('.jp-WorkspaceManager-rowDetail')).not.toBeNull();

    other.input.focus();
    current(app, other.tab);
    expect(selected()).toEqual([]);
    expect(row.querySelector('.jp-WorkspaceManager-rowDetail')).toBeNull();
  });

  it('ACC-KERNEL-196-KERNEL-DETAILS, ACC-KERNEL-281-ROW-MEMORY: a KERNELS row shows its memory in the line and, selected, the display name, the session path and the CPU, refreshed by the poll; figures the server cannot read show a dash; a kernel with no session shows no path; a card document row shows its file name, its kernel state word and dot, and age', async () => {
    const server = standard();
    server.kernels.push({
      ...server.kernels[0],
      id: 'k2',
      execution_state: 'busy'
    });
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'work/a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.workspaces[1] = workspace('auto-6', 60, ['notebook:work/a.ipynb']);
    server.resources = {
      k1: { memory: 150 * 2 ** 20, cpu: 12.6 },
      k2: { memory: null, cpu: null }
    };
    const { panel } = await mount(server);

    // each row selected in turn: its name, then the parts of its detail line
    const shown = () =>
      Array.from(
        openSection(panel, 'kernels').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      ).map(r => {
        r.focus();
        return [
          r.querySelector('.jp-WorkspaceManager-rowLabel')!.textContent,
          ...Array.from(
            r.querySelectorAll('.jp-WorkspaceManager-rowDetail > span')
          ).map(x => x.textContent)
        ];
      });
    // the path on a second detail line
    openSection(panel, 'kernels');
    const row = $(panel, '[data-section="kernels"] .jp-WorkspaceManager-row')!;
    row.focus();
    expect(
      Array.from(row.querySelectorAll('.jp-WorkspaceManager-rowDetail')).map(
        d => d.textContent
      )
    ).toEqual([`${PYTHON}13%`, 'work/a.ipynb']);
    expect(
      row.querySelector('.jp-WorkspaceManager-rowDetail > span')!.className
    ).toBe('jp-mod-shrink jp-WorkspaceManager-type');
    // the memory stands in the line, selected or not
    expect(
      row.querySelector('.jp-WorkspaceManager-rowMemory')!.textContent
    ).toBe('150 MB');
    expect(shown()).toEqual([
      ['a.ipynb', PYTHON, '13%', 'work/', 'a.ipynb'],
      ['k2', PYTHON, '-']
    ]);

    server.resources.k1 = { memory: 3 * 2 ** 30, cpu: 0.2 };
    await panel.refresh();
    expect(shown()[0]).toEqual(['a.ipynb', PYTHON, '0%', 'work/', 'a.ipynb']);

    openSection(panel, 'workspaces');
    triangle(panel, 'w:auto-6').click();
    const cardRow = Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    ).find(r => r.title === 'work/a.ipynb')!;
    expect(cardRow.textContent).toBe('a.ipynbidle5m ago');
    cardRow.focus();
    const cardDetail = cardRow.querySelector(
      '.jp-WorkspaceManager-rowDetail > span'
    )!;
    expect(cardDetail.className).toBe('jp-WorkspaceManager-code');
    expect(cardDetail.textContent).toBe('work');
  });

  it('ACC-LISTS-277-KERNEL-GLYPH: a card row of a document with a running kernel shows its file icon then kernelIcon; a document with no kernel shows one glyph', async () => {
    const server = standard();
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'work/a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.workspaces[1] = workspace('auto-6', 60, [
      'notebook:work/a.ipynb',
      'editor:docs/README.md'
    ]);
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const rows = Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    );
    const notebookRow = rows.find(r => r.title === 'work/a.ipynb')!;
    expect(
      Array.from(
        notebookRow.querySelectorAll('.jp-WorkspaceManager-rowIcons > span svg')
      ).map(svg => svg.getAttribute('data-icon'))
    ).toEqual(['ui-components:file', 'ui-components:kernel']);
    const documentRow = rows.find(r => r.title === 'docs/README.md')!;
    expect(
      documentRow.querySelector('.jp-WorkspaceManager-rowIcons')
    ).toBeNull();
    expect(
      documentRow.querySelectorAll('.jp-WorkspaceManager-rowIcon svg')
    ).toHaveLength(1);
  });

  it("DEF-PANEL-95-WEBTAB-ICON, ACC-LISTS-304-PATHLESS-ICON: a saved tab without a path on another workspace's card draws the icon its own window shows; a document keeps its file-type icon", async () => {
    // the icon jupyterlab-lsp registers for its diagnostics panel
    const diagnostics = new LabIcon({
      name: 'lsp:diagnostics',
      svgstr:
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>'
    });
    // each saved entry as its tracker saves it, and the icon its own window gives the tab
    const tabs: { [key: string]: [any, string] } = {
      'workspace-page:p1': [
        { url: '/proxy/9/a.html', title: 'Icon page', icon: '/proxy/9/i.svg' },
        'workspace-page:/proxy/9/i.svg'
      ],
      'workspace-page:p2': [
        { url: '/proxy/9/b.html', title: 'Plain page' },
        pageIcon.name
      ],
      'setting-editor:setting-editor': [{}, settingsIcon.name],
      'json-setting-editor:json-setting-editor': [{}, settingsIcon.name],
      'logconsole:logconsole': [{}, listIcon.name],
      'inspector:inspector': [{}, inspectorIcon.name],
      'help-licenses:licenses': [{ packageFilter: {} }, copyrightIcon.name],
      'plugin-manager:plugins': [{ query: '' }, extensionIcon.name],
      'lsp-diagnostics:listing': [{}, diagnostics.name],
      'codeviewer:cv1': [
        { content: 'print(1)', label: 'a', mimeType: 'text/x-python' },
        pythonIcon.name
      ],
      'codeviewer:cv2': [
        { content: 'x', label: 'b', mimeType: 'text/x-unknown' },
        textEditorIcon.name
      ],
      'editor:docs/README.md': [
        { path: 'docs/README.md', factory: 'Editor' },
        markdownIcon.name
      ]
    };
    const server = standard();
    server.workspaces[1] = workspace('auto-6', 60, Object.keys(tabs));
    for (const [key, [data]] of Object.entries(tabs)) {
      server.workspaces[1].data[key] = { data };
    }
    const { panel, app } = await mount(server);
    app.docRegistry.getFileTypesForPath = (path: string) =>
      path.endsWith('.md') ? [{ icon: markdownIcon }] : [];
    app.docRegistry.fileTypes = () => [
      { name: 'python', mimeTypes: ['text/x-python'], icon: pythonIcon }
    ];
    triangle(panel, 'w:auto-6').click();
    const icon = (key: string) =>
      card(panel, 'w:auto-6').querySelector(
        `[data-row-key="${key}"] .jp-WorkspaceManager-rowIcon svg`
      )!;
    for (const [key, [, name]] of Object.entries(tabs)) {
      expect([key, icon(key).getAttribute('data-icon')]).toEqual([key, name]);
    }
    expect(
      icon('workspace-page:p1').querySelector('image')!.getAttribute('href')
    ).toBe('/proxy/9/i.svg');
  });

  it('ACC-TERM-279-TOOLTIP-MEMORY: a terminal with memory 536870912 carries Memory: 512 MB after Path; null carries Memory: -', async () => {
    const server = standard();
    Object.assign(server.terminals[0], {
      process: 'vim',
      cwd: '/srv/work',
      memory: 536870912
    });
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const row = () =>
      $$(panel, '.jp-WorkspaceManager-row').find(r =>
        r.title.startsWith('terminal 1\n')
      )!;
    let lines = row().title.split('\n');
    expect(lines[lines.indexOf('Path: /srv/work') + 1]).toBe('Memory: 512 MB');
    server.terminals[0].memory = null;
    await panel.refresh();
    lines = row().title.split('\n');
    expect(lines[lines.indexOf('Path: /srv/work') + 1]).toBe('Memory: -');
    expect(row().title).toContain('\nMemory: -');
  });

  it('ACC-ACCORD-284-CLEAR-WORKSPACE: the Clear workspace entry opens one confirmation naming the terminal and kernel it stops, stops them, then empties the saved layout', async () => {
    const server = standard();
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'work/a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:1',
      'notebook:work/a.ipynb'
    ]);
    const { panel, app } = await mount(server);
    openMenu(panel, 'w:auto-6');
    expect(menuLabels()).toContain('Clear workspace');
    chooseMenuItem(2); // Clear workspace
    await waitForDialog();
    expect(dialogText()).toContain('Clear workspace auto-6?');
    expect(dialogText()).toContain('terminal 1');
    expect(dialogText()).toContain(`kernel ${PYTHON}`);
    await dangerDialog();
    await settle();
    expect(app.serviceManager.terminals.shutdown).toHaveBeenCalledWith('1');
    expect(app.serviceManager.kernels.shutdown).toHaveBeenCalledWith('k1');
    const saved = server.saved!['auto-6'];
    expect(saved.data['layout-restorer:data'].main.dock).toBeNull();
    expect(
      Object.keys(saved.data).filter(key => key !== 'layout-restorer:data')
    ).toEqual([]);
  });

  it('ACC-ACCORD-284-CLEAR-WORKSPACE: a tab the unsaved-document prompt keeps open keeps its process, while a tab the close ends stops its own', async () => {
    const clear = async (closeAll: boolean) => {
      const server = standard();
      server.sessions.push({
        id: 's1',
        name: 'a.ipynb',
        path: 'work/a.ipynb',
        type: 'notebook',
        kernel: server.kernels[0]
      });
      const notebook = liveTab('work/a.ipynb', true);
      const terminal = new Widget();
      (terminal as any).content = {
        hasClass: (name: string) => name === 'jp-Terminal',
        session: { name: '1' }
      };
      const live = [notebook.tab, terminal];
      // the panel closes a non-document tab itself, as close-all closes it
      (terminal as any).close = () => {
        live.splice(live.indexOf(terminal), 1);
        terminal.dispose();
      };
      const { panel, app } = await mount(server, {
        live,
        cancelClose: !closeAll
      });
      openMenu(panel, 'w:default');
      // Clear workspace is the first enabled item of this window's card
      chooseMenuItem(0);
      await waitForDialog();
      await dangerDialog();
      await settle();
      return { app, notebook };
    };

    // Cancel: the terminal closed, the notebook stays open with its kernel
    const { app: kept, notebook } = await clear(false);
    expect(kept.serviceManager.terminals.shutdown).toHaveBeenCalledWith('1');
    expect(kept.serviceManager.kernels.shutdown).not.toHaveBeenCalled();
    // disposing the kept notebook later must not stop its kernel (Detach keeps it)
    notebook.tab.dispose();
    await settle();
    expect(kept.serviceManager.kernels.shutdown).not.toHaveBeenCalled();

    // Discard: the terminal stops, the document disposes before the kernel filter
    const { app: closed } = await clear(true);
    expect(closed.serviceManager.terminals.shutdown).toHaveBeenCalledWith('1');
    expect(closed.serviceManager.kernels.shutdown).toHaveBeenCalledWith('k1');
  });

  it('ACC-ACCORD-283-NO-DOTS: the card header carries the eye and no ... button, its right-click opens the workspace menu, and a hidden card opens none', async () => {
    const server = standard();
    server.records['auto-6'].hidden = true;
    const { panel } = await mount(server);
    const labels = (key: string) =>
      Array.from(
        header(panel, key).querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-cardActions button'
        )
      ).map(b => b.getAttribute('aria-label'));
    expect(labels('w:default')).toEqual(['Hide workspace']);
    expect(
      header(panel, 'w:default').querySelector(
        'button[aria-label="Workspace menu"]'
      )
    ).toBeNull();
    openMenu(panel, 'w:default');
    expect(
      document.querySelector('.jp-WorkspaceManager-menu')?.isConnected
    ).toBe(true);
    for (const menu of Array.from(
      document.querySelectorAll('.jp-WorkspaceManager-menu')
    )) {
      menu.remove();
    }
    // a hidden card's header opens no menu
    $(panel, 'button[aria-label="Show hidden workspaces"]')!.click();
    openMenu(panel, 'w:auto-6');
    expect(
      Array.from(document.querySelectorAll('.jp-WorkspaceManager-menu')).filter(
        m => m.isConnected
      )
    ).toHaveLength(0);
  });

  it('ACC-DRAG-319-FILE-PATH: a saved notebook row and an image row carry their path as [path] under PATH_MIME in MimeData, a press below the threshold starts no drag, and a row with no path renders no handle', async () => {
    const server = standard();
    const keys = [
      'notebook:a.ipynb',
      'editor:docs/diagram.png',
      'setting-editor:setting-editor'
    ];
    server.workspaces[1] = workspace('auto-6', 60, keys);
    // the Settings Editor saves no path
    server.workspaces[1].data['setting-editor:setting-editor'] = { data: {} };
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const cardOf = card(panel, 'w:auto-6');

    // a press that moves less than 4 px is the row's click, not a drag
    expect(rowDragStart(rowDrag(cardOf, 'notebook:a.ipynb')!, 2)).toBeNull();

    const notebook = rowDragStart(rowDrag(cardOf, 'notebook:a.ipynb')!)!;
    expect(notebook.types()).toEqual([PATH_MIME]);
    expect(notebook.getData(PATH_MIME)).toEqual(['a.ipynb']);

    const image = rowDragStart(rowDrag(cardOf, 'editor:docs/diagram.png')!)!;
    expect(image.types()).toEqual([PATH_MIME]);
    expect(image.getData(PATH_MIME)).toEqual(['docs/diagram.png']);

    // no path: no handle, and neither the row nor the handle starts a native drag
    const settings = cardOf.querySelector<HTMLElement>(
      '[data-row-key="setting-editor:setting-editor"]'
    )!;
    expect(rowDrag(cardOf, 'setting-editor:setting-editor')).toBeNull();
    expect(settings.hasAttribute('draggable')).toBe(false);
    expect(rowDrag(cardOf, 'notebook:a.ipynb')!.hasAttribute('draggable')).toBe(
      false
    );
  });

  it('ACC-DRAG-320-PAGE-URL: a saved server-proxy, Help and workspace-page row carries its URL under the raw-text MIME in MimeData, never its label, and a live workspace-page tab carries the URL it was opened with', async () => {
    const entries: Record<string, { data: Record<string, string> }> = {
      'server-proxy:sp-1': {
        data: { url: '/proxy/9000/', title: 'Proxy page', id: 'sp-1' }
      },
      'help-doc:https://jupyter.org/documentation': {
        data: {
          url: 'https://jupyter.org/documentation',
          text: 'Jupyter Reference'
        }
      },
      'workspace-page:page-1': {
        data: { url: '/proxy/9001/a.html', title: 'Lab page', id: 'page-1' }
      }
    };
    const server = standard();
    server.workspaces[1] = workspace('auto-6', 60, Object.keys(entries));
    Object.assign(server.workspaces[1].data, entries);
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const cardOf = card(panel, 'w:auto-6');
    // the rows show their labels; the payloads are the URLs
    expect(rowLabels(cardOf)).toEqual([
      'Proxy page',
      'Jupyter Reference',
      'Lab page'
    ]);
    for (const [key, entry] of Object.entries(entries)) {
      const drag = rowDragStart(rowDrag(cardOf, key)!)!;
      expect(drag.types()).toEqual([TEXT_MIME]);
      expect(drag.getData(TEXT_MIME)).toBe(entry.data.url);
    }

    // a live page tab opened through workspace-page:open carries its arguments' URL
    const fetchSpy = jest
      .spyOn(window, 'fetch')
      .mockImplementation(async () => new Response(''));
    const page = openPage(
      { shell: { add: jest.fn(), activateById: jest.fn() } } as any,
      { url: '/proxy/9001/a.html', id: 'p1' },
      new WidgetTracker<any>({ namespace: 'workspace-page' })
    )!;
    const { panel: live } = await mount(standard(), { live: [page] });
    triangle(live, 'w:default').click();
    const drag = rowDragStart(
      rowDrag(card(live, 'w:default'), 'workspace-page:p1')!
    )!;
    expect(drag.types()).toEqual([TEXT_MIME]);
    expect(drag.getData(TEXT_MIME)).toBe('/proxy/9001/a.html');
    page.dispose();
    fetchSpy.mockRestore();
  });

  it('ACC-DRAG-321-TERM-CWD: a card and a TERMINALS row carry the working directory under the raw-text MIME in MimeData, never the name, process or tab name, and a terminal with no cwd renders no handle', async () => {
    const server = standard();
    server.terminals = [
      {
        name: '1',
        last_activity: iso(0),
        process: 'claude',
        cwd: '/home/lab/work'
      },
      { name: '2', last_activity: iso(0), process: 'vim' }
    ];
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:1',
      'terminal:2',
      'editor:docs/README.md'
    ]);
    const { panel } = await mount(server);
    triangle(panel, 'w:auto-6').click();
    const cardOf = card(panel, 'w:auto-6');
    const inCard = rowDragStart(rowDrag(cardOf, 'terminal:1')!)!;
    expect(inCard.types()).toEqual([TEXT_MIME]);
    expect(inCard.getData(TEXT_MIME)).toBe('/home/lab/work');
    expect(['1', 't1', 'claude']).not.toContain(inCard.getData(TEXT_MIME));

    const listed = openSection(panel, 'terminals');
    const inList = rowDragStart(rowDrag(listed, 'terminal:1')!)!;
    expect(inList.types()).toEqual([TEXT_MIME]);
    expect(inList.getData(TEXT_MIME)).toBe('/home/lab/work');

    // a terminal with no working directory has no handle in either place
    expect(rowDrag(cardOf, 'terminal:2')).toBeNull();
    expect(rowDrag(listed, 'terminal:2')).toBeNull();
  });

  it('ACC-DRAG-322-KERNEL-PATH: a notebook kernel row carries its session path as [path] under PATH_MIME in MimeData, a console kernel row its console path, and a kernel with no path renders no handle', async () => {
    const server = standard();
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.kernels.push({
      id: 'k2',
      name: 'python3',
      last_activity: iso(5),
      execution_state: 'idle',
      connections: 0
    });
    server.sessions.push({
      id: 's2',
      name: 'Console 1',
      path: 'console-1',
      type: 'console',
      kernel: server.kernels[1]
    });
    server.kernels.push({
      id: 'k3',
      name: 'python3',
      last_activity: iso(5),
      execution_state: 'idle',
      connections: 0
    });
    const { panel } = await mount(server);
    const body = openSection(panel, 'kernels');

    const notebook = rowDragStart(rowDrag(body, 'kernel:k1')!)!;
    expect(notebook.types()).toEqual([PATH_MIME]);
    expect(notebook.getData(PATH_MIME)).toEqual(['a.ipynb']);

    const console = rowDragStart(rowDrag(body, 'kernel:k2')!)!;
    expect(console.types()).toEqual([PATH_MIME]);
    expect(console.getData(PATH_MIME)).toEqual(['console-1']);

    // no session: no path, no handle
    expect(rowDrag(body, 'kernel:k3')).toBeNull();
  });

  it('ACC-DRAG-323-TEXT-DROP: the card header drag sets text/plain to the workspace id with effectAllowed move', async () => {
    const { panel } = await mount(standard());
    const headerDrag = dragStart(header(panel, 'w:auto-6'));
    expect(headerDrag.effectAllowed).toBe('move');
    expect(headerDrag.calls).toEqual([['text/plain', 'auto-6']]);
    expect(headerDrag.types).toEqual(['text/plain']);
  });

  it('ACC-DRAG-323-TEXT-DROP: the panel terminal target takes only the raw-text MIME, activates the tab and pastes the text once unexecuted, and declines PATH_MIME', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const tracker = (widgets: any[]) => {
      const widgetAdded = new Signal<any, any>({});
      return {
        widgetAdded,
        forEach: (fn: (widget: any) => void) => widgets.forEach(fn),
        emit: (widget: any) => widgetAdded.emit(widget)
      };
    };
    // the holder catches a drop the terminal target did not stop from bubbling
    const terminal = (id: string) => {
      const node = document.createElement('div');
      const holder = document.createElement('div');
      holder.appendChild(node);
      const bubbled = jest.fn();
      holder.addEventListener('lm-drop', bubbled);
      return { id, bubbled, content: { node, paste: jest.fn() } };
    };
    const activate = (terminalTracker: any) => {
      const fake = fakeServer(standard());
      const app = fakeApp(fake.settings);
      const docManager = {
        contextForWidget: () => undefined,
        closeAll: async () => undefined
      };
      const panel = (plugins[0].activate as any)(
        app,
        new RunningSessionManagers(),
        docManager,
        null,
        null,
        null,
        terminalTracker
      ) as WorkspacePanel;
      panels.push(panel);
      return { app, panel };
    };
    const mime = (type: string, data: string | string[]) => {
      const mimeData = new MimeData();
      mimeData.setData(type, data);
      return mimeData;
    };
    const fire = (node: HTMLElement, type: string, mimeData: MimeData) => {
      const event: any = new Event(type, {
        bubbles: true,
        cancelable: true
      });
      Object.defineProperties(event, {
        mimeData: { value: mimeData },
        proposedAction: { value: 'copy' },
        dropAction: { value: 'none', writable: true },
        supportedActions: { value: 'copy' }
      });
      node.dispatchEvent(event);
      return event;
    };
    const dropOn = (widget: any, text: string) => {
      const data = mime(TEXT_MIME, text);
      expect(
        fire(widget.content.node, 'lm-dragenter', data).defaultPrevented
      ).toBe(true);
      const over = fire(widget.content.node, 'lm-dragover', data);
      expect(over.defaultPrevented).toBe(true);
      expect(over.dropAction).toBe('copy');
      expect(fire(widget.content.node, 'lm-drop', data).defaultPrevented).toBe(
        true
      );
      // the target stopped the drop from reaching an ancestor's listener
      expect(widget.bubbled).not.toHaveBeenCalled();
      expect(widget.content.paste).toHaveBeenCalledTimes(1);
      expect(widget.content.paste).toHaveBeenCalledWith(text);
    };

    const open = terminal('t1');
    const tracked = tracker([open]);
    const { app } = activate(tracked);
    await settle();
    // present when the panel activated
    dropOn(open, 'docs/README.md');
    expect(app.shell.activateById).toHaveBeenCalledWith('t1');
    // opened after activation
    const later = terminal('t2');
    tracked.emit(later);
    dropOn(later, '/home/lab/work');
    expect(app.shell.activateById).toHaveBeenLastCalledWith('t2');

    // a PATH_MIME drag is declined and reaches no paste: the advanced file browser's target owns it
    const paths = mime(PATH_MIME, ['a.ipynb']);
    expect(
      fire(later.content.node, 'lm-dragenter', paths).defaultPrevented
    ).toBe(false);
    expect(fire(later.content.node, 'lm-drop', paths).defaultPrevented).toBe(
      false
    );
    expect(later.bubbled).toHaveBeenCalledTimes(1);
    expect(later.content.paste).toHaveBeenCalledTimes(1);

    // no tracker: activation still returns the panel and touches no terminal
    expect(activate(null).panel).toBeInstanceOf(WorkspacePanel);
  });

  it('ACC-PANEL-324-HEADER-END: the caret is the first control in the header line and the eye is the sole and last control of the card actions, with no menu button', async () => {
    const { panel } = await mount(standard());
    for (const key of ['w:default', 'w:auto-6']) {
      const headerLine = header(panel, key).querySelector<HTMLElement>(
        '.jp-WorkspaceManager-headerLine'
      )!;
      const caret = headerLine.firstElementChild as HTMLButtonElement;
      expect(Array.from(caret.classList)).toContain(
        'jp-WorkspaceManager-caret'
      );
      expect(caret.getAttribute('aria-label')).toBe('Expand');
      const actions = headerLine.querySelector<HTMLElement>(
        '.jp-WorkspaceManager-cardActions'
      )!;
      expect(actions.children).toHaveLength(1);
      const eye = actions.firstElementChild as HTMLButtonElement;
      expect(eye.tagName).toBe('BUTTON');
      expect(eye.getAttribute('aria-label')).toBe('Hide workspace');
      expect(actions.lastElementChild).toBe(eye);
      // the header's controls are the caret and the eye, in that order
      const buttons = Array.from(header(panel, key).querySelectorAll('button'));
      expect(buttons).toHaveLength(2);
      expect(buttons[0]).toBe(caret);
      expect(buttons[1]).toBe(eye);
      // no ... menu button anywhere in the header
      expect(
        header(panel, key).querySelector(
          'button[aria-label="Workspace menu"], .jp-WorkspaceManager-menuButton'
        )
      ).toBeNull();
    }
  });

  it('ACC-KERNEL-281-ROW-MEMORY: an unselected KERNELS row with memory 536870912 reads 512 MB, selected or not', async () => {
    const server = standard();
    server.resources = { k1: { memory: 536870912, cpu: 12.6 } };
    const { panel } = await mount(server);
    const row = openSection(panel, 'kernels').querySelector<HTMLElement>(
      '.jp-WorkspaceManager-row'
    )!;
    expect(
      row.querySelector('.jp-WorkspaceManager-rowMemory')!.textContent
    ).toBe('512 MB');
    expect(row.textContent).toContain('512 MB');
    row.focus();
    expect(
      row.querySelector('.jp-WorkspaceManager-rowMemory')!.textContent
    ).toBe('512 MB');
    // the selection detail keeps the type and the CPU, not the memory
    expect(
      Array.from(
        row.querySelectorAll('.jp-WorkspaceManager-rowDetail > span')
      ).map(s => s.textContent)
    ).toEqual([PYTHON, '13%']);
  });

  it('ACC-KERNEL-282-TOOLTIP-MEMORY: a kernel row with memory 536870912 carries Memory: 512 MB in its title; null carries Memory: -', async () => {
    const server = standard();
    server.resources = { k1: { memory: 536870912, cpu: null } };
    const { panel } = await mount(server);
    const row = () =>
      openSection(panel, 'kernels').querySelector<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )!;
    expect(row().title.split('\n')).toContain('Memory: 512 MB');
    expect(row().title.split('\n').slice(0, 2)).toEqual([PYTHON, 'idle']);
    server.resources = { k1: { memory: null, cpu: null } };
    await panel.refresh();
    expect(row().title.split('\n')).toContain('Memory: -');
  });

  it('ACC-LISTS-37-TWO-WORKSPACES, ACC-KERNEL-196-KERNEL-DETAILS: no terminal or kernel row, in a section or a card, shows an also in mark; the hover text of a kernel or a tab names no other workspace, and that of a terminal lists every holder', async () => {
    const server = standard();
    server.sessions.push({
      id: 's1',
      name: 'a.ipynb',
      path: 'a.ipynb',
      type: 'notebook',
      kernel: server.kernels[0]
    });
    server.workspaces[1] = workspace('auto-6', 60, [
      'terminal:1',
      'notebook:a.ipynb'
    ]);
    server.workspaces.push(
      workspace('auto-7', 30, ['terminal:1', 'notebook:a.ipynb'])
    );
    const { panel } = await mount(server);

    const kernel = openSection(panel, 'kernels').querySelector<HTMLElement>(
      '.jp-WorkspaceManager-row'
    )!;
    expect(kernel.title).toBe(`${PYTHON}\na.ipynb\nidle\nMemory: -`);
    const terminal = openSection(panel, 'terminals').querySelector<HTMLElement>(
      '.jp-WorkspaceManager-row'
    )!;
    openSection(panel, 'workspaces');
    triangle(panel, 'w:auto-6').click();
    const rows = [
      kernel,
      terminal,
      ...Array.from(
        card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      )
    ];
    expect(rows.map(r => r.title.split('\n')[0])).toEqual([
      PYTHON,
      'terminal 1',
      'a.ipynb',
      'terminal 1'
    ]);
    for (const r of rows) {
      expect(r.textContent).not.toContain('also in');
      expect(r.title).not.toContain('also in');
    }
    const [kernelRow, listed, tab, inCard] = rows;
    expect(kernelRow.title).not.toContain('auto-7');
    expect(tab.title).not.toContain('auto-7');
    // ACC-TERM-259-TOOLTIP-DETAILS: the terminal's own Workspaces line
    for (const r of [listed, inCard]) {
      expect(r.title.split('\n').pop()).toBe('Workspaces: auto-6, auto-7');
    }
  });

  it("ACC-TERM-333-HOLDER-SWATCH, ACC-LISTS-37-TWO-WORKSPACES: a numbered terminal tints its badge with the first holder's colour and draws one swatch per further holder in the model's order; a named terminal draws one swatch per holder; a holder with no colour draws the plain chip", async () => {
    const server = standard();
    server.workspaces[1] = workspace('auto-6', 60 * 24 * 3, [
      'terminal:1',
      'terminal:build',
      'editor:docs/README.md'
    ]);
    server.workspaces.push(
      workspace('auto-7', 30, ['terminal:1', 'terminal:build'])
    );
    server.records['auto-7'] = { colour: 'mint' };
    server.terminals.push({
      name: 'build',
      last_activity: iso(0),
      process: 'make'
    });
    const { panel } = await mount(server);
    const rows = () =>
      Array.from(
        openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      );
    const row = (name: string) =>
      rows().find(r => r.getAttribute('data-row-key') === `terminal:${name}`)!;
    const swatches = (name: string) =>
      Array.from(
        row(name).querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-holderSwatch'
        )
      );
    // auto-6 is peach and auto-7 mint; the model lists them in this order.
    // The numbered badge carries auto-6 peach, so its one swatch is the next holder auto-7 mint.
    expect(
      Array.from(
        row('1').querySelector('.jp-WorkspaceManager-terminalBadge')!.classList
      )
    ).toEqual([
      'jp-WorkspaceManager-terminalBadge',
      'jp-mod-peach',
      'jp-mod-coloured'
    ]);
    expect(swatches('1').map(s => s.getAttribute('aria-label'))).toEqual([
      'auto-7'
    ]);
    expect(swatches('1').map(s => s.title)).toEqual(['auto-7']);
    const chip = swatches('1')[0].querySelector('rect')!;
    expect(chip.classList.contains('jp-WorkspaceManager-swatch')).toBe(true);
    expect(chip.classList.contains('jp-mod-mint')).toBe(true);
    expect(row('1').title.split('\n').pop()).toBe('Workspaces: auto-6, auto-7');
    // the named terminal has no badge and keeps a swatch per holder
    expect(
      row('build').querySelector('.jp-WorkspaceManager-terminalBadge')
    ).toBeNull();
    expect(swatches('build').map(s => s.getAttribute('aria-label'))).toEqual([
      'auto-6',
      'auto-7'
    ]);
    expect(swatches('build').map(s => s.title)).toEqual(['auto-6', 'auto-7']);
    const buildChips = swatches('build').map(s => s.querySelector('rect')!);
    expect(buildChips.map(c => c.classList.contains('jp-mod-peach'))).toEqual([
      true,
      false
    ]);
    expect(buildChips.map(c => c.classList.contains('jp-mod-mint'))).toEqual([
      false,
      true
    ]);
    expect(row('build').title.split('\n').pop()).toBe(
      'Workspaces: auto-6, auto-7'
    );

    // a holder with no colour draws the plain chip
    (panel as any)._colours = {};
    (panel as any)._data.records = {};
    (panel as any)._render();
    for (const name of ['1', 'build']) {
      for (const swatch of swatches(name)) {
        const rect = swatch.querySelector('rect')!;
        expect(rect.classList.contains('jp-WorkspaceManager-swatch')).toBe(
          true
        );
        expect(rect.classList.contains('jp-mod-plain')).toBe(true);
        expect(
          Array.from(rect.classList).filter(c => c.startsWith('jp-mod-'))
        ).toEqual(['jp-mod-plain']);
      }
    }
  });

  it('ACC-KERNEL-196-KERNEL-DETAILS, ACC-LISTS-109-CONSOLE: a console KERNELS row is named by the console name, not the generated session path, also in its detail line', async () => {
    const server = standard();
    server.sessions.push({
      id: 's1',
      name: 'Console 1',
      path: 'dir/console-1-0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0',
      type: 'console',
      kernel: server.kernels[0]
    });
    const { panel } = await mount(server);
    const row = openSection(panel, 'kernels').querySelector<HTMLElement>(
      '.jp-WorkspaceManager-row'
    )!;
    expect(
      row.querySelector('.jp-WorkspaceManager-rowLabel')!.textContent
    ).toBe('Console 1');
    row.focus();
    expect(
      Array.from(
        row.querySelectorAll('.jp-WorkspaceManager-rowDetail > span')
      ).map(x => x.textContent)
    ).toEqual([PYTHON, '-', 'dir/', 'Console 1']);
    expect(row.textContent).not.toContain('console-1-');
  });

  it('ACC-KERNEL-196-KERNEL-DETAILS: a failed read of memory and CPU after a good one shows dashes, and Shut down all in KERNELS and TERMINALS still shuts down', async () => {
    const server = standard();
    server.resources = { k1: { memory: 150 * 2 ** 20, cpu: 12.6 } };
    const { panel, app } = await mount(server);
    const figures = () => {
      openSection(panel, 'kernels')
        .querySelector<HTMLElement>('.jp-WorkspaceManager-row')!
        .focus();
      return $$(
        panel,
        '.jp-mod-selected .jp-WorkspaceManager-rowDetail > span'
      ).map(x => x.textContent);
    };
    expect(figures()).toEqual([PYTHON, '13%']);

    server.resourcesFailing = true;
    await panel.refresh();
    expect(figures()).toEqual([PYTHON, '-']);
    // the line shows the memory dash, and no error line appears
    expect(
      $(panel, '[data-section="kernels"] .jp-WorkspaceManager-rowMemory')!
        .textContent
    ).toBe('-');
    expect($(panel, '.jp-WorkspaceManager-error')).toBeNull();

    for (const key of ['kernels', 'terminals']) {
      openSection(panel, key);
      shutDownAll(panel, key);
      await waitForDialog();
      await dangerDialog();
      await settle();
    }
    expect(app.serviceManager.kernels.shutdown.mock.calls).toEqual([['k1']]);
    expect(app.serviceManager.terminals.shutdown.mock.calls).toEqual([['1']]);
    expect($(panel, '.jp-WorkspaceManager-error')).toBeNull();
  });

  it('ACC-KERNEL-199-SHUTDOWN-SHARED: Shut down kernel on a kernel another workspace holds asks first and names that workspace, Cancel keeps it; a kernel no other workspace holds stops at once', async () => {
    const server = standard();
    server.kernels.push({ ...server.kernels[0], id: 'k2' });
    server.sessions.push(
      {
        id: 's1',
        name: 'a.ipynb',
        path: 'a.ipynb',
        type: 'notebook',
        kernel: server.kernels[0]
      },
      {
        id: 's2',
        name: 'b.ipynb',
        path: 'b.ipynb',
        type: 'notebook',
        kernel: server.kernels[1]
      }
    );
    // k1 of a.ipynb in auto-6 and auto-7; k2 of b.ipynb in auto-6 alone
    server.workspaces[1] = workspace('auto-6', 60, [
      'notebook:a.ipynb',
      'notebook:b.ipynb'
    ]);
    server.workspaces.push(workspace('auto-7', 30, ['notebook:a.ipynb']));
    const { panel, app } = await mount(server);
    openSection(panel, 'workspaces');
    triangle(panel, 'w:auto-6').click();
    const shutDown = (
      path: string,
      root = card(panel, 'w:auto-6'),
      // a card document row lists Close tab, Detach from workspace and Move to workspace first; a KERNELS row its one action
      index = 3
    ) => {
      Array.from(root.querySelectorAll<HTMLElement>('.jp-WorkspaceManager-row'))
        .find(
          r => r.title === path || r.title.startsWith(`${PYTHON}\n${path}\n`)
        )!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      chooseMenuItem(index); // Shut down kernel
    };

    shutDown('a.ipynb');
    await waitForDialog();
    expect(dialogText()).toContain(`Shut down kernel ${PYTHON}?`);
    expect(dialogText()).toContain('Workspace auto-7 also holds this kernel.');
    await dismissDialog();
    await settle();
    expect(app.serviceManager.kernels.shutdown).not.toHaveBeenCalled();

    shutDown('a.ipynb');
    await dangerDialog();
    await settle();
    expect(app.serviceManager.kernels.shutdown.mock.calls).toEqual([['k1']]);

    shutDown('b.ipynb');
    await settle();
    expect(dialogText()).toBeUndefined();
    expect(app.serviceManager.kernels.shutdown.mock.calls).toEqual([
      ['k1'],
      ['k2']
    ]);

    // the same kernel from the KERNELS section: auto-6 alone holds it
    shutDown('b.ipynb', openSection(panel, 'kernels'), 0);
    await settle();
    expect(dialogText()).toBeUndefined();
    expect(app.serviceManager.kernels.shutdown.mock.calls).toEqual([
      ['k1'],
      ['k2'],
      ['k2']
    ]);

    // the shared kernel from the KERNELS section: neither holder is this window's, both are named
    shutDown('a.ipynb', openSection(panel, 'kernels'), 0);
    await waitForDialog();
    const text = dialogText();
    await dismissDialog(); // before the assertion, so a failure leaves no dialog open
    expect(text).toContain('Workspaces auto-6 and auto-7 hold this kernel.');
  });

  it('ACC-TERM-112-SHUTDOWN-SHARED: Shut down terminal from the TERMINALS section on a terminal one workspace holds stops at once; on a terminal two other workspaces hold it names both', async () => {
    const server = standard();
    server.terminals.push(
      ...['2', '3', '4'].map(name => ({
        name,
        last_activity: iso(0),
        process: 'bash'
      }))
    );
    // terminal 3 in this window's workspace and auto-7; terminal 4 in auto-6, auto-7 and auto-8
    server.workspaces[0] = workspace('default', 1, ['terminal:3']);
    server.workspaces[1] = workspace('auto-6', 60 * 24 * 3, [
      'terminal:1',
      'editor:docs/README.md',
      'terminal:4'
    ]);
    server.workspaces.push(
      workspace('auto-7', 30, ['terminal:2', 'terminal:3', 'terminal:4']),
      workspace('auto-8', 20, ['terminal:2', 'terminal:4'])
    );
    const shown = new Widget();
    (shown as any).content = { hasClass: () => true, session: { name: '3' } };
    const { panel, app } = await mount(server, { live: [shown] });
    // by name: a terminal shut down leaves the section
    const shutDown = (name: string) => {
      Array.from(
        openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      )
        .find(r => r.title.startsWith(`terminal ${name}\n`))!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      chooseMenuItem(0); // Shut down terminal
    };
    // terminal 1, held by auto-6 alone
    shutDown('1');
    await settle();
    expect(dialogText()).toBeUndefined();
    expect(app.serviceManager.terminals.shutdown.mock.calls).toEqual([['1']]);

    // terminal 2, held by auto-7 and auto-8, neither this window's
    shutDown('2');
    await waitForDialog();
    const text = dialogText();
    await dismissDialog(); // before the assertion, so a failure leaves no dialog open
    expect(text).toContain('Workspaces auto-7 and auto-8 hold this terminal.');

    // terminal 3, held by this window's workspace and auto-7: only auto-7 is named
    shutDown('3');
    await waitForDialog();
    const shared = dialogBody();
    await dismissDialog();
    expect(shared).toBe('Workspace auto-7 also holds this terminal.');

    // terminal 4 from auto-6's card: the two other holders are named
    openSection(panel, 'workspaces');
    triangle(panel, 'w:auto-6').click();
    Array.from(
      card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
        '.jp-WorkspaceManager-row'
      )
    )
      .find(r => r.title.startsWith('terminal 4\n'))!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    chooseMenuItem(3); // Stop terminal, after Close tab, Detach from workspace and Move to workspace
    await waitForDialog();
    const three = dialogBody();
    await dismissDialog();
    expect(three).toBe('Workspaces auto-7 and auto-8 also hold this terminal.');
  });

  it('EDGE-ROW-MENU ACC-LISTS-265-MENU-ENTRIES: a card document row lists Close tab, Detach from workspace, Move to workspace then Shut down kernel, naming each kernel when the document runs more than one; a plain document row lists Close tab then Move to workspace; a terminal row lists Close tab, Detach from workspace, Move to workspace then Stop terminal', async () => {
    const server = standard();
    server.kernels.push({ ...server.kernels[0], id: 'k2', name: 'ir' });
    server.sessions.push(
      {
        id: 's1',
        name: 'a.ipynb',
        path: 'a.ipynb',
        type: 'notebook',
        kernel: server.kernels[0]
      },
      {
        id: 's2',
        name: 'a.ipynb',
        path: 'a.ipynb',
        type: 'notebook',
        kernel: server.kernels[1]
      }
    );
    server.workspaces[1] = workspace('auto-6', 60, [
      'notebook:a.ipynb',
      'editor:plain.txt',
      'terminal:1'
    ]);
    const { panel, app, log } = await mount(server);
    openSection(panel, 'workspaces');
    if (!card(panel, 'w:auto-6').classList.contains('jp-mod-open')) {
      triangle(panel, 'w:auto-6').click();
    }
    const rows = () =>
      Array.from(
        card(panel, 'w:auto-6').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      );
    const open = (title: string) => {
      rows()
        .find(r => r.title.split('\n')[0] === title)!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    };
    /** The danger entries of the open menu. */
    const danger = () =>
      Array.from(
        document.querySelectorAll(
          '.jp-WorkspaceManager-menu .lm-Menu-item.jp-WorkspaceManager-danger .lm-Menu-itemLabel'
        )
      ).map(l => l.textContent);

    // the document runs two kernels: each entry names its kernel
    open('a.ipynb');
    expect(menuLabels()).toEqual([
      'Close tab',
      'Detach from workspace',
      'Move to workspace',
      `Shut down kernel ${PYTHON}`,
      'Shut down kernel ir'
    ]);
    expect(danger()).toEqual([
      `Shut down kernel ${PYTHON}`,
      'Shut down kernel ir'
    ]);
    chooseMenuItem(3);
    await settle();
    expect(app.serviceManager.kernels.shutdown.mock.calls).toEqual([['k1']]);

    // no process stays behind a plain document: no Detach
    open('plain.txt');
    expect(menuLabels()).toEqual(['Close tab', 'Move to workspace']);
    expect(danger()).toEqual([]);
    pressKey(document.querySelector('.jp-WorkspaceManager-menu')!, 27); // Escape

    // the terminal tab: Stop terminal last
    open('terminal 1');
    expect(menuLabels()).toEqual([
      'Close tab',
      'Detach from workspace',
      'Move to workspace',
      'Stop terminal'
    ]);
    expect(danger()).toEqual(['Stop terminal']);
    chooseMenuItem(3); // Stop terminal
    await settle();
    expect(app.serviceManager.terminals.shutdown.mock.calls).toEqual([['1']]);

    log.length = 0;
    open('terminal 1');
    chooseMenuItem(0); // Close tab
    await settle();
    expect(log.filter(l => l.startsWith('PUT'))).toEqual([
      'PUT /lab/api/workspaces/auto-6'
    ]);
  });

  describe('Detach and Move to workspace', () => {
    /** A live terminal tab of this window. */
    const liveTerminal = (name: string) => {
      const tab = new Widget();
      const content = {
        hasClass: () => true,
        session: { name },
        setOption: jest.fn()
      };
      (tab as any).content = content;
      return { tab, content, close: jest.spyOn(tab, 'close') };
    };
    /** A live notebook of this window with a kernel preference. */
    const liveNotebook = (path: string) => {
      const tab = liveTab(path, true).tab;
      const kernelPreference = { name: 'python3', shutdownOnDispose: true };
      const sessionContext = { path, kernelPreference };
      (tab as any).sessionContext = sessionContext;
      return { tab, sessionContext, close: jest.spyOn(tab, 'close') };
    };
    /** auto-6 holding a document and terminal 1, and this window's workspace holding `keys`; every workspace has saved. */
    const three = (keys: string[] = []) => {
      const server = standard();
      server.workspaces[0] = workspace('default', 1, keys);
      server.workspaces.push(workspace('auto-7', 30));
      return server;
    };
    const open = (panel: Widget, id: string, name: string) => {
      if (!card(panel, `w:${id}`).classList.contains('jp-mod-open')) {
        triangle(panel, `w:${id}`).click();
      }
      Array.from(
        card(panel, `w:${id}`).querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      )
        .find(r => r.title.split('\n')[0] === name)!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    };
    const saves = (log: string[]) => log.filter(l => l.startsWith('PUT'));
    const keysOf = (server: IServer, id: string) =>
      Object.keys(server.saved![id].data);

    it("ACC-LISTS-266-DETACH: on this window's card the guards go on before the close, keeping the other fields; nothing is saved", async () => {
      const terminal = liveTerminal('1');
      const notebook = liveNotebook('a.ipynb');
      const server = three();
      server.sessions.push({
        id: 's1',
        name: 'a.ipynb',
        path: 'a.ipynb',
        type: 'notebook',
        kernel: server.kernels[0]
      });
      const { panel, log } = await mount(server, {
        live: [terminal.tab, notebook.tab]
      });
      log.length = 0;

      open(panel, 'default', 'terminal 1');
      expect(menuLabels()[1]).toBe('Detach from workspace');
      chooseMenuItem(1);
      await settle();
      expect(terminal.content.setOption.mock.calls).toEqual([
        ['shutdownOnClose', false]
      ]);
      expect(terminal.close).toHaveBeenCalledTimes(1);
      expect(
        terminal.content.setOption.mock.invocationCallOrder[0]
      ).toBeLessThan(terminal.close.mock.invocationCallOrder[0]);

      open(panel, 'default', 'a.ipynb');
      chooseMenuItem(1);
      await settle();
      expect(notebook.sessionContext.kernelPreference).toEqual({
        name: 'python3',
        shutdownOnDispose: false
      });
      expect(notebook.close).toHaveBeenCalledTimes(1);
      expect(saves(log)).toEqual([]);
    });

    it("ACC-LISTS-266-DETACH: Close tab sets no guard: the lab's setting decides", async () => {
      const terminal = liveTerminal('1');
      const { panel } = await mount(three(), { live: [terminal.tab] });
      open(panel, 'default', 'terminal 1');
      chooseMenuItem(0); // Close tab
      await settle();
      expect(terminal.close).toHaveBeenCalledTimes(1);
      expect(terminal.content.setOption).not.toHaveBeenCalled();
    });

    it("ACC-LISTS-266-DETACH: on another workspace's card it removes the tab from the saved layout and stops nothing", async () => {
      const server = three();
      const { panel, app, log } = await mount(server);
      log.length = 0;
      open(panel, 'auto-6', 'terminal 1');
      chooseMenuItem(1);
      await settle();
      expect(saves(log)).toEqual(['PUT /lab/api/workspaces/auto-6']);
      expect(keysOf(server, 'auto-6')).not.toContain('terminal:1');
      expect(app.serviceManager.terminals.shutdown).not.toHaveBeenCalled();
    });

    it('ACC-LISTS-266-DETACH: it is refused as Close tab is when another window shows the workspace or presence is unknown', async () => {
      // without the server extension the terminals come from /api/terminals, listed only when the page allows terminals
      const terminals = PageConfig.setOption('terminalsAvailable', 'true');
      try {
        const shown = { ...three(), presence: ['auto-6'] };
        const first = await mount(shown);
        first.log.length = 0;
        open(first.panel, 'auto-6', 'terminal 1');
        chooseMenuItem(1);
        await waitForDialog();
        expect(dialogText()).toContain(
          'Detach from workspace is refused: workspace auto-6 is open in another browser window.'
        );
        await dismissDialog();
        await settle();
        expect(saves(first.log)).toEqual([]);

        const absent = await mount({ ...three(), absent: true });
        absent.log.length = 0;
        open(absent.panel, 'auto-6', 'terminal 1');
        chooseMenuItem(1);
        await waitForDialog();
        expect(dialogText()).toContain(
          'Detach from workspace is refused: the server extension is not available'
        );
        await dismissDialog();
        await settle();
        expect(saves(absent.log)).toEqual([]);
      } finally {
        PageConfig.setOption('terminalsAvailable', terminals);
      }
    });

    it('ACC-LISTS-267-MOVE-MENU: the submenu lists the other shown workspaces in panel order, without the hidden ones, the eye on or off', async () => {
      const server = three();
      server.workspaces.push(workspace('auto-8', 20));
      server.records['auto-8'] = { hidden: true };
      server.records['default'] = { position: 2 };
      server.records['auto-6'] = { ...server.records['auto-6'], position: 0 };
      server.records['auto-7'] = { position: 1 };
      const { panel } = await mount(server);
      const submenu = () => {
        open(panel, 'auto-6', 'terminal 1');
        chooseMenuItem(2);
        const menus = document.querySelectorAll('.jp-WorkspaceManager-menu');
        const labels = Array.from(
          menus[menus.length - 1].querySelectorAll('.lm-Menu-itemLabel')
        ).map(l => l.textContent);
        pressKey(menus[menus.length - 1], 27); // Escape
        pressKey(menus[0], 27);
        return labels;
      };
      expect(submenu()).toEqual(['auto-7', 'default']);
      $(panel, 'button[aria-label="Show hidden workspaces"]')!.click();
      expect(submenu()).toEqual(['auto-7', 'default']);
    });

    it('ACC-LISTS-267-MOVE-MENU: with nothing to list the entry shows disabled, a plain item', async () => {
      const terminal = liveTerminal('1');
      const server = standard();
      server.records['auto-6'].hidden = true;
      const { panel } = await mount(server, { live: [terminal.tab] });
      open(panel, 'default', 'terminal 1');
      expect(menuLabels()[2]).toBe('Move to workspace');
      const item = document.querySelectorAll(
        '.jp-WorkspaceManager-menu .lm-Menu-item'
      )[2];
      expect(item.classList).toContain('lm-mod-disabled');
      expect(item.getAttribute('data-type')).toBe('command');
      pressKey(document.querySelector('.jp-WorkspaceManager-menu')!, 27); // Escape
    });

    it('ACC-LISTS-268-MOVE-TAB: another workspace to another workspace saves the target first, then the source; the entry keeps its shape', async () => {
      const server = three();
      const { panel, log } = await mount(server);
      log.length = 0;
      open(panel, 'auto-6', 'terminal 1');
      moveTo(2, 'auto-7');
      await settle();
      expect(saves(log)).toEqual([
        'PUT /lab/api/workspaces/auto-7',
        'PUT /lab/api/workspaces/auto-6'
      ]);
      expect(server.saved!['auto-7'].data['terminal:1']).toEqual({
        data: { name: '1' }
      });
      expect(
        server.saved!['auto-7'].data['layout-restorer:data'].main.dock.widgets
      ).toEqual(['terminal:1']);
      expect(keysOf(server, 'auto-6')).not.toContain('terminal:1');
      expect(keysOf(server, 'auto-6')).toContain('editor:docs/README.md');
    });

    it('ACC-LISTS-268-MOVE-TAB: a failed source save leaves the tab in both workspaces', async () => {
      const server = { ...three(), saveFailing: 'auto-6' };
      const { panel, log } = await mount(server);
      log.length = 0;
      open(panel, 'auto-6', 'terminal 1');
      moveTo(2, 'auto-7');
      await waitForDialog();
      await dismissDialog();
      await settle();
      expect(saves(log)).toEqual([
        'PUT /lab/api/workspaces/auto-7',
        'PUT /lab/api/workspaces/auto-6'
      ]);
      expect(keysOf(server, 'auto-7')).toContain('terminal:1');
      expect(server.saved!['auto-6']).toBeUndefined();
    });

    it('ACC-LISTS-268-MOVE-TAB: a failed target save leaves the source alone', async () => {
      const server = { ...three(), saveFailing: 'auto-7' };
      const { panel, log } = await mount(server);
      log.length = 0;
      open(panel, 'auto-6', 'terminal 1');
      moveTo(2, 'auto-7');
      await waitForDialog();
      await dismissDialog();
      await settle();
      expect(saves(log)).toEqual(['PUT /lab/api/workspaces/auto-7']);
    });

    it('ACC-LISTS-268-MOVE-TAB: this window to another workspace saves the target, then closes the live tab with the guard; this window is not saved', async () => {
      const terminal = liveTerminal('1');
      const server = three(['terminal:1']);
      const { panel, log } = await mount(server, { live: [terminal.tab] });
      log.length = 0;
      // the close goes into the request log, so the log holds the calls in order
      terminal.close.mockImplementation(() => {
        log.push('close terminal 1');
        Widget.prototype.close.call(terminal.tab);
      });
      open(panel, 'default', 'terminal 1');
      moveTo(2, 'auto-7');
      await settle();
      expect(
        log.filter(l => l.startsWith('PUT') || l.startsWith('close'))
      ).toEqual(['PUT /lab/api/workspaces/auto-7', 'close terminal 1']);
      expect(keysOf(server, 'auto-7')).toContain('terminal:1');
      expect(terminal.content.setOption).toHaveBeenCalledWith(
        'shutdownOnClose',
        false
      );
      expect(terminal.close).toHaveBeenCalledTimes(1);
    });

    it('ACC-LISTS-268-MOVE-TAB: a live document moves by its saved key, which differs from its live key', async () => {
      const { tab } = liveTab('docs/a.txt');
      const close = jest.spyOn(tab, 'close');
      const server = three(['editor:docs/a.txt']);
      server.workspaces[0].data['editor:docs/a.txt'].data.factory = 'Editor';
      const { panel } = await mount(server, { live: [tab] });
      open(panel, 'default', 'docs/a.txt');
      moveTo(1, 'auto-7');
      await settle();
      expect(server.saved!['auto-7'].data['editor:docs/a.txt']).toEqual({
        data: { path: 'docs/a.txt', factory: 'Editor' }
      });
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('ACC-LISTS-268-MOVE-TAB: another workspace to this window opens the terminal live, then saves the source; this window is not saved', async () => {
      const server = three();
      const { panel, app, log } = await mount(server);
      const view = new Widget();
      view.id = 'opened-terminal';
      const created = jest.fn(async () => view);
      app.commands.addCommand('terminal:create-new', {
        execute: created,
        describedBy: { args: null }
      });
      log.length = 0;
      open(panel, 'auto-6', 'terminal 1');
      moveTo(2, 'default');
      await settle();
      expect(created).toHaveBeenCalledWith({ name: '1' });
      expect(app.shell.activateById).toHaveBeenCalledWith('opened-terminal');
      expect(saves(log)).toEqual(['PUT /lab/api/workspaces/auto-6']);
      expect(keysOf(server, 'auto-6')).not.toContain('terminal:1');
    });

    it('ACC-LISTS-268-MOVE-TAB: another workspace to this window opens the document live with the path and factory of its entry', async () => {
      const server = three();
      server.workspaces[1].data['editor:docs/README.md'].data.factory =
        'Editor';
      const { panel, app, log } = await mount(server);
      const opened = jest.fn(async () => new Widget());
      app.commands.addCommand('docmanager:open', {
        execute: opened,
        describedBy: { args: null }
      });
      log.length = 0;
      open(panel, 'auto-6', 'docs/README.md');
      moveTo(1, 'default');
      await settle();
      expect(opened).toHaveBeenCalledWith({
        path: 'docs/README.md',
        factory: 'Editor'
      });
      expect(saves(log)).toEqual(['PUT /lab/api/workspaces/auto-6']);
    });

    it('ACC-LISTS-268-MOVE-TAB: a tab this window cannot open stays in its workspace', async () => {
      const server = three();
      const { panel, app, log } = await mount(server);
      app.commands.addCommand('docmanager:open', {
        execute: async () => undefined,
        describedBy: { args: null }
      });
      log.length = 0;
      open(panel, 'auto-6', 'docs/README.md');
      moveTo(1, 'default');
      await waitForDialog();
      expect(dialogText()).toContain(
        'This window cannot open editor:docs/README.md.'
      );
      await dismissDialog();
      await settle();
      expect(saves(log)).toEqual([]);
    });

    it('DEF-PANEL-80-MOVE-CONSOLE: a console from another workspace to this window opens by console:create with its saved data, never as a document, then the source is saved without it', async () => {
      const server = three();
      server.workspaces[1] = workspace('auto-6', 60, ['console:docs/a.ipynb']);
      server.workspaces[1].data['console:docs/a.ipynb'].data = {
        path: 'docs/a.ipynb',
        name: 'Console 1',
        kernelPreference: {}
      };
      const { panel, app, log } = await mount(server);
      const opened = jest.fn(async () => new Widget());
      const created = jest.fn(async () => new Widget());
      app.commands.addCommand('docmanager:open', {
        execute: opened,
        describedBy: { args: null }
      });
      app.commands.addCommand('console:create', {
        execute: created,
        describedBy: { args: null }
      });
      log.length = 0;
      open(panel, 'auto-6', 'docs/a.ipynb');
      moveTo(1, 'default');
      await settle();
      expect(created).toHaveBeenCalledWith({
        path: 'docs/a.ipynb',
        name: 'Console 1',
        kernelPreference: {}
      });
      expect(opened).not.toHaveBeenCalled();
      expect(saves(log)).toEqual(['PUT /lab/api/workspaces/auto-6']);
      expect(keysOf(server, 'auto-6')).not.toContain('console:docs/a.ipynb');
    });

    it('ACC-LISTS-268-MOVE-TAB: a target deleted since the last reload is not saved again and the source stays', async () => {
      const server = three();
      const { panel, log } = await mount(server);
      server.workspaces.pop();
      log.length = 0;
      open(panel, 'auto-6', 'terminal 1');
      moveTo(2, 'auto-7');
      await waitForDialog();
      expect(dialogText()).toContain('Workspace auto-7 no longer exists');
      await dismissDialog();
      await settle();
      expect(saves(log)).toEqual([]);
    });

    it('ACC-LISTS-269-MOVE-REFUSED: another window on the target or on the source refuses and saves nothing', async () => {
      for (const shown of ['auto-7', 'auto-6']) {
        const { panel, log } = await mount({
          ...three(),
          presence: [shown]
        });
        log.length = 0;
        open(panel, 'auto-6', 'terminal 1');
        moveTo(2, 'auto-7');
        await waitForDialog();
        expect(dialogText()).toContain(
          `Move to workspace is refused: workspace ${shown} is open in another browser window.`
        );
        await dismissDialog();
        await settle();
        expect(saves(log)).toEqual([]);
      }
    });

    it('ACC-LISTS-269-MOVE-REFUSED: presence unknown refuses and saves nothing', async () => {
      // without the server extension the terminals come from /api/terminals, listed only when the page allows terminals
      const terminals = PageConfig.setOption('terminalsAvailable', 'true');
      try {
        const { panel, log } = await mount({ ...three(), absent: true });
        log.length = 0;
        open(panel, 'auto-6', 'terminal 1');
        moveTo(2, 'auto-7');
        await waitForDialog();
        expect(dialogText()).toContain(
          'Move to workspace is refused: the server extension is not available'
        );
        await dismissDialog();
        await settle();
        expect(saves(log)).toEqual([]);
      } finally {
        PageConfig.setOption('terminalsAvailable', terminals);
      }
    });

    it('ACC-LISTS-269-MOVE-REFUSED: a tab not in the saved record is refused, the entry is never made up', async () => {
      const terminal = liveTerminal('1');
      const { panel, log } = await mount(three(), { live: [terminal.tab] });
      log.length = 0;
      open(panel, 'default', 'terminal 1');
      moveTo(2, 'auto-7');
      await waitForDialog();
      expect(dialogText()).toContain(
        'Move to workspace is refused: workspace default has not saved this tab yet, or has saved more than one tab of its file.'
      );
      await dismissDialog();
      await settle();
      expect(saves(log)).toEqual([]);
      expect(terminal.close).not.toHaveBeenCalled();
    });

    it('DEF-PANEL-79-MOVE-PATH: a live key that matches neither of two saved tabs of its path is refused as a tab not in the saved record; nothing is saved or closed', async () => {
      const { tab } = liveTab('docs/a.md');
      const close = jest.spyOn(tab, 'close');
      const server = three(['editor:docs/a.md', 'markdownviewer:docs/a.md']);
      server.workspaces[0].data['editor:docs/a.md'].data.factory = 'Editor';
      server.workspaces[0].data['markdownviewer:docs/a.md'].data.factory =
        'Markdown Preview';
      const { panel, log } = await mount(server, { live: [tab] });
      log.length = 0;
      open(panel, 'default', 'docs/a.md');
      moveTo(1, 'auto-7');
      await waitForDialog();
      expect(dialogText()).toContain(
        'Move to workspace is refused: workspace default has not saved this tab yet, or has saved more than one tab of its file.'
      );
      await dismissDialog();
      await settle();
      expect(saves(log)).toEqual([]);
      expect(close).not.toHaveBeenCalled();
    });

    it('DEF-PANEL-81-MOVE-EDITOR: a live document whose path is also saved as its own console moves by its editor entry; the console is not counted', async () => {
      const { tab } = liveTab('a.py');
      const close = jest.spyOn(tab, 'close');
      const server = three(['editor:a.py', 'console:a.py']);
      server.workspaces[0].data['editor:a.py'].data.factory = 'Editor';
      const { panel } = await mount(server, { live: [tab] });
      open(panel, 'default', 'a.py');
      moveTo(1, 'auto-7');
      await settle();
      expect(server.saved!['auto-7'].data['editor:a.py']).toEqual({
        data: { path: 'a.py', factory: 'Editor' }
      });
      expect(keysOf(server, 'auto-7')).not.toContain('console:a.py');
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('DEF-PANEL-82-MOVE-VIEW: the second of two live tabs of a path saved once is refused; the saved tab is not moved, nothing is saved or closed', async () => {
      const editor = liveTab('a.md').tab;
      const preview = liveTab('a.md').tab;
      preview.title.label = 'Preview a.md';
      const closes = [
        jest.spyOn(editor, 'close'),
        jest.spyOn(preview, 'close')
      ];
      const server = three(['editor:a.md']);
      server.workspaces[0].data['editor:a.md'].data.factory = 'Editor';
      const { panel, log } = await mount(server, { live: [editor, preview] });
      log.length = 0;
      triangle(panel, 'w:default').click();
      Array.from(
        card(panel, 'w:default').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      )
        .find(r => r.textContent!.includes('Preview a.md'))!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      moveTo(1, 'auto-7');
      await waitForDialog();
      expect(dialogText()).toContain(
        'Move to workspace is refused: workspace default has not saved this tab yet, or has saved more than one tab of its file.'
      );
      await dismissDialog();
      await settle();
      expect(saves(log)).toEqual([]);
      closes.forEach(close => expect(close).not.toHaveBeenCalled());
    });

    /** Move to workspace on the row labelled `label` of this window's card, with `live` open and only `saved` saved, `entries` replacing their saved entries; expects the refusal, no save and no close. */
    const refusedMove = async (
      live: Widget[],
      saved: string[],
      label: string,
      entries: Record<string, unknown> = {}
    ) => {
      const closes = live.map(w => jest.spyOn(w, 'close'));
      const server = three(saved);
      Object.assign(server.workspaces[0].data, entries);
      const { panel, log } = await mount(server, { live });
      log.length = 0;
      triangle(panel, 'w:default').click();
      Array.from(
        card(panel, 'w:default').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      )
        .find(r => r.textContent!.includes(label))!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      moveTo(1, 'auto-7');
      await waitForDialog();
      expect(dialogText()).toContain(
        'Move to workspace is refused: workspace default has not saved this tab yet, or has saved more than one tab of its file.'
      );
      await dismissDialog();
      await settle();
      expect(saves(log)).toEqual([]);
      closes.forEach(close => expect(close).not.toHaveBeenCalled());
    };

    it('DEF-PANEL-83-MOVE-OWNKEY: a console whose path is saved only as its editor tab is refused; the editor entry is not moved, nothing is saved or closed', async () => {
      const editor = liveTab('a.py').tab;
      const panelOfConsole = new Widget();
      panelOfConsole.addClass('jp-ConsolePanel');
      (panelOfConsole as any).sessionContext = { path: 'a.py' };
      panelOfConsole.title.label = 'Console a.py';
      Widget.attach(panelOfConsole, document.body);
      await refusedMove(
        [editor, panelOfConsole],
        ['editor:a.py'],
        'Console a.py',
        { 'editor:a.py': { data: { path: 'a.py', factory: 'Editor' } } }
      );
    });

    it('DEF-PANEL-83-MOVE-OWNKEY: a notebook whose path is saved only as its editor tab is refused; the editor entry is not moved, nothing is saved or closed', async () => {
      const editor = liveTab('x.ipynb').tab;
      const notebook = liveNotebook('x.ipynb').tab;
      notebook.title.label = 'Notebook x.ipynb';
      await refusedMove(
        [editor, notebook],
        ['editor:x.ipynb'],
        'Notebook x.ipynb',
        { 'editor:x.ipynb': { data: { path: 'x.ipynb', factory: 'Editor' } } }
      );
    });

    /** x.ipynb in this window as a notebook, a cloned output view of it and an editor tab; the output view is JupyterLab's MainAreaWidget, with neither context nor sessionContext. */
    const notebookWithOutputView = () => {
      const notebook = liveNotebook('x.ipynb').tab;
      notebook.title.label = 'Notebook x.ipynb';
      const outputView = new Widget();
      outputView.title.label = 'Output View';
      Widget.attach(outputView, document.body);
      const editor = liveTab('x.ipynb').tab;
      editor.title.label = 'Editor x.ipynb';
      return [notebook, outputView, editor];
    };
    /** The notebook and the cloned output view of x.ipynb as JupyterLab saves them: the notebook with its factory, the output view with none. */
    const notebookEntries = {
      'notebook:x.ipynb': { data: { path: 'x.ipynb', factory: 'Notebook' } },
      'cloned-outputs:x.ipynb:3': { data: { path: 'x.ipynb', index: 3 } }
    };

    it('DEF-PANEL-81-MOVE-EDITOR: an editor tab of a notebook file not saved yet, beside a saved cloned output view of the notebook, is refused; the output view entry is not moved, nothing is saved or closed', async () => {
      await refusedMove(
        notebookWithOutputView(),
        ['notebook:x.ipynb', 'cloned-outputs:x.ipynb:3'],
        'Editor x.ipynb',
        notebookEntries
      );
    });

    it('DEF-PANEL-81-MOVE-EDITOR: a saved editor tab of a notebook file, beside a saved cloned output view of the notebook, moves by its editor entry; the output view is not counted, only the editor closes', async () => {
      const live = notebookWithOutputView();
      const closes = live.map(w => jest.spyOn(w, 'close'));
      const server = three([
        'notebook:x.ipynb',
        'cloned-outputs:x.ipynb:3',
        'editor:x.ipynb'
      ]);
      Object.assign(server.workspaces[0].data, notebookEntries);
      server.workspaces[0].data['editor:x.ipynb'].data.factory = 'Editor';
      const { panel } = await mount(server, { live });
      triangle(panel, 'w:default').click();
      Array.from(
        card(panel, 'w:default').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      )
        .find(r => r.textContent!.includes('Editor x.ipynb'))!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      moveTo(1, 'auto-7');
      await settle();
      expect(server.saved!['auto-7'].data['editor:x.ipynb']).toEqual({
        data: { path: 'x.ipynb', factory: 'Editor' }
      });
      expect(keysOf(server, 'auto-7')).not.toContain(
        'cloned-outputs:x.ipynb:3'
      );
      expect(closes.map(close => close.mock.calls.length)).toEqual([0, 0, 1]);
    });

    /** A web page tab of this window: the class its opener gives it and the content its tracker names it by. */
    const webTab = (
      cls: string,
      content: { id?: string; url?: string },
      label: string
    ) => {
      const tab = new Widget();
      tab.addClass(cls);
      (tab as any).content = content;
      tab.title.label = label;
      return tab;
    };
    /** The saved entries of a server-proxy:open, a help:open and a workspace-page:open tab, as their trackers save them. */
    const WEB: Record<string, { data: Record<string, unknown> }> = {
      'server-proxy:sp-1': {
        data: {
          url: '/proxy/9000/',
          title: 'Proxy page',
          newBrowserTab: false,
          id: 'sp-1'
        }
      },
      'help-doc:https://jupyter.org/documentation': {
        data: {
          url: 'https://jupyter.org/documentation',
          text: 'Jupyter Reference'
        }
      },
      'workspace-page:page-1': {
        data: { url: '/proxy/9001/a.html', title: 'Lab page', id: 'page-1' }
      }
    };
    /** Open the row menu of the row keyed `key` on the card of `id`. */
    const rowMenu = (panel: Widget, id: string, key: string) => {
      if (!card(panel, `w:${id}`).classList.contains('jp-mod-open')) {
        triangle(panel, `w:${id}`).click();
      }
      card(panel, `w:${id}`)
        .querySelector(`.jp-WorkspaceManager-row[data-row-key="${key}"]`)!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    };

    it('DEF-PANEL-90-MOVE-WEBTAB: a server-proxy, a help and a workspace-page tab of this window take the keys their trackers save them under, server-proxy:<content id>, help-doc:<content url> and workspace-page:<content id>, and each moves to another workspace with its saved entry and closes here', async () => {
      const tabs = [
        webTab('jp-ServerProxy', { id: 'sp-1' }, 'Proxy page'),
        webTab(
          'jp-Help',
          { url: 'https://jupyter.org/documentation' },
          'Jupyter Reference'
        ),
        webTab('jp-WorkspaceManager-page', { id: 'page-1' }, 'Lab page')
      ];
      const closes = tabs.map(t => jest.spyOn(t, 'close'));
      const keys = Object.keys(WEB);
      const server = three(keys);
      Object.assign(server.workspaces[0].data, WEB);
      const { panel } = await mount(server, { live: tabs });
      triangle(panel, 'w:default').click();
      expect(
        Array.from(
          card(panel, 'w:default').querySelectorAll<HTMLElement>(
            '.jp-WorkspaceManager-row'
          )
        ).map(r => r.dataset.rowKey)
      ).toEqual(keys);

      for (const [i, key] of keys.entries()) {
        rowMenu(panel, 'default', key);
        moveTo(1, 'auto-7');
        await settle();
        expect(server.saved!['auto-7'].data[key]).toEqual(WEB[key]);
        expect(closes[i]).toHaveBeenCalledTimes(1);
      }
    });

    it('DEF-PANEL-90-MOVE-WEBTAB: a saved server-proxy, help or workspace-page tab of another workspace moves to this window by server-proxy:open, help:open or workspace-page:open with its saved data, then the source is saved without it', async () => {
      const keys = Object.keys(WEB);
      const server = three();
      server.workspaces[1] = workspace('auto-6', 60, keys);
      Object.assign(server.workspaces[1].data, WEB);
      const { panel, app, log } = await mount(server);
      const commands = [
        'server-proxy:open',
        'help:open',
        'workspace-page:open'
      ];
      const opened = commands.map(command => {
        const execute = jest.fn(async () => new Widget());
        app.commands.addCommand(command, {
          execute,
          describedBy: { args: null }
        });
        return execute;
      });

      for (const [i, key] of keys.entries()) {
        log.length = 0;
        rowMenu(panel, 'auto-6', key);
        moveTo(1, 'default');
        await settle();
        expect(opened[i]).toHaveBeenCalledWith(WEB[key].data);
        expect(saves(log)).toEqual(['PUT /lab/api/workspaces/auto-6']);
        expect(keysOf(server, 'auto-6')).not.toContain(key);
      }
    });

    it('DEF-PANEL-90-MOVE-WEBTAB: a path-less tab of another kind JupyterLab saves, the Settings Editor, takes the name the layout restorer saves it under, setting-editor:setting-editor, and moves to another workspace with its saved entry and closes here', async () => {
      const tab = webTab('jp-SettingEditor', {}, 'Settings');
      const close = jest.spyOn(tab, 'close');
      const key = 'setting-editor:setting-editor';
      const server = three([key]);
      server.workspaces[0].data[key] = { data: {} };
      // the restorer's own map of the names it saves, as LayoutRestorer.add fills it
      const restorer = { _widgets: new Map([[key, tab]]) };
      const { panel } = await mount(server, { live: [tab], restorer });
      rowMenu(panel, 'default', key);
      moveTo(1, 'auto-7');
      await settle();
      expect(document.querySelector('.jp-Dialog')).toBeNull();
      expect(server.saved!['auto-7'].data[key]).toEqual({ data: {} });
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('DEF-PANEL-90-MOVE-WEBTAB: a tab of a kind JupyterLab never saves, an iframe tab no tracker holds, is refused in plain words; nothing is saved or closed', async () => {
      const tab = webTab('jp-UntrackedFrame', {}, 'Untracked page');
      const close = jest.spyOn(tab, 'close');
      const { panel, log } = await mount(three(), { live: [tab] });
      log.length = 0;
      triangle(panel, 'w:default').click();
      Array.from(
        card(panel, 'w:default').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      )
        .find(r => r.textContent!.includes('Untracked page'))!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      moveTo(1, 'auto-7');
      await waitForDialog();
      expect(dialogText()).toContain(
        'Move to workspace is refused: JupyterLab does not save this kind of tab in a workspace, so it cannot be moved. Open it again in the other workspace.'
      );
      expect(dialogText()).not.toContain('has not saved this tab yet');
      await dismissDialog();
      await settle();
      expect(saves(log)).toEqual([]);
      expect(close).not.toHaveBeenCalled();
    });

    /** The svgstr of a page favicon as jupyterlab-vscode-icons-extension makes it once the page has loaded. */
    const faviconSvg = (href: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14"><image x="0.5" y="0.5" width="13" height="13" href="${href}"/></svg>`;
    const favicon = (href: string) =>
      new LabIcon({
        name: `jupyterlab_vscode_icons_extension:favicon:${href}`,
        svgstr: faviconSvg(href)
      });
    /** The globes jupyterlab-vscode-icons-extension makes when it loads. */
    const globes = () => {
      for (const kind of ['local', 'remote']) {
        new LabIcon({
          name: `jupyterlab_vscode_icons_extension:${kind}-page`,
          svgstr:
            '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="6"/></svg>'
        });
      }
    };
    const GLOBES = ['local', 'remote'].map(
      kind => `jupyterlab_vscode_icons_extension:${kind}-page`
    );
    /** The server-proxy and the Help entry of WEB, whose own icon is a page favicon. */
    const FAVICON_KEYS = Object.keys(WEB).slice(0, 2);
    /** The svg of the row keyed `key` on the card of `id`. */
    const rowIcon = (panel: Widget, id: string, key: string) =>
      card(panel, `w:${id}`).querySelector(
        `[data-row-key="${key}"] .jp-WorkspaceManager-rowIcon svg`
      )!;

    it("DEF-PANEL-95-WEBTAB-ICON, ACC-LISTS-305-COPIED-ICON: a server-proxy or Help row with no copied icon on another workspace's card draws the globe jupyterlab-vscode-icons-extension draws before the page loads, local-page for the lab's origin and remote-page for another site; without that extension the file icon", async () => {
      const server = three();
      server.workspaces[1] = workspace('auto-6', 60, FAVICON_KEYS);
      for (const key of FAVICON_KEYS) {
        server.workspaces[1].data[key] = WEB[key];
      }
      const { panel } = await mount(server);
      triangle(panel, 'w:auto-6').click();
      const names = () =>
        FAVICON_KEYS.map(key =>
          rowIcon(panel, 'auto-6', key).getAttribute('data-icon')
        );
      // that extension is not installed: its names resolve to LabIcon's loading glyph
      const before = names();
      globes();
      triangle(panel, 'w:auto-6').click();
      triangle(panel, 'w:auto-6').click();
      await settle();
      expect([before, names()]).toEqual([
        ['ui-components:file', 'ui-components:file'],
        GLOBES
      ]);
    });

    it('DEF-PANEL-95-WEBTAB-ICON, ACC-LISTS-305-COPIED-ICON: Move to workspace copies the live icon of a server-proxy or Help tab of this window into the moved entry as data.copiedIcon, over a copy the entry held; a page tab, whose entry names its icon, gets no copy', async () => {
      const icons = [
        '/proxy/9000/icon.svg',
        'https://jupyter.org/favicon.ico'
      ].map(favicon);
      const tabs = [
        webTab('jp-ServerProxy', { id: 'sp-1' }, 'Proxy page'),
        webTab(
          'jp-Help',
          { url: 'https://jupyter.org/documentation' },
          'Jupyter Reference'
        ),
        webTab('jp-WorkspaceManager-page', { id: 'page-1' }, 'Lab page')
      ];
      // that extension puts a view of the favicon bound to the tab stylesheet on the title
      tabs[0].title.icon = icons[0].bindprops({ stylesheet: 'mainAreaTab' });
      tabs[1].title.icon = icons[1];
      tabs[2].title.icon = favicon('/proxy/9001/i.svg');
      const keys = Object.keys(WEB);
      const server = three(keys);
      Object.assign(server.workspaces[0].data, WEB);
      // a copy this window's restorer has not yet saved over
      server.workspaces[0].data[keys[0]] = {
        data: {
          ...WEB[keys[0]].data,
          copiedIcon: faviconSvg('/proxy/9000/old.svg')
        }
      };
      const { panel } = await mount(server, { live: tabs });
      const moved: unknown[] = [];
      for (const key of keys) {
        rowMenu(panel, 'default', key);
        moveTo(1, 'auto-7');
        await settle();
        moved.push(server.saved!['auto-7'].data[key]);
      }
      expect(moved).toEqual([
        { data: { ...WEB[keys[0]].data, copiedIcon: icons[0].svgstr } },
        { data: { ...WEB[keys[1]].data, copiedIcon: icons[1].svgstr } },
        WEB[keys[2]]
      ]);
    });

    it('DEF-PANEL-95-WEBTAB-ICON, ACC-LISTS-305-COPIED-ICON: Move to workspace copies the live icon of a server-proxy tab into a target workspace that already holds its key', async () => {
      const key = FAVICON_KEYS[0];
      const icon = favicon('/proxy/9000/icon.svg');
      const tab = webTab('jp-ServerProxy', { id: 'sp-1' }, 'Proxy page');
      tab.title.icon = icon;
      const server = three([key]);
      server.workspaces[0].data[key] = WEB[key];
      // jupyter-server-proxy gives every app one fixed key, so the target can hold it already
      server.workspaces[2] = workspace('auto-7', 30, [key]);
      server.workspaces[2].data[key] = WEB[key];
      const { panel } = await mount(server, { live: [tab] });
      rowMenu(panel, 'default', key);
      moveTo(1, 'auto-7');
      await settle();
      expect(server.saved!['auto-7'].data[key].data.copiedIcon).toBe(
        icon.svgstr
      );
    });

    it("DEF-PANEL-95-WEBTAB-ICON, ACC-LISTS-305-COPIED-ICON: a server-proxy or Help row on another workspace's card draws the icon its entry copied, through LabIcon", async () => {
      const server = three();
      server.workspaces[1] = workspace('auto-6', 60, FAVICON_KEYS);
      for (const [i, key] of FAVICON_KEYS.entries()) {
        server.workspaces[1].data[key] = {
          data: {
            ...WEB[key].data,
            copiedIcon: faviconSvg(`/proxy/900${i}/icon.svg`)
          }
        };
      }
      const { panel } = await mount(server);
      globes();
      triangle(panel, 'w:auto-6').click();
      expect(
        FAVICON_KEYS.map(key =>
          rowIcon(panel, 'auto-6', key)
            .querySelector('image')
            ?.getAttribute('href')
        )
      ).toEqual(['/proxy/9000/icon.svg', '/proxy/9001/icon.svg']);
    });

    it('DEF-PANEL-95-WEBTAB-ICON, ACC-LISTS-305-COPIED-ICON: a live icon over 16384 characters is not copied, and a copy over 16384 characters, with an attribute the favicon and the globes do not use (an event handler, children), or with an element in a comment or a processing instruction in a saved entry is not drawn: the card draws the globe', async () => {
      const key = FAVICON_KEYS[0];
      const big = new LabIcon({
        name: 'test:big-icon',
        svgstr: `<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0${' h1'.repeat(6000)}"/></svg>`
      });
      expect(big.svgstr.length).toBeGreaterThan(16384);
      const tab = webTab('jp-ServerProxy', { id: 'sp-1' }, 'Proxy page');
      tab.title.icon = big;
      const server = three([key]);
      server.workspaces[0].data[key] = WEB[key];
      // the HTML parser LabIcon renders through reads the img out of these
      const hidden: Record<string, { data: Record<string, unknown> }> = {
        'server-proxy:sp-2': {
          data: {
            url: '/proxy/9002/',
            copiedIcon:
              '<svg xmlns="http://www.w3.org/2000/svg"><!--><img src="x" onerror="window.copied = 1">--></svg>'
          }
        },
        'help-doc:https://jupyter.org/install': {
          data: {
            url: 'https://jupyter.org/install',
            copiedIcon:
              '<svg xmlns="http://www.w3.org/2000/svg"><?x ><img src="x" onerror="window.copied = 1">?></svg>'
          }
        },
        // LabIcon passes the root's attributes to React as props
        'server-proxy:sp-3': {
          data: {
            url: '/proxy/9003/',
            copiedIcon:
              '<svg xmlns="http://www.w3.org/2000/svg" children="x"><path d="M0 0"/></svg>'
          }
        }
      };
      server.workspaces[1] = workspace('auto-6', 60, [
        ...FAVICON_KEYS,
        ...Object.keys(hidden)
      ]);
      Object.assign(server.workspaces[1].data, hidden);
      server.workspaces[1].data[FAVICON_KEYS[0]] = {
        data: { ...WEB[FAVICON_KEYS[0]].data, copiedIcon: big.svgstr }
      };
      server.workspaces[1].data[FAVICON_KEYS[1]] = {
        data: {
          ...WEB[FAVICON_KEYS[1]].data,
          copiedIcon:
            '<svg xmlns="http://www.w3.org/2000/svg"><image href="x" onerror="window.copied = 1"/></svg>'
        }
      };
      const { panel } = await mount(server, { live: [tab] });
      globes();
      rowMenu(panel, 'default', key);
      moveTo(1, 'auto-7');
      await settle();
      triangle(panel, 'w:auto-6').click();
      expect([
        server.saved!['auto-7'].data[key],
        [...FAVICON_KEYS, ...Object.keys(hidden)].map(k =>
          rowIcon(panel, 'auto-6', k).getAttribute('data-icon')
        )
      ]).toEqual([WEB[key], [...GLOBES, ...GLOBES, GLOBES[0]]]);
    });

    it("DEF-PANEL-95-WEBTAB-ICON, ACC-LISTS-305-COPIED-ICON: a server-proxy row of another workspace's card moved to a third workspace keeps the icon its entry copied", async () => {
      const key = FAVICON_KEYS[0];
      const server = three();
      server.workspaces[1] = workspace('auto-6', 60, [key]);
      server.workspaces[1].data[key] = {
        data: {
          ...WEB[key].data,
          copiedIcon: faviconSvg('/proxy/9000/icon.svg')
        }
      };
      const { panel } = await mount(server);
      globes();
      rowMenu(panel, 'auto-6', key);
      moveTo(1, 'auto-7');
      await settle();
      // the fake server keeps what was saved apart: auto-7 now holds it
      server.workspaces[2].data = server.saved!['auto-7'].data;
      refreshButton(panel).click();
      await settle();
      triangle(panel, 'w:auto-7').click();
      expect(
        rowIcon(panel, 'auto-7', key)
          .querySelector('image')
          ?.getAttribute('href')
      ).toBe('/proxy/9000/icon.svg');
    });

    it('ACC-LISTS-269-MOVE-REFUSED: a document with unsaved changes is refused and stays open', async () => {
      const { tab } = liveTab('a.txt');
      (tab as any).context.model = { dirty: true };
      const close = jest.spyOn(tab, 'close');
      const { panel, log } = await mount(three(['editor:a.txt']), {
        live: [tab]
      });
      log.length = 0;
      open(panel, 'default', 'a.txt');
      moveTo(1, 'auto-7');
      await waitForDialog();
      expect(dialogText()).toContain(
        'Move to workspace is refused: the document has unsaved changes.'
      );
      await dismissDialog();
      await settle();
      expect(saves(log)).toEqual([]);
      expect(close).not.toHaveBeenCalled();
    });
  });

  it('ACC-ACCORD-263-HEADER-MENU: a right-click opens the ... menu at the pointer, a click on a header button included; a hidden card opens none; the context-menu key opens it at the header', async () => {
    const server = standard();
    server.workspaces.push(workspace('secret', 5));
    server.records.secret = { hidden: true };
    const { panel } = await mount(server);
    $(panel, 'button[aria-label="Show hidden workspaces"]')!.click();
    const opened = jest.spyOn(Menu.prototype, 'open');
    const dismiss = () =>
      pressKey(document.querySelector('.jp-WorkspaceManager-menu')!, 27);

    const right = { bubbles: true, button: 2, clientX: 40, clientY: 50 };
    const stopped = new MouseEvent('contextmenu', {
      ...right,
      cancelable: true
    });
    header(panel, 'w:auto-6').dispatchEvent(stopped);
    expect(stopped.defaultPrevented).toBe(true);
    expect(opened.mock.calls[0].slice(0, 2)).toEqual([40, 50]);
    expect(menuLabels()[0]).toBe('Open workspace');
    dismiss();

    header(panel, 'w:auto-6')
      .querySelector('button[aria-label="Hide workspace"]')!
      .dispatchEvent(new MouseEvent('contextmenu', right));
    expect(opened).toHaveBeenCalledTimes(2);
    dismiss();

    // the key reports the header's centre and no button
    const rect = { left: 7, bottom: 9 } as DOMRect;
    jest
      .spyOn(header(panel, 'w:auto-6'), 'getBoundingClientRect')
      .mockReturnValue(rect);
    header(panel, 'w:auto-6').dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, clientX: 90, clientY: 30 })
    );
    expect(opened.mock.calls[2].slice(0, 2)).toEqual([7, 9]);
    dismiss();

    const hidden = new MouseEvent('contextmenu', {
      ...right,
      cancelable: true
    });
    header(panel, 'w:secret').dispatchEvent(hidden);
    expect(hidden.defaultPrevented).toBe(true);
    expect(opened).toHaveBeenCalledTimes(3);
    opened.mockRestore();
  });

  it('EDGE-CLEAN-UP-ICON: the WORKSPACES header carries the eraser glyph, and the KERNELS, TERMINALS and LANGUAGE SERVERS headers the power glyph', async () => {
    const { panel } = await mount(standard());
    const glyph = (key: string) =>
      sectionHeader(panel, key)
        // the band-end button: WORKSPACES carries the + before it (ACC-PANEL-297-NEW-BAND)
        .querySelector('.jp-WorkspaceManager-iconButton:last-child svg')!
        .getAttribute('data-icon');
    expect(glyph('workspaces')).toBe(
      '@stellarshenson/jupyterlab-workspace-manager-extension:eraser'
    );
    for (const key of ['kernels', 'terminals', 'servers']) {
      expect(glyph(key)).toBe(
        '@stellarshenson/jupyterlab-workspace-manager-extension:power'
      );
    }
  });

  it('ACC-TERM-200-ROW-LEAVES: the panel keeps no map of shut-down terminals, so the route decides: a load that still lists a shut-down terminal keeps its row, whatever its fingerprint; the row and the card row count leave when the route drops it; a new terminal of the same name shows; a failed shutdown keeps the row', async () => {
    // Jupyter lists a shut-down terminal while its pty closes; the old panel hid it by
    // the fingerprint of the row it shut down itself
    const server = standard();
    server.terminals[0].fingerprint = '101:1000.25';
    const { panel, app } = await mount(server);
    const rows = () =>
      Array.from(
        openSection(panel, 'terminals').querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-row'
        )
      ).map(r => r.title.split('\n')[0]);
    const terminalCount = () => {
      openSection(panel, 'workspaces');
      return header(panel, 'w:auto-6').querySelector(
        '.jp-WorkspaceManager-count'
      )!.textContent;
    };
    const shutDown = async () => {
      openSection(panel, 'terminals')
        .querySelector<HTMLElement>('.jp-WorkspaceManager-row')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      chooseMenuItem(0); // Shut down terminal
      await settle();
    };
    const terminal = (name: string) => ({
      name,
      last_activity: iso(0),
      process: 'bash'
    });
    expect(rows()).toEqual(['terminal 1']);
    // the card holds the README tab and the terminal
    expect(terminalCount()).toBe('(2)');

    // no map hides the row: the route still lists it, so it stays
    await shutDown();
    expect(app.serviceManager.terminals.shutdown.mock.calls).toEqual([['1']]);
    expect(rows()).toEqual(['terminal 1']);
    expect(terminalCount()).toBe('(2)');

    // the route leaves the ended pty out, so the row and the count leave at the next load
    server.terminals = [];
    await panel.refresh();
    expect(rows()).toEqual([]);
    expect(sectionCount(panel, 'terminals')).toBe('(0)');
    expect(terminalCount()).toBe('(1)');

    // a new terminal of the same name shows
    server.terminals = [terminal('1')];
    await panel.refresh();
    expect(rows()).toEqual(['terminal 1']);
    expect(terminalCount()).toBe('(2)');

    // a failed shutdown keeps the row
    app.serviceManager.terminals.shutdown.mockRejectedValueOnce(
      new Error('Terminal not found')
    );
    await shutDown();
    await waitForDialog();
    await dismissDialog();
    expect(rows()).toEqual(['terminal 1']);
    expect(terminalCount()).toBe('(2)');

    // Shut down all reads the server afresh and shuts down every listed terminal
    server.terminals.push(terminal('2'));
    await panel.refresh();
    shutDownAll(panel, 'terminals');
    await waitForDialog();
    await dangerDialog();
    await settle();
    expect(app.serviceManager.terminals.shutdown.mock.calls.slice(2)).toEqual([
      ['1'],
      ['2']
    ]);
    // the route drops both ended ptys on the next load
    server.terminals = [];
    await panel.refresh();
    expect(rows()).toEqual([]);
    expect(terminalCount()).toBe('(1)');
  });

  it('ACC-ACCORD-191-DRAG-ORDER: Move up in the card menu moves the card at once with one stored position, the same in a second window; Move down is disabled on the last card', async () => {
    const server = standard();
    server.records['auto-6'].position = 0;
    server.records.default = { position: 1 };
    const { panel, log } = await mount(server);
    expect(order(panel)).toEqual(['auto-6', 'default']);

    openMenu(panel, 'w:default');
    const item = (label: string) =>
      Array.from(
        document.querySelectorAll('.jp-WorkspaceManager-menu .lm-Menu-item')
      ).find(li => li.textContent === label)!;
    expect(item('Move up').classList).not.toContain('lm-mod-disabled');
    expect(item('Move down').classList).toContain('lm-mod-disabled');
    log.length = 0;
    // enabled in this window's menu: Clear workspace, Set description..., Colour, Move up
    chooseMenuItem(3);
    expect(order(panel)).toEqual(['default', 'auto-6']);
    await settle();
    expect(log.filter(l => l.startsWith('PATCH'))).toEqual([
      `PATCH /${NS}/meta/default`
    ]);
    expect(server.records.default.position).toBe(-1);
    expect(server.records['auto-6'].position).toBe(0);
    expect(order(panel)).toEqual(['default', 'auto-6']);

    const { panel: second } = await mount(server);
    expect(order(second)).toEqual(['default', 'auto-6']);
  });

  it('ACC-ACCORD-191-DRAG-ORDER: with the filter on, Move up on the second visible card makes it the first visible card', async () => {
    const server = standard();
    server.workspaces.push(workspace('notes', 2));
    server.records['auto-6'].position = 0;
    server.records.notes = { position: 1 };
    server.records.default = { position: 2, purpose: 'Firmware build' };
    const { panel } = await mount(server);
    expect(order(panel)).toEqual(['auto-6', 'notes', 'default']);

    $(panel, 'button[aria-label="Filter"]')!.click();
    const input = $(panel, '.jp-WorkspaceManager-filterInput')!;
    // React reads a typed value through the input event
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!.call(input, 'firmware');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(order(panel)).toEqual(['auto-6', 'default']);

    openMenu(panel, 'w:default');
    chooseMenuItem(3); // Move up
    expect(order(panel)).toEqual(['default', 'auto-6']);
  });

  it('ACC-ACCORD-191-DRAG-ORDER: a reload that started before a move does not put the card back', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    server.records['auto-6'].position = 0;
    server.records.default = { position: 1 };
    const { panel, reloads, hold, release } = await mount(server);

    // a poll reaches the server before the move; the move's write waits
    hold(['PATCH']);
    jest.advanceTimersByTime(10000);
    expect(reloads()).toBe(2);
    openMenu(panel, 'w:default');
    chooseMenuItem(3); // Move up
    await settle();
    expect(order(panel)).toEqual(['default', 'auto-6']);

    release();
    await settle();
    expect(order(panel)).toEqual(['default', 'auto-6']);
  });

  it('DEF-PANEL-19-RECORDS-FAIL: a first load whose records request fails writes no position; a later good load gives a position only to a workspace without one', async () => {
    const server = standard();
    server.workspaces.push(workspace('notes', 2));
    // the dragged order: the reverse of the order given by creation
    server.records.default = { position: 0 };
    server.records['auto-6'].position = 1;
    server.recordsFailing = true;
    const { panel, log } = await mount(server);
    expect(server.records.default.position).toBe(0);
    expect(server.records['auto-6'].position).toBe(1);
    expect(server.records.notes?.position).toBeUndefined();

    server.recordsFailing = false;
    log.length = 0;
    await panel.refresh();
    expect(log.filter(l => l.startsWith('PATCH'))).toEqual([
      `PATCH /${NS}/meta/notes`
    ]);
    expect(server.records.notes.position).toBe(2);
    expect(server.records.default.position).toBe(0);
    expect(server.records['auto-6'].position).toBe(1);
    expect(order(panel)).toEqual(['default', 'auto-6', 'notes']);
  });

  it('ACC-ACCORD-198-NEW-LAST: a workspace deleted and created again under its name goes last', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    const server = standard();
    const { panel } = await mount(server);
    expect(order(panel)).toEqual(['auto-6', 'default']);

    // the CLI deletes auto-6, the server drops its record, and the CLI creates it again
    const auto6 = server.workspaces.pop();
    delete server.records['auto-6'];
    jest.advanceTimersByTime(10000);
    await settle();
    server.workspaces.push(auto6);
    jest.advanceTimersByTime(10000);
    await settle();
    expect(order(panel)).toEqual(['default', 'auto-6']);
  });

  it('ACC-ACCORD-31-DELETE: the menu stays open on the arming click; a double-click does not delete, a later click does', () => {
    const deleted = jest.fn();
    const menu = workspaceMenu(
      'rose',
      false,
      {
        open: jest.fn(),
        openInNewTab: jest.fn(),
        closeAll: jest.fn(),
        describe: jest.fn(),
        colour: jest.fn(),
        hide: jest.fn(),
        delete: deleted
      },
      trans
    );
    menu.open(0, 0);
    const index = menu.items.findIndex(i => i.command === 'delete');
    const item = () => menu.contentNode.children[index] as HTMLElement;
    const click = (detail: number, timeStamp: number) => {
      menu.activeIndex = index;
      const event = new MouseEvent('click', { bubbles: true, detail });
      Object.defineProperty(event, 'timeStamp', { value: timeStamp });
      item().dispatchEvent(event);
    };
    menu.activeIndex = index;
    menu.triggerActiveItem(); // the pointer release: nothing yet
    expect(item().textContent).toContain('Delete workspace');

    click(1, 1000);
    MessageLoop.flush(); // the menu draws its items on the next frame
    expect(menu.isAttached).toBe(true);
    expect(item().textContent).toContain('Confirm delete');
    click(2, 1300);
    expect(deleted).not.toHaveBeenCalled();
    click(1, 2000);
    expect(deleted).toHaveBeenCalledTimes(1);
    expect(menu.isAttached).toBe(false);
  });

  it("ACC-PANEL-329-DELETE-CURRENT: another live window's workspace is still refused", async () => {
    const server = { ...standard(), presence: ['auto-6'] };
    const { panel, log } = await mount(server);
    log.length = 0;
    openMenu(panel, 'w:auto-6');
    // Open workspace, Open in new browser tab, Clear workspace, Set description...,
    // Colour, Hide workspace, Move down, Delete workspace
    chooseMenuItem(7);
    MessageLoop.flush();
    expect(menuLabels()).toContain('Confirm delete');
    pressKey(document.querySelector('.jp-WorkspaceManager-menu')!, 13);
    await settle();

    expect(log.filter(l => l.startsWith('DELETE '))).toEqual([]);
    await waitForDialog();
    expect(dialogText()).toContain(
      'Delete workspace is refused: workspace auto-6 is open in another browser window.'
    );
    await dismissDialog();
    await settle();
    expect(card(panel, 'w:auto-6')).toBeTruthy();
  });

  describe('the current workspace: delete and rename', () => {
    /** An open dialog's Name field, Short description box, rule line and accept button. */
    const formName = () =>
      document.querySelector<HTMLInputElement>(
        '.jp-Dialog .jp-WorkspaceManager-name'
      )!;
    const formArea = () =>
      document.querySelector<HTMLTextAreaElement>(
        '.jp-Dialog .jp-WorkspaceManager-area'
      )!;
    const formRule = () =>
      document.querySelector<HTMLElement>(
        '.jp-Dialog .jp-WorkspaceManager-rule'
      )!;
    const formAccept = () =>
      document.querySelector<HTMLButtonElement>('.jp-Dialog .jp-mod-accept')!;
    /** Type into a dialog field: set the value, then fire the input event its listener reads. */
    const typeInto = (
      field: HTMLInputElement | HTMLTextAreaElement,
      value: string
    ) => {
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    };

    it("ACC-PANEL-329-DELETE-CURRENT: the current card's menu offers Delete workspace; confirming removes it through the workspace manager and the panel reloads onto the fallback", async () => {
      const server = standard();
      // a prior page of this tab leaves a stale record of this window's workspace
      server.presence = ['default'];
      window.localStorage.setItem(
        OPEN_CARDS,
        JSON.stringify(['default', 'auto-6'])
      );
      const { panel, fake } = await mount(server);
      // a hash keeps jsdom in the page: the test reads the fallback, not the navigation
      const url = jest
        .spyOn(panel as any, '_url')
        .mockImplementation((id: unknown) => '#' + String(id));
      fake.log.length = 0;

      openMenu(panel, 'w:default');
      const item = Array.from(
        document.querySelectorAll('.jp-WorkspaceManager-menu .lm-Menu-item')
      ).find(li => li.textContent === 'Delete workspace')!;
      expect(item.classList).not.toContain('lm-mod-disabled');
      // Clear workspace, Set description..., Colour, Move up, Delete workspace
      chooseMenuItem(4);
      MessageLoop.flush();
      expect(menuLabels()).toContain('Confirm delete');
      // the first Enter armed it; the second confirms
      pressKey(document.querySelector('.jp-WorkspaceManager-menu')!, 13);
      await settle();

      expect(fake.log.filter(l => l.startsWith('DELETE '))).toEqual([
        'DELETE /lab/api/workspaces/default'
      ]);
      expect(url).toHaveBeenCalledWith('default');
      expect(document.location.hash).toBe('#default');
      // the card was open and the delete closed it
      expect(storedCards()).toEqual(['auto-6']);
    });

    it('ACC-PANEL-330-RENAME: the dialog validates the name with nameProblem; an unchanged name saves only the description', async () => {
      const server = standard();
      const { panel, fake } = await mount(server);
      fake.log.length = 0;

      openMenu(panel, 'w:auto-6');
      chooseMenuItem(3); // Set description...
      await waitForDialog();
      expect(dialogText()).toContain('Set description of auto-6');
      expect(formName().value).toBe('auto-6');
      expect(formArea().value).toBe('Firmware upload tests');
      expect(formRule().textContent).toBe(NAME_RULE);
      expect(formAccept().disabled).toBe(false);

      // another workspace's id is a problem
      typeInto(formName(), 'default');
      expect(formRule().textContent).toBe('A workspace named default exists');
      expect(formAccept().disabled).toBe(true);
      // a name outside the rule is a problem
      typeInto(formName(), 'auto 6');
      expect(formRule().textContent).toBe(NAME_RULE);
      expect(formAccept().disabled).toBe(true);
      // the unchanged name is valid
      typeInto(formName(), 'auto-6');
      expect(formAccept().disabled).toBe(false);

      typeInto(formArea(), 'Only the description');
      formAccept().click();
      await settle();

      expect(server.records['auto-6']).toMatchObject({
        colour: 'peach',
        purpose: 'Only the description'
      });
      expect(fake.log.filter(l => l.startsWith('PUT '))).toEqual([]);
      expect(fake.log.filter(l => l.startsWith('DELETE '))).toEqual([]);
      expect(fake.log).toContain(`PATCH /${NS}/meta/auto-6`);
    });

    it('ACC-PANEL-330-RENAME: a changed name runs the rename path and moves the whole meta record to the new id', async () => {
      const server = standard();
      server.records['auto-6'] = {
        colour: 'peach',
        purpose: 'Firmware upload tests',
        hidden: true
      };
      window.localStorage.setItem(OPEN_CARDS, JSON.stringify(['auto-6']));
      const { panel, fake } = await mount(server);
      fake.log.length = 0;

      // a hidden card opens no menu; the dialog is the one its menu entry opens
      const section = (panel as any)._sections.find(
        (s: any) => s.id === 'auto-6'
      );
      void (panel as any)._describe(section);
      await waitForDialog();
      typeInto(formName(), 'renamed-6');
      typeInto(formArea(), 'Renamed purpose');
      formAccept().click();
      await settle();
      await settle();

      expect(fake.log).toContain('PUT /lab/api/workspaces/renamed-6');
      expect(fake.log).toContain('DELETE /lab/api/workspaces/auto-6');
      // the workspace file is written under the new id with its tabs
      expect(server.saved!['renamed-6'].metadata.id).toBe('renamed-6');
      expect(
        server.saved!['renamed-6'].data['layout-restorer:data'].main.dock
          .widgets
      ).toEqual(['terminal:1', 'editor:docs/README.md']);
      // purpose, colour and hidden move with the record; the dialog's purpose wins
      expect(server.records['renamed-6']).toEqual({
        colour: 'peach',
        purpose: 'Renamed purpose',
        hidden: true
      });
      // the open card moved with the workspace
      expect(storedCards()).toEqual(['renamed-6']);
    });

    it('a rename of a workspace another window shows is refused before any workspace file changes', async () => {
      const server = { ...standard(), presence: ['auto-6'] };
      const { panel, fake } = await mount(server);
      fake.log.length = 0;

      const section = (panel as any)._sections.find(
        (s: any) => s.id === 'auto-6'
      );
      void (panel as any)._describe(section);
      await waitForDialog();
      typeInto(formName(), 'renamed-6');
      formAccept().click();
      await settle();
      await settle();

      expect(fake.log.filter(l => l.startsWith('PUT '))).toEqual([]);
      expect(fake.log.filter(l => l.startsWith('DELETE '))).toEqual([]);
      expect(dialogBody()).toContain(
        'Rename workspace is refused: workspace auto-6 is open in another browser window.'
      );
      await dismissDialog();
    });

    it("ACC-PANEL-330-RENAME: renaming this window's workspace updates its workspace parameter", async () => {
      const server = standard();
      const { panel, fake } = await mount(server);
      // a hash keeps jsdom in the page: the test reads the parameter, not the navigation
      const url = jest
        .spyOn(panel as any, '_url')
        .mockImplementation((id: unknown) => '#' + String(id));
      fake.log.length = 0;

      openMenu(panel, 'w:default');
      chooseMenuItem(1); // Set description..., after Clear workspace
      await waitForDialog();
      expect(formName().value).toBe('default');
      typeInto(formName(), 'renamed-current');
      formAccept().click();
      await settle();
      await settle();

      expect(fake.log).toContain('PUT /lab/api/workspaces/renamed-current');
      expect(fake.log).toContain('DELETE /lab/api/workspaces/default');
      expect(url).toHaveBeenCalledWith('renamed-current');
      expect(document.location.hash).toBe('#renamed-current');
    });
  });

  it('withoutTabs removes the tab keys from the layout and from data, and keeps the rest', () => {
    const ws = workspace('auto-6', 0, ['terminal:7', 'editor:a.md']);
    (ws.data as any)['file-browser-filebrowser:cwd'] = { path: 'x' };
    const one = withoutTabs(ws as any, ['terminal:7']) as any;
    expect(one.data['layout-restorer:data'].main.dock.widgets).toEqual([
      'editor:a.md'
    ]);
    expect(one.data['terminal:7']).toBeUndefined();
    expect(one.data['editor:a.md']).toBeDefined();
    const none = withoutTabs(ws as any, ['terminal:7', 'editor:a.md']) as any;
    expect(none.data['layout-restorer:data'].main.dock).toBeNull();
    expect(none.data['file-browser-filebrowser:cwd']).toEqual({ path: 'x' });
    expect(none.metadata).toEqual({ id: 'auto-6' });
    // the input is untouched
    expect((ws.data as any)['terminal:7']).toBeDefined();
  });

  it('ACC-PANEL-325-FILE-POSITION: a visible tab remembers its place, a hidden one keeps its last, and a disposed panel writes nothing', async () => {
    const editor = liveEditor('notes.md', 40);
    const markdown = liveMarkdown('readme.md', 70);
    // a tab the shell leaves while it still shows, with no scroll event of its own
    const outgoing = liveEditor('scrolled.md', 10);
    keep('auto-6', { 'document:other.md': { kind: 'editor', scroll: 5 } });
    // the map lasts as long as the page, so a test starts it empty
    forget('default');
    const { panel, app } = await mount(standard(), {
      live: [editor.tab, markdown.tab, outgoing.tab]
    });
    const setItem = jest.spyOn(Storage.prototype, 'setItem');

    // the shell leaves a tab that still shows: the change stores its place before Lumino hides it
    outgoing.scrollDOM.scrollTop = 15;
    app.shell.currentWidget = editor.tab;
    app.shell.currentChanged.emit({
      oldValue: outgoing.tab,
      newValue: editor.tab
    });
    expect(recall('default')['document:scrolled.md']).toEqual({
      kind: 'editor',
      scroll: 15,
      cursor: { line: 2, column: 4 }
    });
    // Lumino hides it, where the browser reads no scroll
    outgoing.tab.hide();
    outgoing.scrollDOM.scrollTop = 0;

    // the editor is scrolled while it shows; its scroll box reports the place
    editor.scrollDOM.dispatchEvent(new Event('scroll'));
    expect(recall('default')['document:notes.md']).toEqual({
      kind: 'editor',
      scroll: 40,
      cursor: { line: 2, column: 4 }
    });
    // Lumino hides the tab it leaves, where the browser reads no scroll
    editor.tab.hide();
    editor.scrollDOM.scrollTop = 0;
    app.shell.currentWidget = markdown.tab;
    app.shell.currentChanged.emit({
      oldValue: editor.tab,
      newValue: markdown.tab
    });

    window.dispatchEvent(new Event('pagehide'));

    // one write for every place, not one per tab
    expect(
      setItem.mock.calls.filter(([key]) => key === POSITIONS)
    ).toHaveLength(1);
    const store = JSON.parse(sessionStorage.getItem(POSITIONS)!);
    expect(store.default).toEqual({
      'document:notes.md': {
        kind: 'editor',
        scroll: 40,
        cursor: { line: 2, column: 4 }
      },
      'document:readme.md': { kind: 'markdown', scroll: 70 },
      'document:scrolled.md': {
        kind: 'editor',
        scroll: 15,
        cursor: { line: 2, column: 4 }
      }
    });
    // the other workspace's entry is kept as it was
    expect(store['auto-6']).toEqual({
      'document:other.md': { kind: 'editor', scroll: 5 }
    });

    // the listeners go with the panel: no snapshot after dispose
    panel.dispose();
    window.dispatchEvent(new Event('pagehide'));
    expect(
      setItem.mock.calls.filter(([key]) => key === POSITIONS)
    ).toHaveLength(1);
  });

  it('ACC-PANEL-325-FILE-POSITION: restore applies a visible tab at once and a hidden tab when it first shows, once', async () => {
    keep('default', {
      'document:notes.md': {
        kind: 'editor',
        scroll: 120,
        cursor: { line: 3, column: 5 }
      },
      'document:readme.md': { kind: 'markdown', scroll: 70 }
    });
    keep('auto-6', {
      'document:notes.md': {
        kind: 'editor',
        scroll: 999,
        cursor: { line: 99, column: 99 }
      }
    });
    forget('default');
    const editor = liveEditor('notes.md', 0);
    const markdown = liveMarkdown('readme.md', 0);
    // Lumino hides every tab but the one the layout restores as current
    editor.tab.hide();
    const { app } = await mount(standard(), {
      live: [editor.tab, markdown.tab]
    });

    // the visible tab took its place at once; the hidden one waits
    expect(markdown.scrolled.scrollTop).toBe(70);
    expect(editor.scrollDOM.scrollTop).toBe(0);
    expect(editor.setCursorPosition).not.toHaveBeenCalled();

    // the first time the hidden tab shows, it takes its place, once
    editor.tab.show();
    app.shell.currentWidget = editor.tab;
    app.shell.currentChanged.emit({
      oldValue: markdown.tab,
      newValue: editor.tab
    });
    expect(editor.scrollDOM.scrollTop).toBe(120);
    expect(editor.setCursorPosition).toHaveBeenCalledTimes(1);
    expect(editor.setCursorPosition).toHaveBeenCalledWith(
      { line: 3, column: 5 },
      { scroll: false }
    );

    // a later change to the same tab applies nothing again
    app.shell.currentChanged.emit({
      oldValue: editor.tab,
      newValue: editor.tab
    });
    expect(editor.setCursorPosition).toHaveBeenCalledTimes(1);
  });

  it('ACC-PANEL-325-FILE-POSITION: a restored tab whose document model loads after app.restored takes its place once the model is ready and holds it after a frame, once', async () => {
    keep('default', {
      'document:notes.md': {
        kind: 'editor',
        scroll: 120,
        cursor: { line: 3, column: 5 }
      }
    });
    forget('default');
    const { tab } = liveTab('notes.md');
    let model!: () => void;
    (tab as any).context.ready = new Promise<void>(resolve => {
      model = resolve;
    });
    const { app } = await mount(standard(), { live: [tab] });
    // the model still loads: there is no editor to take the place yet
    expect((tab as any).content).toBeUndefined();

    // the frame is held, so the place can be read before and after it
    const frames: FrameRequestCallback[] = [];
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      frames.push(callback);
      return frames.length;
    });
    const order: string[] = [];
    const setCursorPosition = jest.fn(() => order.push('cursor'));
    let scrollTop = 0;
    const scrollDOM = document.createElement('div');
    Object.defineProperty(scrollDOM, 'scrollTop', {
      get: () => scrollTop,
      set: value => {
        scrollTop = value;
        order.push('scroll');
      }
    });
    model();
    await settle();

    // the model is ready while the editor is still landing: nothing to write, one frame queued
    expect(setCursorPosition).not.toHaveBeenCalled();
    expect(scrollDOM.scrollTop).toBe(0);
    expect(frames).toHaveLength(1);

    // the editor arrives; the next frame writes the cursor first, then the scroll, once
    (tab as any).content = {
      editor: {
        getCursorPosition: () => ({ line: 0, column: 0 }),
        setCursorPosition,
        editor: { scrollDOM }
      }
    };
    frames[0](0);
    expect(setCursorPosition).toHaveBeenCalledTimes(1);
    expect(setCursorPosition).toHaveBeenCalledWith(
      { line: 3, column: 5 },
      { scroll: false }
    );
    expect(order).toEqual(['cursor', 'scroll']);
    expect(scrollDOM.scrollTop).toBe(120);

    // a tab change after the frame applies nothing again
    app.shell.currentChanged.emit({ oldValue: null, newValue: tab });
    expect(setCursorPosition).toHaveBeenCalledTimes(1);
  });

  it('ACC-PANEL-325-FILE-POSITION: an editor whose model is still loading takes its place once the model is ready', async () => {
    keep('default', {
      'document:notes.md': {
        kind: 'editor',
        scroll: 120,
        cursor: { line: 3, column: 5 }
      }
    });
    forget('default');
    const { tab } = liveTab('notes.md');
    let model!: () => void;
    (tab as any).context = {
      path: 'notes.md',
      // the document context exists, but its model has not loaded yet
      isReady: false,
      ready: new Promise<void>(resolve => {
        model = resolve;
      })
    };
    // the editor exists on the empty model: a cursor past its last line throws
    const setCursorPosition = jest.fn((): void => {
      throw new RangeError('Invalid line number');
    });
    let scrollTop = 0;
    const scrollDOM = document.createElement('div');
    Object.defineProperty(scrollDOM, 'scrollTop', {
      get: () => scrollTop,
      set: value => {
        scrollTop = value;
      }
    });
    (tab as any).content = {
      editor: {
        getCursorPosition: () => ({ line: 0, column: 0 }),
        setCursorPosition,
        editor: { scrollDOM }
      }
    };
    const frames: FrameRequestCallback[] = [];
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      frames.push(callback);
      return frames.length;
    });

    const { app } = await mount(standard(), { live: [tab] });
    // the unloaded model wrote nothing and threw nothing: the ready write owns the place
    expect(setCursorPosition).not.toHaveBeenCalled();
    expect(scrollDOM.scrollTop).toBe(0);

    // the model loads: the ready write places the cursor and the scroll, then one frame repeats it
    (tab as any).context.isReady = true;
    setCursorPosition.mockImplementation(() => undefined);
    model();
    await settle();
    expect(setCursorPosition).toHaveBeenCalledWith(
      { line: 3, column: 5 },
      { scroll: false }
    );
    expect(scrollDOM.scrollTop).toBe(120);
    expect(frames).toHaveLength(1);

    frames[0](0);
    expect(setCursorPosition).toHaveBeenCalledTimes(2);
    expect(scrollDOM.scrollTop).toBe(120);

    // a tab change after the frame applies nothing again
    app.shell.currentChanged.emit({ oldValue: null, newValue: tab });
    expect(setCursorPosition).toHaveBeenCalledTimes(2);
  });
});
