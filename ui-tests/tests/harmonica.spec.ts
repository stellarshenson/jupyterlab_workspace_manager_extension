import { expect, test } from '@jupyterlab/galata';
import type { Locator, Page } from '@playwright/test';
import * as path from 'path';

import {
  atRest,
  card,
  deleteWorkspaces,
  dialog,
  enterWorkspace,
  fresh,
  gotoWorkspace,
  headerButton,
  layout,
  newButton,
  only,
  onlyWorkspaces,
  openCard,
  openPanel,
  openSection,
  PANEL,
  patchMeta,
  putWorkspace,
  refresh,
  sectionBody,
  sectionCount,
  sectionHeader,
  startTerminal,
  triangle,
  UNDER_LOAD
} from './helpers';

// The harmonica of the four sections (design system, Harmonica navigation). Headless
// Chromium hides scrollbars, so no list would draw one (ACC-PANEL-313-HARMONICA-EDGE);
// launchOptions forces a worker of its own, so it stands here and not in a group.
test.use({
  autoGoto: false,
  mockState: false,
  launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] }
});

const SECTIONS = ['workspaces', 'kernels', 'terminals', 'servers'];
const KEY =
  '@stellarshenson/jupyterlab-workspace-manager-extension:closed-sections';
const ROW = '.jp-WorkspaceManager-row';
const TERMINALS = /\/jupyterlab-workspace-manager-extension\/terminals(\?.*)?$/;
const THEMES: [string, string][] = [
  ['JupyterLab Light', 'light'],
  ['JupyterLab Dark', 'dark'],
  ['Galaxa Dark Theme - Steel', 'steel']
];

const expanded = (page: Page) =>
  Promise.all(
    SECTIONS.map(name =>
      sectionHeader(page, name).getAttribute('aria-expanded')
    )
  );

/** The column of sections as the page draws it: each section's box, band, lines and list height. */
const column = (page: Page) =>
  page.locator(`${PANEL} .jp-WorkspaceManager-list`).evaluate(list => {
    const box = (e: Element) => e.getBoundingClientRect();
    return {
      top: box(list).top,
      bottom: box(list).bottom,
      panelBottom: box(list.closest('#jp-running-sessions')!).bottom,
      sections: Array.from(list.children).map(s => {
        const style = getComputedStyle(s);
        const body = s.querySelector(
          ':scope > .jp-WorkspaceManager-sectionBody'
        );
        return {
          top: box(s).top,
          bottom: box(s).bottom,
          band: box(s.querySelector('.jp-WorkspaceManager-sectionHeader')!)
            .height,
          lines:
            parseFloat(style.borderTopWidth) +
            parseFloat(style.borderBottomWidth),
          body: body ? box(body).height : null
        };
      })
    };
  });

/** The computed value of `property` set to `value` on a probe in the panel: a token as the page resolves it. */
const token = (page: Page, property: string, value: string): Promise<string> =>
  page.locator(PANEL).evaluate(
    (panel, [property, value]) => {
      const probe = document.createElement('div');
      (probe.style as any)[property] = value;
      panel.appendChild(probe);
      const resolved = (getComputedStyle(probe) as any)[property];
      probe.remove();
      return resolved;
    },
    [property, value]
  );

/** Start `n` kernels by REST and list only them. */
async function startKernels(page: Page, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const response = await page.request.post('/api/kernels', {
      data: { name: 'python3' }
    });
    expect(response.ok()).toBe(true);
    ids.push((await response.json()).id);
  }
  await only(page, /\/api\/kernels(\?.*)?$/, k => ids.includes(k.id));
  // KERNELS also lists the kernel of every session; a session another spec left is not this test's
  await only(page, /\/api\/sessions(\?.*)?$/, s => ids.includes(s.kernel?.id));
  return ids;
}

/** Scroll the WORKSPACES list to its last entry with the wheel over `over`, the list itself by default. */
async function wheelToEnd(
  page: Page,
  over = sectionBody(page, 'workspaces')
): Promise<void> {
  const list = sectionBody(page, 'workspaces');
  await over.hover();
  await page.mouse.wheel(0, 100000);
  await expect
    .poll(() =>
      list.evaluate(n => n.scrollHeight - n.clientHeight - n.scrollTop)
    )
    .toBeLessThanOrEqual(1);
}

/**
 * Up to `n` wheel events of `dy` px on `target`, sent inside the page 16 ms apart, so no
 * browser round trip sits between two of them; the burst stops once section `until` is open.
 */
const wheelEvents = (target: Locator, n: number, dy = 10, until = '') =>
  target.evaluate(
    (node, [n, dy, until]) =>
      new Promise<void>(done => {
        let k = 0;
        const timer = setInterval(() => {
          node.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: dy,
              bubbles: true,
              cancelable: true
            })
          );
          if (
            ++k === n ||
            document
              .querySelector(
                `#jp-running-sessions [data-section="${until}"] > .jp-WorkspaceManager-sectionHeader`
              )
              ?.getAttribute('aria-expanded') === 'true'
          ) {
            clearInterval(timer);
            done();
          }
        }, 16);
      }),
    [n, dy, until] as const
  );

/** One wheel event as the panel took it: its time, whether the lists were at rest before it, the open sections after it. */
interface IWheel {
  t: number;
  rest: boolean;
  open: string[];
}

/** Record every wheel event from now on in window.__wheels. */
const recordWheels = (page: Page) =>
  page.evaluate(sections => {
    const w = window as any;
    const panel = document.querySelector('#jp-running-sessions')!;
    w.__wheels = [];
    window.addEventListener(
      'wheel',
      e => {
        const bodies = panel.querySelectorAll<HTMLElement>(
          '.jp-WorkspaceManager-sectionBody'
        );
        w.__wheels.push({
          t: e.timeStamp,
          rest: bodies.length === 1 && bodies[0].style.flex === ''
        });
      },
      { capture: true }
    );
    window.addEventListener('wheel', () => {
      w.__wheels[w.__wheels.length - 1].open = sections.filter(
        name =>
          panel
            .querySelector(
              `[data-section="${name}"] > .jp-WorkspaceManager-sectionHeader`
            )
            ?.getAttribute('aria-expanded') === 'true'
      );
    });
  }, SECTIONS);

const wheels = (page: Page): Promise<IWheel[]> =>
  page.evaluate(() => (window as any).__wheels);

test.describe('with kernels of its own', () => {
  // the kernels are started by REST; Galata would list only its page's own
  test.use({ kernels: null, sessions: null });

  test('ACC-PANEL-307-HARMONICA-LAYOUT: one section open, WORKSPACES by default; an open KERNELS list takes the height the four bands leave, the bands above at the top and below at the panel bottom, each folded section its band only; a reload keeps it; a throwing localStorage and the all-closed value of release 1.0.9 open WORKSPACES', async ({
    page
  }) => {
    test.setTimeout(180000);
    const current = fresh('hlayout');
    const kernels = await startKernels(page, 2);
    try {
      await enterWorkspace(page, current);
      // a fresh profile: WORKSPACES alone is open
      expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
      await expect(sectionCount(page, 'kernels')).toHaveText('(2)', UNDER_LOAD);

      await openSection(page, 'kernels');
      await expect(sectionBody(page, 'kernels').locator(ROW)).toHaveCount(2);
      expect(await expanded(page)).toEqual(['false', 'true', 'false', 'false']);
      const drawn = await column(page);
      const [w, k, t, s] = drawn.sections;
      const bands = drawn.sections.reduce(
        (sum, x) => sum + x.band + x.lines,
        0
      );
      // the list of two rows takes the whole height the bands leave, in fractional px
      expect(
        Math.abs(k.body! - (drawn.bottom - drawn.top - bands))
      ).toBeLessThanOrEqual(0.5);
      expect(k.body!).toBeGreaterThan(2 * 24 + 100);
      // WORKSPACES at the top; TERMINALS and LANGUAGE SERVERS at the bottom edge
      expect(Math.abs(w.top - drawn.top)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(t.bottom - s.top)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(s.bottom - drawn.panelBottom)).toBeLessThanOrEqual(0.5);
      // a folded section is its band only
      for (const x of [w, t, s]) {
        expect(x.body).toBeNull();
        expect(
          Math.abs(x.bottom - x.top - x.band - x.lines)
        ).toBeLessThanOrEqual(0.5);
      }

      // a reload keeps KERNELS open
      await page.reload();
      await openPanel(page);
      await expect(sectionCount(page, 'kernels')).toHaveText('(2)', UNDER_LOAD);
      expect(await expanded(page)).toEqual(['false', 'true', 'false', 'false']);

      // release 1.0.9 stored a panel with every section closed: WORKSPACES opens alone
      await page.evaluate(
        key =>
          localStorage.setItem(
            key,
            JSON.stringify(['workspaces', 'kernels', 'terminals', 'servers'])
          ),
        KEY
      );
      await page.reload();
      await openPanel(page);
      await expect(card(page, current)).toBeVisible(UNDER_LOAD);
      expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);

      // KERNELS stored open, then a localStorage that throws on the key: WORKSPACES opens
      await openSection(page, 'kernels');
      await page.addInitScript(key => {
        const [get, set] = [
          Storage.prototype.getItem,
          Storage.prototype.setItem
        ];
        Storage.prototype.getItem = function (k: string) {
          if (k === key) {
            throw new Error('denied');
          }
          return get.call(this, k);
        };
        Storage.prototype.setItem = function (k: string, v: string) {
          if (k === key) {
            throw new Error('denied');
          }
          return set.call(this, k, v);
        };
      }, KEY);
      await page.reload();
      await openPanel(page);
      await expect(card(page, current)).toBeVisible(UNDER_LOAD);
      expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
      await openSection(page, 'kernels');
      expect(await expanded(page)).toEqual(['false', 'true', 'false', 'false']);
    } finally {
      await Promise.all(
        kernels.map(id => page.request.delete(`/api/kernels/${id}`))
      );
      await deleteWorkspaces(page, [current]);
    }
  });

  test('DEF-PANEL-109-SPRING-GIVE-1, ACC-PANEL-310-HARMONICA-PULL: under prefers-reduced-motion reduce, one 100 px wheel event past the WORKSPACES end eases the KERNELS list in by 25 px, its first row above the lower bands, and 500 ms later the bands are back in place', async ({
    page
  }) => {
    test.setTimeout(180000);
    const current = fresh('hpull');
    const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
    await Promise.all(many.map(id => putWorkspace(page, id)));
    const kernels = await startKernels(page, 1);
    try {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await enterWorkspace(page, current);
      await expect(card(page, many[29])).toBeAttached();
      await expect(sectionCount(page, 'kernels')).toHaveText('(1)', UNDER_LOAD);
      const terminalsBand = () =>
        sectionHeader(page, 'terminals').evaluate(n => {
          const r = n.getBoundingClientRect();
          return [r.x, r.y, r.width, r.height];
        });
      const before = await terminalsBand();
      await wheelToEnd(page);
      // a swipe that scrolled rows cannot pull until a new swipe starts: the 200 ms gap starts one
      await page.waitForTimeout(200);
      // the panel as it draws the frame after the next wheel event
      await page.evaluate(() =>
        document.addEventListener(
          'wheel',
          () =>
            requestAnimationFrame(() => {
              const panel = document.querySelector('#jp-running-sessions')!;
              const body = panel.querySelector(
                '[data-section="kernels"] > .jp-WorkspaceManager-sectionBody'
              );
              (window as any).__pulled = body && {
                body: body.getBoundingClientRect().height,
                bodyTop: body.getBoundingClientRect().top,
                row: body
                  .querySelector('.jp-WorkspaceManager-row')!
                  .getBoundingClientRect().top,
                band: panel
                  .querySelector(
                    '[data-section="terminals"] > .jp-WorkspaceManager-sectionHeader'
                  )!
                  .getBoundingClientRect().top,
                // a folded section a pull draws is inert (ACC-PANEL-307-HARMONICA-LAYOUT)
                inert: body.hasAttribute('inert')
              };
            }),
          { once: true }
        )
      );
      await page.mouse.wheel(0, 100);
      await expect
        .poll(() => page.evaluate(() => (window as any).__pulled))
        .toBeTruthy();
      const pulled = await page.evaluate(() => (window as any).__pulled);
      expect(pulled.body).toBe(25);
      expect(pulled.inert).toBe(true);
      // the first KERNELS row shows above the TERMINALS band
      expect(pulled.row).toBeGreaterThanOrEqual(pulled.bodyTop);
      expect(pulled.row).toBeLessThan(pulled.band);
      expect(
        await sectionHeader(page, 'kernels').getAttribute('aria-expanded')
      ).toBe('false');
      await page.waitForTimeout(500);
      await expect(sectionBody(page, 'kernels')).toHaveCount(0);
      expect(await terminalsBand()).toEqual(before);
      expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
    } finally {
      await Promise.all(
        kernels.map(id => page.request.delete(`/api/kernels/${id}`))
      );
      await deleteWorkspaces(page, [current, ...many]);
    }
  });
});

test('ACC-PANEL-308-HARMONICA-WHEEL: over the open WORKSPACES list the panel cancels every wheel event it handles and scrolls the list itself, ten 0.4 px steps by their 4 px whole-px sum; over the folded TERMINALS band and over the title band each event is cancelled and scrolls the open WORKSPACES list; TERMINALS stays folded, nothing else scrolls, and the title band, the filter field and the bands keep their boxes', async ({
  page
}) => {
  test.setTimeout(180000);
  const current = fresh('hwheel');
  const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
  await Promise.all(many.map(id => putWorkspace(page, id)));
  const terminals: string[] = [];
  try {
    for (let i = 0; i < 12; i++) {
      terminals.push(await startTerminal(page));
    }
    await enterWorkspace(page, current);
    await expect(card(page, many[29])).toBeAttached();
    await headerButton(page, 'Filter').click();
    const list = sectionBody(page, 'workspaces');
    const drawn = () =>
      page.locator(PANEL).evaluate(panel => {
        const list = panel.querySelector(
          '[data-section="workspaces"] > .jp-WorkspaceManager-sectionBody'
        )!;
        const ancestors: Element[] = [];
        for (let e = panel.parentElement; e; e = e.parentElement) {
          ancestors.push(e);
        }
        return {
          boxes: [
            '.jp-WorkspaceManager-header',
            '.jp-WorkspaceManager-filter',
            ...['workspaces', 'kernels', 'terminals', 'servers'].map(
              n => `[data-section="${n}"] > .jp-WorkspaceManager-sectionHeader`
            )
          ].map(s => {
            const r = panel.querySelector(s)!.getBoundingClientRect();
            return [r.x, r.y, r.width, r.height];
          }),
          list: list.scrollTop,
          others: [...Array.from(panel.querySelectorAll('*')), ...ancestors]
            .filter(e => e !== list)
            .map(e => e.scrollTop)
        };
      });
    const before = await drawn();
    expect(before.list).toBe(0);
    // whether the panel cancelled each wheel event, read once `n` have arrived
    await page.evaluate(() => {
      (window as any).__cancelled = [];
      window.addEventListener('wheel', e =>
        (window as any).__cancelled.push(e.defaultPrevented)
      );
    });
    const cancelled = async (n: number): Promise<boolean[]> => {
      await expect
        .poll(() => page.evaluate(() => (window as any).__cancelled.length))
        .toBe(n);
      return page.evaluate(() => (window as any).__cancelled.splice(0));
    };
    /** The list's scrollTop once a native scroll has ended: two reads 100 ms apart agree. */
    const still = async (): Promise<number> => {
      let last = NaN;
      await expect
        .poll(
          async () => {
            const now = (await drawn()).list;
            const same = now === last;
            last = now;
            return same;
          },
          { intervals: [100] }
        )
        .toBe(true);
      return last;
    };
    const tenSteps = async (dy: number) => {
      for (let n = 0; n < 10; n++) {
        await page.mouse.wheel(0, dy);
      }
    };

    // over the open list at scrollTop 0 the panel scrolls it by the event's 100 px and cancels the event
    await list.hover();
    await page.mouse.wheel(0, 100);
    expect(await cancelled(1)).toEqual([true]);
    expect(await still()).toBe(100);
    const native = await drawn();
    // ten 0.4 px steps from scrollTop 0 scroll it by their 4 px whole-px sum
    await list.evaluate(n => (n.scrollTop = 0));
    await tenSteps(0.4);
    expect(await cancelled(10)).toEqual(Array(10).fill(true));
    expect(await still()).toBe(4);
    const fraction = await drawn();

    // over the folded TERMINALS band ten 0.4 px steps move the list by their sum
    await sectionHeader(page, 'terminals').hover();
    await tenSteps(0.4);
    expect(await cancelled(10)).toEqual(Array(10).fill(true));
    const forwarded = await drawn();
    expect(Math.abs(forwarded.list - fraction.list - 4)).toBeLessThan(1);
    await page.mouse.wheel(0, 100);
    expect(await cancelled(1)).toEqual([true]);
    const first = await drawn();
    expect(first.list).toBeGreaterThan(forwarded.list);
    await expect(sectionHeader(page, 'terminals')).toHaveAttribute(
      'aria-expanded',
      'false'
    );

    await page.locator(`${PANEL} .jp-WorkspaceManager-titleLabel`).hover();
    await page.mouse.wheel(0, 100);
    expect(await cancelled(1)).toEqual([true]);
    const second = await drawn();
    expect(second.list).toBeGreaterThan(first.list);
    expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
    for (const after of [native, fraction, forwarded, first, second]) {
      expect(after.others).toEqual(before.others);
      expect(after.boxes).toEqual(before.boxes);
    }
  } finally {
    await Promise.all(
      terminals.map(t => page.request.delete(`/api/terminals/${t}`))
    );
    await deleteWorkspaces(page, [current, ...many]);
  }
});

test('DEF-PANEL-109-SPRING-GIVE, ACC-PANEL-309-HARMONICA-SWITCH: with 30 workspaces and the WORKSPACES list at its end, a 10 px wheel every 16 ms leaves KERNELS folded after 15 events and opens it on the 16th; the 400 ms fold draws both lists until it ends, and 1200 ms later KERNELS is open and TERMINALS folded', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hswitch');
  const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
  await Promise.all(many.map(id => putWorkspace(page, id)));
  try {
    await enterWorkspace(page, current);
    await expect(card(page, many[29])).toBeAttached();
    // every wheel event over the WORKSPACES band: the panel scrolls the list, pulls and switches
    await wheelToEnd(page, sectionHeader(page, 'workspaces'));
    // a swipe that scrolled rows cannot pull until a new swipe starts: the 200 ms gap starts one
    await page.waitForTimeout(200);
    await recordWheels(page);
    await wheelEvents(sectionHeader(page, 'workspaces'), 24);
    const seen = await wheels(page);
    const times = `event times ${seen.map(e => Math.round(e.t)).join()}`;
    expect(
      seen.slice(0, 16).map(e => e.open.join()),
      times
    ).toEqual(Array(16).fill('workspaces'));
    // the fold starts on the 16th event and draws both lists until its last frame
    const foldStart = seen.findIndex(
      (e, i) => i > 16 && e.open.join() === 'workspaces,kernels'
    );
    expect(foldStart, times).toBeLessThanOrEqual(17);
    const after = seen.findIndex(
      (e, i) => i > foldStart && e.open.join() === 'kernels'
    );
    const foldEnd = after === -1 ? seen.length : after;
    expect(foldEnd, times).toBeGreaterThanOrEqual(20);
    expect(
      seen.slice(foldStart, foldEnd).map(e => e.open.join()),
      times
    ).toEqual(Array(foldEnd - foldStart).fill('workspaces,kernels'));
    await page.waitForTimeout(1200);
    expect(await expanded(page)).toEqual(['false', 'true', 'false', 'false']);
  } finally {
    await deleteWorkspaces(page, [current, ...many]);
  }
});

test('DEF-PANEL-108-WHEEL-STUCK, DEF-PANEL-109-SPRING-GIVE, ACC-PANEL-309-HARMONICA-SWITCH, ACC-PANEL-338-HARMONICA-CONTINUATION: with 30 workspaces and KERNELS at (0), a 10 px wheel every 16 ms from the WORKSPACES end opens KERNELS on the 16th event; the same swipe continues through the fold and opens TERMINALS on the 16th event after it', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hempty');
  const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
  await Promise.all(many.map(id => putWorkspace(page, id)));
  await only(page, /\/api\/kernels(\?.*)?$/, () => false);
  await only(page, /\/api\/sessions(\?.*)?$/, () => false);
  try {
    await enterWorkspace(page, current);
    await expect(card(page, many[29])).toBeAttached();
    await expect(sectionCount(page, 'kernels')).toHaveText('(0)', UNDER_LOAD);
    await wheelToEnd(page, sectionHeader(page, 'workspaces'));
    await page.waitForTimeout(200);
    await recordWheels(page);
    await wheelEvents(sectionHeader(page, 'workspaces'), 100, 10, 'terminals');
    const seen = await wheels(page);
    const open = seen.map(e => e.open.join());
    const times = `event times ${seen.map(e => Math.round(e.t)).join()}`;
    expect(open.slice(0, 16), times).toEqual(Array(16).fill('workspaces'));
    const foldStart = open.findIndex(
      (x, i) => i > 16 && x === 'workspaces,kernels'
    );
    expect(foldStart, times).toBeLessThanOrEqual(17);
    const after = open.findIndex((x, i) => i > foldStart && x === 'kernels');
    expect(after, times).toBeGreaterThanOrEqual(20);
    expect(open.slice(foldStart, after), times).toEqual(
      Array(after - foldStart).fill('workspaces,kernels')
    );
    // the continuation pulls TERMINALS from zero, never WORKSPACES: the 16th event after the fold folds it
    const again = open.slice(after).findIndex(x => x !== 'kernels');
    expect(again, times).toBeGreaterThanOrEqual(15);
    expect(open.slice(after + again), times).toEqual(
      Array(open.length - after - again).fill('kernels,terminals')
    );
    // the second fold finishes on its own
    await atRest(page);
    expect(await expanded(page)).toEqual(['false', 'false', 'true', 'false']);
  } finally {
    await deleteWorkspaces(page, [current, ...many]);
  }
});

test('ACC-PANEL-309-HARMONICA-SWITCH, ACC-PANEL-311-HARMONICA-FOLD: a wheel of the movement that started a fold is cancelled and changes no height; a new movement ends the fold at once and pulls the next section', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hcancel');
  const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
  await Promise.all(many.map(id => putWorkspace(page, id)));
  await only(page, /\/api\/kernels(\?.*)?$/, () => false);
  await only(page, /\/api\/sessions(\?.*)?$/, () => false);
  try {
    await enterWorkspace(page, current);
    await expect(card(page, many[29])).toBeAttached();
    const base = await sectionBody(page, 'workspaces').evaluate(
      n => n.getBoundingClientRect().height
    );
    await wheelToEnd(page, sectionHeader(page, 'workspaces'));
    await page.waitForTimeout(200);
    // 16 events of 10 px every 16 ms: the 16th reaches the 48 px give and folds WORKSPACES into KERNELS
    await wheelEvents(sectionHeader(page, 'workspaces'), 16);
    // 100 ms into the 400 ms fold: a step of the same movement is cancelled and changes no height
    await page.waitForTimeout(100);
    const same = await page.evaluate(() => {
      const panel = document.querySelector('#jp-running-sessions')!;
      const heights = () =>
        ['workspaces', 'kernels'].map(
          name =>
            panel
              .querySelector(
                `[data-section="${name}"] > .jp-WorkspaceManager-sectionBody`
              )
              ?.getBoundingClientRect().height ?? 0
        );
      const before = heights();
      const e = new WheelEvent('wheel', {
        deltaY: 10,
        bubbles: true,
        cancelable: true
      });
      let prevented = false;
      window.addEventListener(
        'wheel',
        () => {
          prevented = e.defaultPrevented;
        },
        { once: true }
      );
      panel.dispatchEvent(e);
      return { prevented, before, after: heights() };
    });
    expect(same.prevented).toBe(true);
    expect(same.after).toEqual(same.before);
    expect(same.before[0]).toBeGreaterThan(0);
    expect(same.before[0]).toBeLessThan(base - 48);
    expect(same.before[1]).toBeGreaterThan(0);
    expect(same.before[1]).toBeLessThan(base);
    // an upward movement is a new movement: it ends the fold at once, then pulls WORKSPACES 25 px
    const ended = await page.evaluate(() => {
      const panel = document.querySelector('#jp-running-sessions')!;
      const heights = () =>
        ['workspaces', 'kernels'].map(
          name =>
            panel
              .querySelector(
                `[data-section="${name}"] > .jp-WorkspaceManager-sectionBody`
              )
              ?.getBoundingClientRect().height ?? 0
        );
      const before = heights();
      const e = new WheelEvent('wheel', {
        deltaY: -100,
        bubbles: true,
        cancelable: true
      });
      let prevented = false;
      window.addEventListener(
        'wheel',
        () => {
          prevented = e.defaultPrevented;
        },
        { once: true }
      );
      panel.dispatchEvent(e);
      return { prevented, before, after: heights() };
    });
    expect(ended.prevented).toBe(true);
    expect(ended.before[1]).toBeLessThan(base - 25);
    expect(Math.abs(ended.after[0] - 25)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(ended.after[1] - (base - 25))).toBeLessThanOrEqual(0.5);
    // the 160 ms spring returns the pull: KERNELS stays open
    await atRest(page);
    expect(await expanded(page)).toEqual(['false', 'true', 'false', 'false']);
  } finally {
    await deleteWorkspaces(page, [current, ...many]);
  }
});

test('ACC-PANEL-311-HARMONICA-FOLD: under prefers-reduced-motion reduce a switch still folds: midway the entering KERNELS list is between 0 and its full height', async ({
  page
}) => {
  const current = fresh('hfold');
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await enterWorkspace(page, current);
    // a list that does not overflow is at its end both ways: the 16th event switches;
    // the KERNELS list 200 ms after that event, and after the fold
    await page.evaluate(() => {
      let n = 0;
      document.addEventListener('wheel', () => {
        if (++n !== 16) {
          return;
        }
        const kernels = () =>
          document
            .querySelector(
              '#jp-running-sessions [data-section="kernels"] > .jp-WorkspaceManager-sectionBody'
            )
            ?.getBoundingClientRect().height ?? 0;
        setTimeout(() => ((window as any).__midway = kernels()), 200);
        setTimeout(() => ((window as any).__full = kernels()), 900);
      });
    });
    await wheelEvents(sectionBody(page, 'workspaces'), 16);
    await expect
      .poll(() => page.evaluate(() => (window as any).__full))
      .toBeGreaterThan(0);
    const [midway, full] = await page.evaluate(() => [
      (window as any).__midway,
      (window as any).__full
    ]);
    expect(midway).toBeGreaterThan(0);
    expect(midway).toBeLessThan(full);
    expect(await expanded(page)).toEqual(['false', 'true', 'false', 'false']);
  } finally {
    await deleteWorkspaces(page, [current]);
  }
});

test('ACC-PANEL-312-HARMONICA-CLICK: with TERMINALS open, a click on the WORKSPACES band opens it at once at its first row, and a wheel over the list within 200 ms of the click scrolls it', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hsettle');
  const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
  await Promise.all(many.map(id => putWorkspace(page, id)));
  try {
    await enterWorkspace(page, current);
    await expect(card(page, many[29])).toBeAttached();
    await openSection(page, 'terminals');
    // a band click opens at once: the aria flips in the click's own task, no fold runs
    const state = await page.evaluate(() => {
      const panel = document.querySelector('#jp-running-sessions')!;
      const header = panel.querySelector(
        '[data-section="workspaces"] > .jp-WorkspaceManager-sectionHeader'
      )! as HTMLElement;
      header.click();
      return {
        expanded: header.getAttribute('aria-expanded'),
        bodies: panel.querySelectorAll('.jp-WorkspaceManager-sectionBody')
          .length
      };
    });
    expect(state.expanded).toBe('true');
    expect(state.bodies).toBe(1);
    // the wheel right after the click scrolls the list: no settle swallows it
    const band = (await sectionHeader(page, 'workspaces').boundingBox())!;
    await page.mouse.move(band.x + band.width / 2, band.y + band.height + 100);
    await page.mouse.wheel(0, 100);
    await expect
      .poll(() => sectionBody(page, 'workspaces').evaluate(n => n.scrollTop))
      .toBeGreaterThan(0);
    expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
  } finally {
    await deleteWorkspaces(page, [current, ...many]);
  }
});

test('ACC-PANEL-311-HARMONICA-FOLD: no settle follows a wheel switch: with 30 workspaces and KERNELS open at (0), a wheel of -10 px every 16 ms opens WORKSPACES at its bottom, and a wheel of -100 px over the WORKSPACES list at most 200 ms after its fold ends is cancelled and scrolls it up', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hupfold');
  const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
  await Promise.all(many.map(id => putWorkspace(page, id)));
  await only(page, /\/api\/kernels(\?.*)?$/, () => false);
  await only(page, /\/api\/sessions(\?.*)?$/, () => false);
  try {
    await enterWorkspace(page, current);
    await expect(card(page, many[29])).toBeAttached();
    await expect(sectionCount(page, 'kernels')).toHaveText('(0)', UNDER_LOAD);
    await openSection(page, 'kernels');
    // the time the WORKSPACES list first has its full height, its scroll then, and each wheel event as the panel left it
    await page.evaluate(() => {
      const w = window as any;
      w.__wheels = [];
      window.addEventListener('wheel', e =>
        w.__wheels.push({ t: e.timeStamp, cancelled: e.defaultPrevented })
      );
      const section = '#jp-running-sessions [data-section="workspaces"]';
      const watch = () => {
        const body = document.querySelector<HTMLElement>(
          `${section} > .jp-WorkspaceManager-sectionBody`
        );
        if (
          body &&
          document
            .querySelector(`${section} > .jp-WorkspaceManager-sectionHeader`)
            ?.getAttribute('aria-expanded') === 'true' &&
          body.style.flex === ''
        ) {
          w.__foldEnd = performance.now();
          w.__fromBottom =
            body.scrollHeight - body.clientHeight - body.scrollTop;
          w.__top = body.scrollTop;
        } else {
          requestAnimationFrame(watch);
        }
      };
      requestAnimationFrame(watch);
    });
    // the pointer over the KERNELS list, where the WORKSPACES list opens
    const band = (await sectionHeader(page, 'kernels').boundingBox())!;
    await page.mouse.move(band.x + band.width / 2, band.y + band.height + 100);
    const workspaces = sectionHeader(page, 'workspaces');
    for (
      let n = 0;
      n < 40 && (await workspaces.getAttribute('aria-expanded')) !== 'true';
      n++
    ) {
      await page.mouse.wheel(0, -10);
      await page.waitForTimeout(16);
    }
    await page.waitForFunction(() => (window as any).__foldEnd, null, {
      polling: 'raf'
    });
    await page.mouse.wheel(0, -100);
    const list = sectionBody(page, 'workspaces');
    const [end, fromBottom, top, wheel] = await page.evaluate(() => {
      const w = window as any;
      return [
        w.__foldEnd,
        w.__fromBottom,
        w.__top,
        w.__wheels[w.__wheels.length - 1]
      ];
    });
    expect(fromBottom).toBeLessThanOrEqual(1);
    expect(top).toBeGreaterThan(0);
    await expect.poll(() => list.evaluate(n => n.scrollTop)).toBeLessThan(top);
    expect(wheel.cancelled).toBe(true);
    // inside the 250 ms the removed settle ignored
    expect(wheel.t - end).toBeLessThanOrEqual(200);
  } finally {
    await deleteWorkspaces(page, [current, ...many]);
  }
});

test('ACC-PANEL-311-HARMONICA-FOLD: with 30 workspaces and KERNELS open at scrollTop 0, one -100 px wheel event pins the WORKSPACES preview body to its bottom, and after the spring settles one -200 px event folds and leaves WORKSPACES open at its bottom', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hpreview');
  const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
  await Promise.all(many.map(id => putWorkspace(page, id)));
  await only(page, /\/api\/kernels(\?.*)?$/, () => false);
  await only(page, /\/api\/sessions(\?.*)?$/, () => false);
  try {
    await enterWorkspace(page, current);
    await expect(card(page, many[29])).toBeAttached();
    await expect(sectionCount(page, 'kernels')).toHaveText('(0)', UNDER_LOAD);
    await openSection(page, 'kernels');
    // one -100 px upward event pulls WORKSPACES 25 px: the body its first draw just
    // mounted pins to the list's bottom, the maximum scrollTop
    const preview = await page.evaluate(() => {
      const panel = document.querySelector('#jp-running-sessions')!;
      panel.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -100,
          bubbles: true,
          cancelable: true
        })
      );
      const b = panel.querySelector<HTMLElement>(
        '[data-section="workspaces"] > .jp-WorkspaceManager-sectionBody'
      );
      return (
        b && {
          scrollTop: b.scrollTop,
          scrollHeight: b.scrollHeight,
          clientHeight: b.clientHeight
        }
      );
    });
    expect(preview).toBeTruthy();
    expect(preview!.scrollHeight).toBeGreaterThan(preview!.clientHeight);
    expect(preview!.scrollTop).toBe(
      preview!.scrollHeight - preview!.clientHeight
    );
    // the spring settles, then one -200 px event reaches the give and folds
    await atRest(page);
    await page.evaluate(() => {
      document.querySelector('#jp-running-sessions')!.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -200,
          bubbles: true,
          cancelable: true
        })
      );
    });
    await atRest(page);
    expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
    const bottom = await sectionBody(page, 'workspaces').evaluate(
      n => n.scrollHeight - n.clientHeight - n.scrollTop
    );
    expect(bottom).toBeLessThanOrEqual(1);
  } finally {
    await deleteWorkspaces(page, [current, ...many]);
  }
});

test('ACC-PANEL-312-HARMONICA-CLICK: a click on a folded band opens it and folds WORKSPACES; a click on the open band leaves it open; Enter opens a focused band and Space leaves it open; ArrowDown to the last row of a 30-row list scrolls it into view', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hclick');
  const other = `${current}-other`;
  const tabs = Array.from({ length: 30 }, (_, i) => `editor:notes-${i}.md`);
  await putWorkspace(page, other, layout(tabs));
  try {
    await enterWorkspace(page, current);
    expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
    await sectionHeader(page, 'terminals').click();
    await expect(sectionHeader(page, 'terminals')).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    await expect(sectionHeader(page, 'workspaces')).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    await atRest(page);
    await sectionHeader(page, 'terminals').click();
    await page.waitForTimeout(500);
    expect(await expanded(page)).toEqual(['false', 'false', 'true', 'false']);
    await expect(sectionBody(page, 'terminals')).toHaveCount(1);

    await sectionHeader(page, 'kernels').focus();
    await page.keyboard.press('Enter');
    await expect(sectionHeader(page, 'kernels')).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    await atRest(page);
    await page.keyboard.press('Space');
    await page.waitForTimeout(500);
    expect(await expanded(page)).toEqual(['false', 'true', 'false', 'false']);

    // the open list keeps its native keyboard scrolling
    await openSection(page, 'workspaces');
    await openCard(page, other);
    const rows = card(page, other).locator(ROW);
    await expect(rows).toHaveCount(30);
    await rows.first().focus();
    for (let i = 1; i < 30; i++) {
      await page.keyboard.press('ArrowDown');
    }
    await expect(rows.last()).toBeFocused();
    const shown = await sectionBody(page, 'workspaces').evaluate(list => {
      const rows = list.querySelectorAll('.jp-WorkspaceManager-row');
      const last = rows[rows.length - 1].getBoundingClientRect();
      const box = list.getBoundingClientRect();
      return {
        scrolled: list.scrollTop,
        // its first line: a selected row grows by its detail lines
        inside: last.top >= box.top - 0.5 && last.top + 24 <= box.bottom + 0.5
      };
    });
    expect(shown.scrolled).toBeGreaterThan(0);
    expect(shown.inside).toBe(true);
  } finally {
    await deleteWorkspaces(page, [current, other]);
  }
});

test('ACC-PANEL-312-HARMONICA-CLICK: with 30 workspaces and the WORKSPACES list at scrollTop 200, a click on the TERMINALS band opens TERMINALS at once at its first row, with no fold', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hkeep');
  const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
  await Promise.all(many.map(id => putWorkspace(page, id)));
  try {
    await enterWorkspace(page, current);
    await expect(card(page, many[29])).toBeAttached();
    expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
    const list = sectionBody(page, 'workspaces');
    await list.evaluate(n => (n.scrollTop = 200));
    expect(await list.evaluate(n => n.scrollTop)).toBe(200);
    // the click opens TERMINALS in its own task: no 400 ms fold draws the WORKSPACES list
    const state = await page.evaluate(() => {
      const panel = document.querySelector('#jp-running-sessions')!;
      const header = panel.querySelector(
        '[data-section="terminals"] > .jp-WorkspaceManager-sectionHeader'
      )! as HTMLElement;
      header.click();
      return {
        expanded: header.getAttribute('aria-expanded'),
        workspaces:
          panel.querySelector(
            '[data-section="workspaces"] > .jp-WorkspaceManager-sectionBody'
          ) === null,
        terminals:
          panel.querySelector(
            '[data-section="terminals"] > .jp-WorkspaceManager-sectionBody'
          ) !== null,
        scroll: panel.querySelector<HTMLElement>(
          '[data-section="terminals"] > .jp-WorkspaceManager-sectionBody'
        )?.scrollTop
      };
    });
    expect(state.expanded).toBe('true');
    expect(state.workspaces).toBe(true);
    expect(state.terminals).toBe(true);
    expect(state.scroll).toBe(0);
    await atRest(page);
    expect(await expanded(page)).toEqual(['false', 'false', 'true', 'false']);
  } finally {
    await deleteWorkspaces(page, [current, ...many]);
  }
});

test('ACC-PANEL-339-HARMONICA-NOTCH: a uniform stream of 100 px mouse notches scrolled rows, then the notch at the list end pulls 25 px before any lift', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hnotch');
  const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
  await Promise.all(many.map(id => putWorkspace(page, id)));
  try {
    await enterWorkspace(page, current);
    await expect(card(page, many[29])).toBeAttached();
    // 100 px steps stamped 16 ms apart, dispatched synchronously until the first pull:
    // the earlier steps scrolled rows (the no-lift rule would refuse the pull), and the
    // first pull event - the same notch size - shrinks the open list by 25 px
    const state = await page.evaluate(() => {
      const panel = document.querySelector('#jp-running-sessions')!;
      const list = panel.querySelector(
        '[data-section="workspaces"] > .jp-WorkspaceManager-sectionBody'
      )!;
      const t0 = performance.now();
      const rest = list.getBoundingClientRect().height;
      let scrolled = 0;
      let shrink = 0;
      let steps = 0;
      for (; steps < 12; steps++) {
        const e = new WheelEvent('wheel', {
          deltaY: 100,
          bubbles: true,
          cancelable: true
        });
        Object.defineProperty(e, 'timeStamp', { value: t0 + 16 * steps });
        list.dispatchEvent(e);
        scrolled = list.scrollTop;
        shrink = rest - list.getBoundingClientRect().height;
        if (shrink > 0) {
          steps += 1;
          break;
        }
      }
      return { scrolled, shrink, steps };
    });
    expect(state.scrolled).toBeGreaterThan(0);
    expect(Math.abs(state.shrink - 25)).toBeLessThanOrEqual(0.5);
    expect(state.steps).toBeGreaterThanOrEqual(2);
    // the 160 ms spring returns the pull: WORKSPACES stays open
    await atRest(page);
    expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
  } finally {
    await deleteWorkspaces(page, [current, ...many]);
  }
});

test('ACC-PANEL-337-HARMONICA-GLIDE, ACC-PANEL-342-HARMONICA-FRAME: a fold and a glide leave no main-thread task over 50 ms', async ({
  page
}) => {
  test.setTimeout(180000);
  const current = fresh('hglide');
  const many = Array.from({ length: 60 }, (_, i) => `${current}-${i}`);
  await Promise.all(many.map(id => putWorkspace(page, id)));
  await only(page, /\/api\/kernels(\?.*)?$/, () => false);
  await only(page, /\/api\/sessions(\?.*)?$/, () => false);
  try {
    await enterWorkspace(page, current);
    await expect(card(page, many[59])).toBeAttached();
    await expect(sectionCount(page, 'kernels')).toHaveText('(0)', UNDER_LOAD);
    await openSection(page, 'kernels');
    // a long task is a main-thread task over 50 ms; the observer records each one from here on
    await page.evaluate(() => {
      const tasks: number[] = ((window as any).__longTasks = []);
      new PerformanceObserver(list =>
        list.getEntries().forEach(entry => tasks.push(entry.duration))
      ).observe({ type: 'longtask' });
    });
    // the fold: sixteen -10 px events every 16 ms pull WORKSPACES up to the 48 px
    // give, which folds the empty KERNELS list up; the pull drew the WORKSPACES list
    // from the first event, so the fold pins it to its last rows upward
    await page.locator(PANEL).hover();
    await sectionBody(page, 'kernels').evaluate(
      node =>
        new Promise<void>(done => {
          let k = 0;
          const timer = setInterval(() => {
            node.dispatchEvent(
              new WheelEvent('wheel', {
                deltaY: -10,
                bubbles: true,
                cancelable: true
              })
            );
            if (++k === 16) {
              clearInterval(timer);
              done();
            }
          }, 16);
        })
    );
    await expect(sectionHeader(page, 'kernels')).toHaveAttribute(
      'aria-expanded',
      'false',
      UNDER_LOAD
    );
    await expect(sectionHeader(page, 'workspaces')).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    // A quiet gap ends the swipe. One synchronous burst then sends a falling run of
    // upward events, the lift and the last falling step, stamped 16 ms apart: a round
    // trip between dispatches can push the lift past the reader's 50 ms hold rule and
    // the read past the glide's 50 ms coast stop. The lift is a deltaY 0 event after the
    // finger's steps; the step after it is the coast-out that starts the glide.
    await page.waitForTimeout(400);
    const list = sectionBody(page, 'workspaces');
    const bottom = await list.evaluate(n => n.scrollTop);
    const driven = await list.evaluate((node: HTMLElement) => {
      const t0 = performance.now();
      [-200, -120, -40, 0, -10].forEach((dy, n) => {
        const event = new WheelEvent('wheel', {
          deltaY: dy,
          cancelable: true,
          bubbles: true
        });
        Object.defineProperty(event, 'timeStamp', { value: t0 + 16 * n });
        node.dispatchEvent(event);
      });
      return node.scrollTop;
    });
    expect(driven).toBeLessThan(bottom);
    await page.waitForTimeout(2500);
    // the glide moved the rows on from where the driven events left them
    expect(await list.evaluate(n => n.scrollTop)).toBeLessThan(driven - 20);
    expect(await page.evaluate(() => (window as any).__longTasks)).toEqual([]);
  } finally {
    await deleteWorkspaces(page, [current, ...many]);
  }
});

test('ACC-PANEL-316-HARMONICA-FOCUS: a WORKSPACES row focused with the keyboard, then a wheel switch to KERNELS: the focus moves to the KERNELS band; the filter field focused, then a wheel switch back to WORKSPACES: the focus stays on the filter field', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hfocus');
  const other = `${current}-other`;
  await putWorkspace(
    page,
    other,
    layout(['editor:a.md', 'editor:b.md', 'editor:c.md'])
  );
  /** Where the focus is, for the failure message. */
  const focus = () =>
    page.evaluate(
      () =>
        `focus on ${document.activeElement?.tagName} ${document.activeElement?.className}`
    );
  try {
    await enterWorkspace(page, current);
    await openCard(page, other);
    const rows = card(page, other).locator(ROW);
    await expect(rows).toHaveCount(3);
    await rows.first().focus();
    await page.keyboard.press('ArrowDown');
    await expect(rows.nth(1)).toBeFocused();
    // the WORKSPACES list does not overflow, so it is at its end both ways: the 2nd 100 px event switches
    await wheelEvents(sectionBody(page, 'workspaces'), 2, 100);
    await expect(sectionHeader(page, 'kernels')).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    // the fold has removed the WORKSPACES list and the focused row with it
    await atRest(page);
    await expect(sectionHeader(page, 'kernels'), await focus()).toBeFocused();

    const input = page.locator(`${PANEL} .jp-WorkspaceManager-filterInput`);
    await headerButton(page, 'Filter').click();
    await expect(input).toBeFocused();
    // no settle follows the fold, which left the KERNELS list at its top; it does not
    // overflow either: the 2nd 100 px event switches
    await wheelEvents(sectionBody(page, 'kernels'), 2, -100);
    await expect(sectionHeader(page, 'workspaces')).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    await atRest(page);
    await expect(input, await focus()).toBeFocused();
  } finally {
    await deleteWorkspaces(page, [current, other]);
  }
});

test('ACC-PANEL-314-HARMONICA-SEPARATOR: with each section open in turn every folded section draws one 1 px --jp-layout-color3 line under its band, LANGUAGE SERVERS included at the panel bottom, and the open one none; the sections touch; the WORKSPACES top line shows without the filter field and not with it; the title band keeps its --jp-border-color2 rule; in Light, Dark and Steel', async ({
  page
}) => {
  test.setTimeout(240000);
  const current = fresh('hsep');
  try {
    await enterWorkspace(page, current);
    for (const [theme] of THEMES) {
      await page.theme.setTheme(theme);
      await page.mouse.move(0, 0);
      const line = [
        'solid',
        '1px',
        await token(page, 'borderBottomColor', 'var(--jp-layout-color3)')
      ];
      const title = [
        'solid',
        '1px',
        await token(page, 'borderBottomColor', 'var(--jp-border-color2)')
      ];
      for (const filtering of [false, true]) {
        if (filtering) {
          await headerButton(page, 'Filter').click();
        }
        await expect(
          page.locator(`${PANEL} .jp-WorkspaceManager-filter`)
        ).toHaveCount(filtering ? 1 : 0);
        for (const open of SECTIONS) {
          await openSection(page, open);
          const drawn = await page.locator(PANEL).evaluate(panel => {
            const rule = (s: CSSStyleDeclaration, side: 'Top' | 'Bottom') => [
              s[`border${side}Style`],
              s[`border${side}Width`],
              s[`border${side}Color`]
            ];
            return {
              panelBottom: panel.getBoundingClientRect().bottom,
              title: rule(
                getComputedStyle(
                  panel.querySelector('.jp-WorkspaceManager-header')!
                ),
                'Bottom'
              ),
              sections: Array.from(
                panel.querySelectorAll<HTMLElement>(
                  '.jp-WorkspaceManager-section'
                )
              ).map(section => {
                const s = getComputedStyle(section);
                const r = section.getBoundingClientRect();
                return {
                  name: section.dataset.section,
                  top: r.top,
                  bottom: r.bottom,
                  topRule: rule(s, 'Top'),
                  bottomRule: rule(s, 'Bottom')
                };
              })
            };
          });
          const state = `${theme}, ${open} open, filter ${filtering}`;
          expect.soft(drawn.title, `${state}: title band`).toEqual(title);
          const [workspaces] = drawn.sections;
          expect
            .soft(
              filtering ? workspaces.topRule.slice(0, 2) : workspaces.topRule,
              `${state}: WORKSPACES top`
            )
            .toEqual(filtering ? ['none', '0px'] : line);
          drawn.sections.forEach((section, i) => {
            expect
              .soft(
                section.name === open
                  ? section.bottomRule.slice(0, 2)
                  : section.bottomRule,
                `${state}: ${section.name} bottom`
              )
              .toEqual(section.name === open ? ['none', '0px'] : line);
            if (i > 0) {
              expect
                .soft(section.topRule[1], `${state}: ${section.name} top`)
                .toBe('0px');
              expect
                .soft(
                  Math.abs(section.top - drawn.sections[i - 1].bottom),
                  `${state}: ${drawn.sections[i - 1].name} to ${section.name}`
                )
                .toBeLessThanOrEqual(0.5);
            }
          });
          expect
            .soft(
              Math.abs(
                drawn.panelBottom - drawn.sections[SECTIONS.length - 1].bottom
              ),
              `${state}: LANGUAGE SERVERS to the panel bottom`
            )
            .toBeLessThanOrEqual(0.5);
        }
        if (filtering) {
          await headerButton(page, 'Filter').click();
        }
      }
    }
  } finally {
    await deleteWorkspaces(page, [current]);
  }
});

test('ACC-FILTER-315-HARMONICA-FILTER: typing in the filter field while KERNELS is open switches the panel to WORKSPACES with the matching cards in view; clearing the filter leaves the open TERMINALS open', async ({
  page
}) => {
  const current = fresh('hfilter');
  const [a, b, c] = [
    `${current}-kiwi-a`,
    `${current}-kiwi-b`,
    `${current}-plum`
  ];
  await Promise.all([a, b, c].map(id => putWorkspace(page, id)));
  try {
    await enterWorkspace(page, current);
    await expect(card(page, c)).toBeAttached();
    await openSection(page, 'kernels');
    await headerButton(page, 'Filter').click();
    const field = page.locator(`${PANEL} .jp-WorkspaceManager-filterInput`);
    await expect(field).toBeFocused();
    // the filter field alone switches nothing
    expect(await expanded(page)).toEqual(['false', 'true', 'false', 'false']);
    await field.fill('kiwi');
    await expect(sectionHeader(page, 'workspaces')).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
    await expect(card(page, a)).toBeInViewport();
    await expect(card(page, b)).toBeInViewport();
    await expect(card(page, c)).toHaveCount(0);

    await openSection(page, 'terminals');
    await page.locator(`${PANEL} button[aria-label="Clear filter"]`).click();
    await expect(field).toHaveValue('');
    await page.waitForTimeout(500);
    expect(await expanded(page)).toEqual(['false', 'false', 'true', 'false']);
  } finally {
    await deleteWorkspaces(page, [current, a, b, c]);
  }
});

test('ACC-PANEL-146-NEW-STAY: with KERNELS open, the + click opens the dialog and folds nothing; after Create the panel switches to WORKSPACES, the window stays and the new card is open and in view', async ({
  page
}) => {
  test.setTimeout(120000);
  const current = fresh('hstay');
  const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
  const created = `${current}-new`;
  await Promise.all(many.map(id => putWorkspace(page, id)));
  try {
    await enterWorkspace(page, current);
    await expect(card(page, many[29])).toBeAttached();
    await openSection(page, 'kernels');
    const url = page.url();
    await newButton(page).click();
    await expect(dialog(page).locator('.jp-Dialog-header')).toHaveText(
      'New workspace'
    );
    expect(await expanded(page)).toEqual(['false', 'true', 'false', 'false']);
    await dialog(page).locator('input').fill(created);
    await dialog(page).locator('input').press('Enter');
    await expect(dialog(page)).toHaveCount(0);
    await expect(sectionHeader(page, 'workspaces')).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    await expect(triangle(page, created)).toHaveAttribute(
      'aria-expanded',
      'true',
      UNDER_LOAD
    );
    await expect(card(page, created)).toBeInViewport();
    expect(page.url()).toBe(url);
  } finally {
    await deleteWorkspaces(page, [current, created, ...many]);
  }
});

test.describe('in a 520 px window', () => {
  test.use({
    kernels: null,
    sessions: null,
    viewport: { width: 1024, height: 520 }
  });

  test("ACC-PANEL-313-HARMONICA-EDGE: the open list reserves no strip; a row's time ends 10 px inside its row's right edge and a card header's eye 6 px inside the header's right edge, with and without a scrollbar, and the row content and the header's eye and age move left by the scrollbar's width when the list draws one; a row's fill reaches the panel edge without one and the scrollbar with one", async ({
    page
  }) => {
    test.setTimeout(300000);
    const current = fresh('hedge');
    const terminals: string[] = [];
    let listed = 0;
    let shown = 1;
    const others = Array.from({ length: 20 }, (_, i) => `${current}-${i}`);
    try {
      for (let i = 0; i < 3; i++) {
        terminals.push(await startTerminal(page));
      }
      listed = 3;
      await only(page, TERMINALS, t =>
        terminals.slice(0, listed).includes(t.name)
      );
      // the current workspace and the first shown - 1 of the others
      await onlyWorkspaces(
        page,
        id => id === current || others.slice(0, shown - 1).includes(id)
      );
      await gotoWorkspace(page, current);
      await openPanel(page);
      await refresh(page);

      // a list's scrollbar, the rows' right edges, times and content widths
      const measure = (name: string) =>
        sectionBody(page, name).evaluate(list => {
          const panel = list.closest('#jp-running-sessions')!;
          const right = (e: Element) => e.getBoundingClientRect().right;
          const rows: Record<string, number[]> = {};
          for (const r of Array.from(
            list.querySelectorAll<HTMLElement>(
              ':scope > .jp-WorkspaceManager-row'
            )
          )) {
            const s = getComputedStyle(r);
            rows[r.dataset.rowKey!] = [
              right(r.querySelector('.jp-WorkspaceManager-age')!),
              r.clientWidth -
                parseFloat(s.paddingLeft) -
                parseFloat(s.paddingRight),
              right(r)
            ];
          }
          const header = panel.querySelector(
            '.jp-WorkspaceManager-card.jp-mod-current .jp-WorkspaceManager-cardHeader'
          );
          const eye =
            header &&
            header.querySelector<HTMLElement>(
              '.jp-WorkspaceManager-cardActions button'
            );
          return {
            bar: (list as HTMLElement).offsetWidth - list.clientWidth,
            gutter: getComputedStyle(list).scrollbarGutter,
            panelRight: right(panel),
            clientRight:
              list.getBoundingClientRect().left +
              list.clientLeft +
              list.clientWidth,
            rows,
            headerRight: header && right(header),
            eye: eye && right(eye),
            eyeLeft: eye && eye.getBoundingClientRect().left,
            age:
              header && right(header.querySelector('.jp-WorkspaceManager-age')!)
          };
        });
      const hovered = async (name: string) => {
        const row = sectionBody(page, name).locator(ROW).first();
        await row.hover();
        return row.evaluate(r => [
          getComputedStyle(r).backgroundColor,
          r.getBoundingClientRect().right
        ]);
      };

      // TERMINALS with 3 rows draws no scrollbar: each time ends 10 px inside its row,
      // and the fill reaches the panel edge
      await openSection(page, 'terminals');
      await expect(sectionBody(page, 'terminals').locator(ROW)).toHaveCount(3);
      const fit = await measure('terminals');
      expect(fit.bar).toBe(0);
      expect(fit.gutter).toBe('auto');
      for (const key of Object.keys(fit.rows)) {
        expect
          .soft(
            Math.abs(fit.rows[key][2] - fit.rows[key][0] - 10),
            `${key} time inset without a scrollbar`
          )
          .toBeLessThanOrEqual(0.5);
      }
      const [fill, edge] = await hovered('terminals');
      expect(fill).not.toBe('rgba(0, 0, 0, 0)');
      expect(Math.abs((edge as number) - fit.panelRight)).toBeLessThanOrEqual(
        0.5
      );

      // terminals until the list overflows: it draws a scrollbar
      while (terminals.length < 40) {
        for (let i = 0; i < 4; i++) {
          terminals.push(await startTerminal(page));
        }
        listed = terminals.length;
        await refresh(page);
        await expect(sectionCount(page, 'terminals')).toHaveText(
          `(${listed})`,
          UNDER_LOAD
        );
        if ((await measure('terminals')).bar > 0) {
          break;
        }
      }
      const over = await measure('terminals');
      expect(over.bar).toBeGreaterThan(0);
      for (const key of Object.keys(fit.rows)) {
        const [time, width] = fit.rows[key];
        const [overTime, overWidth, overRowRight] = over.rows[key];
        expect
          .soft(
            Math.abs(overRowRight - overTime - 10),
            `${key} time inset with a scrollbar`
          )
          .toBeLessThanOrEqual(0.5);
        expect
          .soft(
            Math.abs(time - overTime - over.bar),
            `${key} time moved left by the scrollbar's width`
          )
          .toBeLessThanOrEqual(0.5);
        expect
          .soft(
            Math.abs(width - overWidth - over.bar),
            `${key} content width shrank by the scrollbar's width`
          )
          .toBeLessThanOrEqual(0.5);
      }
      const [overFill, overEdge] = await hovered('terminals');
      expect(overFill).not.toBe('rgba(0, 0, 0, 0)');
      expect(
        Math.abs((overEdge as number) - over.clientRight)
      ).toBeLessThanOrEqual(0.5);

      // the card header's eye ends 6 px inside the header edge and the age keeps its 6 px
      // flex gap to it; a WORKSPACES scrollbar moves both left by its width
      await openSection(page, 'workspaces');
      const card1 = await measure('workspaces');
      expect(card1.bar).toBe(0);
      expect(card1.eye).not.toBeNull();
      expect
        .soft(
          Math.abs(card1.headerRight! - card1.eye! - 6),
          'the eye inset from the card header edge without a scrollbar'
        )
        .toBeLessThanOrEqual(0.5);
      expect
        .soft(
          Math.abs(card1.eyeLeft! - card1.age! - 6),
          `the age's flex gap to the eye control without a scrollbar, measured ${card1.eyeLeft! - card1.age!}`
        )
        .toBeLessThanOrEqual(0.5);
      await Promise.all(others.map(id => putWorkspace(page, id)));
      shown = others.length + 1;
      await refresh(page);
      await expect(sectionCount(page, 'workspaces')).toHaveText(
        `(${shown})`,
        UNDER_LOAD
      );
      const cards = await measure('workspaces');
      expect(cards.bar).toBeGreaterThan(0);
      expect
        .soft(
          Math.abs(cards.headerRight! - cards.eye! - 6),
          'the eye inset from the card header edge with a scrollbar'
        )
        .toBeLessThanOrEqual(0.5);
      expect
        .soft(
          Math.abs(cards.eyeLeft! - cards.age! - 6),
          `the age's flex gap to the eye control with a scrollbar, measured ${cards.eyeLeft! - cards.age!}`
        )
        .toBeLessThanOrEqual(0.5);
      expect
        .soft(
          Math.abs(card1.eye! - cards.eye! - cards.bar),
          "the eye moved left by the scrollbar's width"
        )
        .toBeLessThanOrEqual(0.5);
      expect
        .soft(
          Math.abs(card1.age! - cards.age! - cards.bar),
          "the age moved left by the scrollbar's width"
        )
        .toBeLessThanOrEqual(0.5);
    } finally {
      await Promise.all(
        terminals.map(t => page.request.delete(`/api/terminals/${t}`))
      );
      await deleteWorkspaces(page, [current, ...others]);
    }
  });

  test('HARMONICA-RENDER ACC-PANEL-307-HARMONICA-LAYOUT, ACC-PANEL-310-HARMONICA-PULL, ACC-PANEL-313-HARMONICA-EDGE: screenshots in Light, Dark and Steel of WORKSPACES open with several cards, KERNELS open between the bands at the top and the bottom edge, the pull preview at 24 px and a list that draws a scrollbar', async ({
    page
  }, testInfo) => {
    test.setTimeout(300000);
    const shots = process.env.WM_SHOTS_DIR ?? testInfo.outputDir;
    const current = fresh('hrender');
    const others = Array.from({ length: 14 }, (_, i) => `${current}-${i}`);
    let shown = 4;
    const kernels = await startKernels(page, 2);
    const terminal = await startTerminal(page);
    await only(page, TERMINALS, t => t.name === terminal);
    await Promise.all(
      others.map((id, i) =>
        putWorkspace(
          page,
          id,
          layout([
            ...(i === 0 ? [`terminal:${terminal}`] : []),
            ...Array.from(
              { length: (i % 3) + 1 },
              (_, j) => `editor:${id}-${j}.md`
            )
          ])
        )
      )
    );
    try {
      // the current workspace and the first shown - 1 of the others
      await onlyWorkspaces(
        page,
        id => id === current || others.slice(0, shown - 1).includes(id)
      );
      await gotoWorkspace(page, current);
      await openPanel(page);
      await Promise.all(
        others
          .slice(0, 3)
          .map((id, i) =>
            patchMeta(page, id, { colour: ['rose', 'mint', 'sky'][i] })
          )
      );
      await refresh(page);
      await expect(sectionCount(page, 'workspaces')).toHaveText('(4)');
      await expect(sectionCount(page, 'kernels')).toHaveText('(2)', UNDER_LOAD);
      await openCard(page, others[0]);
      await openCard(page, others[2]);
      for (const [theme, tag] of THEMES) {
        await page.theme.setTheme(theme);
        const shot = (name: string) =>
          page.locator(PANEL).screenshot({
            path: path.join(shots, `harmonica-${name}-${tag}.png`)
          });

        // WORKSPACES open with several cards
        shown = 4;
        await refresh(page);
        await openSection(page, 'workspaces');
        await expect(
          page.locator(`${PANEL} .jp-WorkspaceManager-card[data-workspace]`)
        ).toHaveCount(4);
        await page.mouse.move(0, 0);
        await shot('workspaces');

        // KERNELS open: WORKSPACES at the top, TERMINALS and LANGUAGE SERVERS at the bottom edge
        await openSection(page, 'kernels');
        const drawn = await column(page);
        expect(Math.abs(drawn.sections[0].top - drawn.top)).toBeLessThanOrEqual(
          0.5
        );
        expect(
          Math.abs(drawn.sections[3].bottom - drawn.panelBottom)
        ).toBeLessThanOrEqual(0.5);
        await shot('kernels');

        // a list that draws a scrollbar
        await openSection(page, 'workspaces');
        shown = others.length + 1;
        await refresh(page);
        await expect(sectionCount(page, 'workspaces')).toHaveText(`(${shown})`);
        const bar = await sectionBody(page, 'workspaces').evaluate(
          n => (n as HTMLElement).offsetWidth - n.clientWidth
        );
        expect(bar).toBeGreaterThan(0);
        await page.mouse.move(0, 0);
        await shot('scrollbar');

        // the pull preview at 24 px, on this list that overflows: eight 10 px wheel events at the
        // last entry, then one every 100 ms until 300 ms; 11 events stay short of the 48 px give
        // length, so nothing switches, and no spring starts before 460 ms
        const pull = await page.locator(PANEL).evaluate(panel => {
          const list = panel.querySelector<HTMLElement>(
            '[data-section="workspaces"] > .jp-WorkspaceManager-sectionBody'
          )!;
          list.scrollTop = list.scrollHeight;
          const wheel = () =>
            list.dispatchEvent(
              new WheelEvent('wheel', {
                deltaY: 10,
                bubbles: true,
                cancelable: true
              })
            );
          for (let i = 0; i < 8; i++) {
            wheel();
          }
          let n = 0;
          const timer = setInterval(() => {
            wheel();
            if (++n === 3) {
              clearInterval(timer);
            }
          }, 100);
          return panel
            .querySelector(
              '[data-section="kernels"] > .jp-WorkspaceManager-sectionBody'
            )!
            .getBoundingClientRect().height;
        });
        expect(pull).toBe(24);
        await shot('pull');
        await page.waitForTimeout(1200);
        await atRest(page);
        expect(await expanded(page)).toEqual([
          'true',
          'false',
          'false',
          'false'
        ]);
      }
    } finally {
      await Promise.all([
        ...kernels.map(id => page.request.delete(`/api/kernels/${id}`)),
        page.request.delete(`/api/terminals/${terminal}`)
      ]);
      await deleteWorkspaces(page, [current, ...others]);
    }
  });
});

test.describe('in a 140 px window', () => {
  test.use({
    kernels: null,
    sessions: null,
    viewport: { width: 1024, height: 140 }
  });

  test('ACC-PANEL-341-HARMONICA-SHORT: a panel whose filter field leaves the bands no room marks the list column jp-mod-short, keeps every band and the open list at its natural height, handles no wheel and scrolls the column natively', async ({
    page
  }) => {
    test.setTimeout(120000);
    const current = fresh('hshort');
    const many = Array.from({ length: 30 }, (_, i) => `${current}-${i}`);
    await Promise.all(many.map(id => putWorkspace(page, id)));
    try {
      await enterWorkspace(page, current);
      await expect(card(page, many[29])).toBeAttached();
      // at the window's floor the bands leave 28 px; the 36 px filter field takes it past zero
      await headerButton(page, 'Filter').click();
      const column = page.locator(`${PANEL} .jp-WorkspaceManager-list`);
      await expect(column).toHaveClass(/jp-mod-short/);
      // no band is hidden, and the open section keeps its natural height, the rows shown
      for (const name of SECTIONS) {
        await expect(sectionHeader(page, name)).toBeVisible();
      }
      const body = sectionBody(page, 'workspaces');
      expect(
        await body.evaluate(n => n.getBoundingClientRect().height)
      ).toBeGreaterThan(200);
      expect(await expanded(page)).toEqual(['true', 'false', 'false', 'false']);
      // the wheel is not handled: the browser scrolls the column, not the open list
      await page.evaluate(() => {
        (window as any).__cancelled = [];
        window.addEventListener('wheel', e =>
          (window as any).__cancelled.push(e.defaultPrevented)
        );
      });
      await column.hover();
      await page.mouse.wheel(0, 100);
      await expect
        .poll(() => page.evaluate(() => (window as any).__cancelled.length))
        .toBe(1);
      expect(await page.evaluate(() => (window as any).__cancelled)).toEqual([
        false
      ]);
      // the native scroll animates over its first frames
      await expect
        .poll(() => column.evaluate(n => n.scrollTop))
        .toBeGreaterThan(0);
      expect(await body.evaluate(n => n.scrollTop)).toBe(0);
    } finally {
      await deleteWorkspaces(page, [current, ...many]);
    }
  });
});
