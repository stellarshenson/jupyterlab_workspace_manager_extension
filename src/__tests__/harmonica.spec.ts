import {
  GIVE_PX,
  Harmonica,
  type IClock,
  type IHarmonicaView
} from '../panel/harmonica';

/** A clock whose time moves only when the test moves it; frames run only on frame(). */
function fakeClock() {
  let now = 0;
  let id = 0;
  const timers = new Map<number, { at: number; f: () => void }>();
  const frames = new Map<number, () => void>();
  const clock: IClock = {
    now: () => now,
    setTimeout: (f, ms) => {
      timers.set(++id, { at: now + ms, f });
      return id;
    },
    clearTimeout: i => void timers.delete(i),
    requestFrame: f => {
      frames.set(++id, f);
      return id;
    },
    cancelFrame: i => void frames.delete(i)
  };
  return {
    clock,
    /** Move the time to `t`, running every timer due on the way at its own time. */
    to(t: number) {
      for (;;) {
        const due = [...timers]
          .filter(([, x]) => x.at <= t)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) {
          break;
        }
        timers.delete(due[0]);
        now = due[1].at;
        due[1].f();
      }
      now = t;
    },
    /** Move the time to `t` and run the frames requested so far. */
    frame(t: number) {
      this.to(t);
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach(f => f());
    },
    /** How many frames are requested and neither run nor cancelled. */
    pending() {
      return frames.size;
    }
  };
}

const SPAN = 400;

/** Four lists of `rows` px of rows under a panel whose open list has `free` px; a scroll is clamped to the drawn height, and the rows are never less than it, as in a browser. */
function fakeView(
  rows: number[],
  open: number,
  now: () => number,
  free: number
) {
  const top = rows.map(() => 0);
  const view = {
    open,
    drawn: null as Record<number, number> | null,
    draws: 0,
    /** the time the lists returned to rest */
    restAt: NaN,
    height: (i: number) =>
      view.drawn ? (view.drawn[i] ?? 0) : i === view.open ? free : 0,
    freeSpace: () => free,
    rowHeights: () => rows,
    scrollTop: (i: number) => top[i],
    scrollHeight: (i: number) => Math.max(rows[i], view.height(i)),
    scroll: (i: number, t: number) => {
      top[i] = Math.max(0, Math.min(t, rows[i] - view.height(i)));
    },
    draw: (o: number, h: Record<number, number> | null) => {
      view.open = o;
      view.drawn = h;
      view.draws += 1;
      if (!h) {
        view.restAt = now();
      }
    }
  };
  return { view, top };
}

/** A harmonica on four lists of `rows` px with section `open` open, its list at `scrollTop`, under a free space of `free` px. */
function setUp(rows: number[], open: number, scrollTop = 0, free = SPAN) {
  const time = fakeClock();
  const { view, top } = fakeView(rows, open, time.clock.now, free);
  top[open] = scrollTop;
  const h = new Harmonica(
    view as IHarmonicaView,
    rows.length,
    open,
    time.clock
  );
  h.layout(
    rows.map((_, i) => (i === open ? free : 0)),
    open
  );
  view.draws = 0;
  /** One wheel event of `dy` px at time `t`; returns whether it is cancelled. */
  const wheel = (t: number, dy: number, deltaMode = 0) => {
    time.to(t);
    return h.wheel({ timeStamp: t, deltaY: dy, deltaX: 0, deltaMode });
  };
  return { h, view, top, time, wheel };
}

const LONG = [1000, 1000, 1000, 1000];
/** the scrollTop of a 1000 px list at its last entry */
const END = 1000 - SPAN;

/** `n` wheel events of `dy` px, `every` ms apart from `from`, each after a frame; returns the time of the last. */
function events(
  s: ReturnType<typeof setUp>,
  from: number,
  n: number,
  dy: number,
  every = 16
): number {
  for (let k = 0; k < n; k++) {
    s.time.frame(from + k * every);
    s.h.wheel({
      timeStamp: from + k * every,
      deltaY: dy,
      deltaX: 0,
      deltaMode: 0
    });
  }
  return from + (n - 1) * every;
}

/** Two 100 px notches 40 ms apart fold section 0 into 1; notches 150 ms apart keep the swipe alive through the fold, which ends at 440. */
function foldWithNotches(s: ReturnType<typeof setUp>): void {
  s.wheel(0, 100);
  s.wheel(40, 100);
  expect(s.h.folding).toBe(true);
  s.wheel(190, 100);
  s.wheel(340, 100);
  s.time.frame(440);
  expect([s.h.open, s.h.folding]).toEqual([1, false]);
}

describe('harmonica', () => {
  it('ACC-PANEL-308-HARMONICA-WHEEL: under a view that rounds every scrollTop write to a whole pixel, 10 wheel events of 0.4 px move the open list from 100 to 104, and 10 of -0.4 px move it back to 100; a deltaY 0 and deltaX 0 event after steps reaches the reader and is not cancelled, and the event after it glides instead of scrolling', () => {
    const s = setUp(LONG, 0, 100);
    const scroll = s.view.scroll;
    s.view.scroll = (i, t) => scroll(i, Math.round(t));
    for (let n = 0; n < 10; n++) {
      s.wheel(n * 16, 0.4);
    }
    expect(s.top[0]).toBe(104);
    for (let n = 10; n < 20; n++) {
      s.wheel(n * 16, -0.4);
    }
    expect(s.top[0]).toBe(100);

    // steps, then a lift, then a coast-out event: the lift is read and not
    // cancelled; the first let-go event after it is cancelled, moves nothing
    // itself, and starts the glide
    const g = setUp([2000, 1000, 1000, 1000], 0, 0);
    g.wheel(0, 40);
    g.wheel(16, 30);
    g.wheel(32, 20);
    expect(g.top[0]).toBe(90);
    expect(g.wheel(48, 0)).toBe(false);
    expect(g.top[0]).toBe(90);
    expect(g.wheel(64, 10)).toBe(true);
    expect(g.top[0]).toBe(90);
    g.time.frame(80);
    expect(g.top[0]).toBeGreaterThan(90);
  });

  it('ACC-PANEL-309-HARMONICA-SWITCH: at the last entry of a list that overflows, 8 px events every 16 ms or every 100 ms do not switch on events 1 to 15 and the 16th starts the fold; a pull, a 300 ms pause in which the spring draws it back, then a new swipe needs its own 16 events; a list scrolled onto its last entry pulls on the next swipe; upward at scrollTop 0 the first event pulls; LANGUAGE SERVERS never switches down, WORKSPACES never up; the boundary reads the base height while a pull draws the list shorter', () => {
    // a steady stream at the end gives on its 16th event, whatever the pace under 160 ms
    for (const every of [16, 100]) {
      const s = setUp(LONG, 0, END);
      for (let n = 1; n <= 16; n++) {
        events(s, (n - 1) * every, 1, 8);
        expect([s.h.open, s.h.folding]).toEqual(
          n < 16 ? [0, false] : [0, true]
        );
      }
    }

    // a pull, a 300 ms pause in which the spring draws it back, then a new swipe
    const paused = setUp(LONG, 0, END);
    const quiet = events(paused, 0, 5, 10);
    for (let t = quiet + 16; t <= quiet + 300; t += 16) {
      paused.time.frame(t);
    }
    expect(paused.view.drawn).toBeNull();
    for (let n = 1; n <= 16; n++) {
      paused.wheel(quiet + 300 + 16 * n, 10);
      expect([paused.h.open, paused.h.folding]).toEqual(
        n < 16 ? [0, false] : [0, true]
      );
    }

    // a list scrolled onto its last entry by a wheel event: the next swipe's
    // first event pulls
    const onto = setUp(LONG, 0, END - 50);
    onto.wheel(0, 100);
    expect(onto.top[0]).toBe(END);
    onto.wheel(220, 100);
    expect(onto.h.open).toBe(0);
    expect(onto.view.drawn).toEqual({ 0: SPAN - 25, 1: 25 });

    // upward at the first entry
    const up = setUp(LONG, 2, 0);
    for (let n = 1; n <= 16; n++) {
      events(up, (n - 1) * 16, 1, -8);
      expect([up.h.open, up.h.folding]).toEqual(
        n < 16 ? [2, false] : [2, true]
      );
    }

    // LANGUAGE SERVERS never switches down, WORKSPACES never up, and neither pulls
    const last = setUp(LONG, 3, END);
    const first = setUp(LONG, 0, 0);
    for (const t of [0, 100, 200, 300, 400, 500, 600, 1000]) {
      last.wheel(t, 100);
      first.wheel(t, -100);
    }
    expect([last.h.open, first.h.open]).toEqual([3, 0]);
    expect([last.view.draws, first.view.draws]).toEqual([0, 0]);

    // the pull draws the list shorter; the boundary test still reads the base
    // height, so the list does not scroll and the 16th event switches
    const pulled = setUp(LONG, 0, END);
    for (let n = 0; n < 15; n++) {
      pulled.wheel(n * 100, 10);
      expect(pulled.view.height(0)).toBeLessThan(SPAN);
      expect(pulled.top[0]).toBe(END);
    }
    expect(pulled.h.open).toBe(0);
    pulled.wheel(1500, 10);
    expect(pulled.h.folding).toBe(true);
  });

  const pullSteps = () => {
    const s = setUp(LONG, 0, END);
    const pulls: number[] = [];
    for (let n = 0; n < 14; n++) {
      s.wheel(n * 50, 10);
      pulls.push(s.view.drawn![1]);
    }
    const last = 13 * 50;
    // idle 159 ms: the pull holds
    s.time.to(last + 159);
    const held = s.view.drawn![1];
    // the spring from 160 ms idle, frames every 16 ms
    const start = last + 160;
    const spring: [number, number][] = [];
    for (let t = start + 16; s.view.drawn; t += 16) {
      s.time.frame(t);
      if (s.view.drawn) {
        spring.push([(t - start) / 1000, s.view.drawn[1]]);
      }
    }
    return {
      pulls,
      held,
      spring,
      restAfter: s.view.restAt - start,
      tops: [s.top[0], s.top[1]]
    };
  };

  it('ACC-PANEL-310-HARMONICA-PULL: each 10 px event at the end eases the neighbour in 3 px, 14 events up to 42 px with no switch; 160 ms idle starts the spring exp(-8t) cos(19t), the pull drawn as 0 in its negative half and never taller than its base, settled under 260 ms; a 10 px wheel event during the spring draws the pull on screen plus 3 px; no scroll position moves; prefers-reduced-motion changes nothing; the give length is 48 px from a base height of 88 px or more and half the base height below it, never under 3 px: 30 px at 60 px, 43 px at 87 px, 3 px at 7 px and at 5 px; an empty KERNELS list open draws 3 up to 48 px either way and gives on the 16th event', () => {
    const run = pullSteps();
    expect(run.pulls).toEqual([
      3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39, 42
    ]);
    expect(run.held).toBe(42);
    expect(run.spring.length).toBeGreaterThan(10);
    let belowZero = false;
    for (const [t, pull] of run.spring) {
      const value = 42 * Math.exp(-8 * t) * Math.cos(19 * t);
      if (value < 0) {
        belowZero = true;
      }
      expect(pull).toBeCloseTo(Math.max(0, value), 6);
    }
    // the spring passes its first zero and draws the pull as 0 there
    expect(belowZero).toBe(true);
    expect(run.spring.some(([t]) => t > Math.PI / 38)).toBe(true);
    expect(run.restAfter).toBeLessThanOrEqual(260);
    expect(run.tops).toEqual([END, 0]);

    // the same steps while the browser asks for reduced motion
    const matchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('reduce'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    })) as any;
    try {
      expect(
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ).toBe(true);
      expect(pullSteps()).toEqual(run);
    } finally {
      window.matchMedia = matchMedia;
    }

    // a wheel event during the spring stretches the pull on screen
    const during = setUp(LONG, 0, END);
    const quiet = events(during, 0, 5, 10, 50);
    for (let t = quiet + 176; t <= quiet + 224; t += 16) {
      during.time.frame(t);
    }
    const shown = during.view.drawn![1];
    expect(shown).toBeLessThan(15);
    during.wheel(quiet + 224, 10);
    expect(during.view.drawn![1]).toBe(shown + 3);

    // the give length; the give draws it on the fold's first frame
    for (const [free, give] of [
      [60, 30],
      [88, 48],
      [87, 43],
      [7, 3],
      [5, 3]
    ]) {
      const s = setUp(LONG, 0, 1000 - free, free);
      const pulls: number[] = [];
      for (let n = 0; n < 20 && !s.h.folding; n++) {
        s.wheel(n * 16, 10);
        pulls.push(s.view.drawn![1]);
      }
      const steps = Math.ceil(give / 3);
      expect(pulls).toEqual(
        Array.from({ length: steps }, (_, k) => Math.min(give, 3 * (k + 1)))
      );
      expect([s.h.open, s.h.folding]).toEqual([0, true]);
    }

    // an empty KERNELS list is at its end both ways
    for (const dir of [1, -1]) {
      const s = setUp([1000, 0, 1000, 1000], 1, 0);
      const pulls: number[] = [];
      for (let n = 0; n < 16; n++) {
        s.wheel(n * 16, 8 * dir);
        pulls.push(s.view.drawn![1 + dir]);
      }
      expect(pulls).toEqual([
        3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39, 42, 45, 48
      ]);
      expect([s.h.open, s.h.folding]).toEqual([1, true]);
    }
  });

  it('ACC-PANEL-309-HARMONICA-SWITCH, ACC-PANEL-310-HARMONICA-PULL: each event at the end stretches the pull by max(3 px, a quarter of its scroll distance): one 6 px event draws 3 px, one 100 px notch 25 px downward and upward; of 100 px notches 40 ms or 100 ms apart the 1st does not switch and the 2nd starts the fold, and so does the 2nd notch of strokes of two notches 40 ms apart with a 250 ms reposition; lone 100 px notches 250 ms apart do not switch in 40 notches; at a base height of 60 px the 2nd 100 px notch gives', () => {
    const small = setUp(LONG, 0, END);
    small.wheel(0, 6);
    expect(small.view.drawn).toEqual({ 0: SPAN - 3, 1: 3 });
    const notch = setUp(LONG, 0, END);
    notch.wheel(0, 100);
    expect(notch.view.drawn).toEqual({ 0: SPAN - 25, 1: 25 });
    const up = setUp(LONG, 2, 0);
    up.wheel(0, -100);
    expect(up.view.drawn).toEqual({ 2: SPAN - 25, 1: 25 });

    /** 100 px notches at `times` from the last entry under a base height of `free` px; the number of the notch that starts the fold, 0 for none. */
    const switchedOn = (times: number[], free = SPAN) => {
      const s = setUp(LONG, 0, 1000 - free, free);
      for (let n = 0; n < times.length; n++) {
        s.time.frame(times[n]);
        s.h.wheel({
          timeStamp: times[n],
          deltaY: 100,
          deltaX: 0,
          deltaMode: 0
        });
        if (s.h.folding) {
          return n + 1;
        }
      }
      return 0;
    };
    expect(switchedOn([0, 40])).toBe(2);
    expect(switchedOn([0, 100])).toBe(2);
    const strokes = Array.from(
      { length: 20 },
      (_, k) => Math.floor(k / 2) * 290 + (k % 2) * 40
    );
    expect(switchedOn(strokes)).toBe(2);
    // the spring draws a lone notch back before the next one comes
    expect(switchedOn(Array.from({ length: 40 }, (_, k) => k * 250))).toBe(0);
    expect(switchedOn([0, 40], 60)).toBe(2);
  });

  it('ACC-PANEL-311-HARMONICA-FOLD: a fold runs 400 ms, ease-out cubic, at 200 ms the leaving list 0.125 of the 352 px it had at the 48 px give; a wheel of the movement that started the fold is cancelled at 300 ms and changes nothing; the leaving list pins to its bottom and the entering one to its top downward, its bottom upward; the entering list draws at 48 px or more on the first frame and never less after; a new movement ends the fold at once and acts', () => {
    const s = setUp(LONG, 0, END);
    const start = events(s, 0, 16, 8);
    for (let t = start + 16; t <= start + 384; t += 16) {
      s.time.frame(t);
      if (t === start + 200) {
        const leaving = Math.round(0.125 * (SPAN - GIVE_PX));
        expect(s.view.drawn).toEqual({ 0: leaving, 1: SPAN - leaving });
      }
      if (t === start + 300) {
        // a wheel of the starting movement is cancelled and changes nothing
        const before = JSON.stringify([s.view, s.top]);
        expect(
          s.h.wheel({ timeStamp: t, deltaY: 10, deltaX: 0, deltaMode: 0 })
        ).toBe(true);
        expect(JSON.stringify([s.view, s.top])).toBe(before);
      }
      expect(s.h.folding).toBe(true);
      // pinned on every frame: the leaving list at its bottom, the entering at its top
      expect(s.top[0]).toBe(1000 - s.view.height(0));
      expect(s.top[1]).toBe(0);
    }
    // done at 400 ms: KERNELS takes the span
    s.time.frame(start + 400);
    expect(s.h.folding).toBe(false);
    expect(s.view.drawn).toBeNull();
    expect(s.view.open).toBe(1);
    expect(s.view.height(1)).toBe(SPAN);

    // the fold starts from the heights on screen: the entering list draws at the
    // 48 px give on the first frame and never less after
    const first = setUp(LONG, 0, END);
    for (let t = 0; t < 15 * 16; t += 16) {
      first.wheel(t, 8);
    }
    expect(first.view.drawn).toEqual({ 0: SPAN - 45, 1: 45 });
    first.wheel(15 * 16, 8);
    expect(first.h.folding).toBe(true);
    let entering = first.view.drawn![1];
    expect(entering).toBeGreaterThanOrEqual(48);
    for (let t = 16; t <= 400; t += 16) {
      first.time.frame(15 * 16 + t);
      const height = first.view.height(1);
      expect(height).toBeGreaterThanOrEqual(entering);
      entering = height;
    }
    expect(first.view.drawn).toBeNull();

    // upward: the entering list pins to its bottom, the leaving one to its bottom
    const up = setUp(LONG, 1, 0);
    const upStart = events(up, 0, 16, -8);
    expect([up.h.open, up.h.folding]).toEqual([1, true]);
    for (let t = upStart + 16; t < upStart + 400; t += 16) {
      up.time.frame(t);
      expect(up.top[0]).toBe(1000 - up.view.height(0));
      expect(up.top[1]).toBe(1000 - up.view.height(1));
    }

    // a new movement 100 ms into the fold ends it at once and acts from where the
    // list rests: the entering list opens, and the upward event pulls the
    // previous section
    const end = setUp(LONG, 0, END);
    const endStart = events(end, 0, 16, 8);
    expect(end.h.folding).toBe(true);
    end.wheel(endStart + 100, -10);
    expect([end.h.open, end.h.folding]).toEqual([1, false]);
    expect(end.view.drawn).toEqual({ 1: SPAN - 3, 0: 3 });
  });

  it('ACC-PANEL-312-HARMONICA-CLICK: a click on a folded band opens it at once, at its first row, with no fold; a click on the open band changes nothing; a click during a fold only ends the continuation, and the fold runs on', () => {
    const s = setUp(LONG, 0, 120);
    const draws = s.view.draws;
    s.h.select(2);
    expect([s.h.open, s.h.folding]).toEqual([2, false]);
    expect(s.view.drawn).toBeNull();
    expect(s.top[2]).toBe(0);
    expect(s.view.height(2)).toBe(SPAN);
    s.time.frame(400);
    // no fold frames ran
    expect(s.view.draws).toBe(draws + 1);

    // a click on the open band changes nothing
    const openDraws = s.view.draws;
    s.h.select(2);
    s.time.frame(800);
    expect(s.h.folding).toBe(false);
    // the stop redraws the rest heights and keeps openness and scroll
    expect(s.view.draws).toBe(openDraws + 1);
    expect([s.h.open, s.view.drawn, s.view.height(2), s.top[2]]).toEqual([
      2,
      null,
      SPAN,
      0
    ]);

    // a click during a fold only ends the continuation
    const f = setUp(LONG, 0, END);
    const fStart = events(f, 0, 16, 8);
    f.time.to(fStart + 100);
    f.h.select(2);
    expect([f.h.open, f.h.folding]).toEqual([0, true]);
    for (let t = fStart + 116; t <= fStart + 384; t += 16) {
      expect(f.wheel(t, 8)).toBe(true);
    }
    f.time.frame(fStart + 400);
    expect([f.h.open, f.h.folding]).toEqual([1, false]);
    // the click ended the continuation: the same swipe's next event scrolls the
    // new rows instead of pulling the next section
    f.wheel(fStart + 416, 8);
    expect(f.top[1]).toBe(8);
  });

  it('ACC-PANEL-417-HARMONICA-CONTINUATION: right after a fold the same swipe continues: its next event stretches the next section from zero and scrolls nothing, the event that reaches the give folds the next section over its own 400 ms, and a 160 ms gap, a band click and a direction change end it while a resize keeps it', () => {
    // the continued swipe pulls the next section from zero and scrolls nothing
    const s = setUp(LONG, 0, END);
    foldWithNotches(s);
    expect(s.wheel(490, 100)).toBe(true);
    expect(s.view.drawn).toEqual({ 1: SPAN - 25, 2: 25 });
    expect(s.top[1]).toBe(0);
    // the next notch reaches the give and folds the third section over its own 400 ms
    expect(s.wheel(540, 100)).toBe(true);
    expect(s.h.folding).toBe(true);
    s.time.frame(940);
    expect([s.h.open, s.h.folding]).toEqual([2, false]);
    expect(s.view.drawn).toBeNull();

    // a 160 ms gap ends the swipe: the next event scrolls the open rows
    const gap = setUp(LONG, 0, END);
    foldWithNotches(gap);
    gap.wheel(700, 100);
    expect(gap.top[1]).toBe(100);

    // a band click ends the continuation
    const click = setUp(LONG, 0, END);
    foldWithNotches(click);
    click.h.select(2);
    expect([click.h.open, click.h.folding]).toEqual([2, false]);
    click.wheel(490, 100);
    expect(click.top[2]).toBe(100);

    // a direction change ends the continuation: the reversal pulls the previous
    // section, and the downward wheel that follows scrolls the open rows
    const turn = setUp(LONG, 0, END);
    foldWithNotches(turn);
    turn.wheel(490, -100);
    expect(turn.view.drawn).toEqual({ 1: SPAN - 25, 0: 25 });
    turn.wheel(540, 100);
    expect(turn.top[1]).toBe(100);
    expect(turn.view.drawn).toBeNull();

    // a resize keeps the continuation: the next wheel pulls, not scrolls
    const resize = setUp(LONG, 0, END);
    foldWithNotches(resize);
    resize.h.stop();
    resize.h.layout([0, SPAN, 0, 0], 1);
    resize.wheel(490, 100);
    expect(resize.view.drawn).toEqual({ 1: SPAN - 25, 2: 25 });
    expect(resize.top[1]).toBe(0);
  });

  it('ACC-PANEL-416-HARMONICA-GLIDE: the first let-go event after the lift starts the glide at its speed and moves nothing itself; the rows glide v0 x 325 x (1 - exp(-t / 325)) px while the let-go events continue and stay cancelled; each later let-go event restarts the 50 ms coast stop; the glide stops at the list end and never pulls, and a let-go at the end starts none', () => {
    const s = setUp([2000, 1000, 1000, 1000], 0, 0);
    s.wheel(0, 40);
    s.wheel(16, 30);
    s.wheel(32, 20);
    expect(s.wheel(48, 0)).toBe(false);
    expect(s.wheel(64, 10)).toBe(true);
    expect(s.top[0]).toBe(90);
    // the reader's speed at the let-go: the steps since the first one, 60 px over 64 ms
    const v0 = 60 / 64;
    const travel = (t: number) => v0 * 325 * (1 - Math.exp(-t / 325));
    // later let-go events are cancelled, move nothing, and restart the coast stop
    expect(s.wheel(80, 10)).toBe(true);
    expect(s.wheel(96, 10)).toBe(true);
    expect(s.top[0]).toBe(90);
    s.time.frame(112);
    expect(s.top[0]).toBeCloseTo(90 + travel(48), 3);
    s.time.frame(120);
    expect(s.top[0]).toBeCloseTo(90 + travel(56), 3);
    // the coast stop fires 50 ms after the last let-go event, not after the first
    const stopped = 90 + travel(80);
    s.time.frame(144);
    expect(s.top[0]).toBeCloseTo(stopped, 3);
    s.time.frame(500);
    expect(s.top[0]).toBeCloseTo(stopped, 3);
    expect(s.h.gestureRunning()).toBe(false);

    // the glide writes the list end and stops there, never pulling
    const end = setUp([500, 1000, 1000, 1000], 0, 0);
    end.wheel(0, 40);
    end.wheel(16, 30);
    end.wheel(32, 20);
    end.wheel(48, 0);
    end.wheel(64, 10);
    for (let t = 80; t <= 300; t += 16) {
      end.time.frame(t);
    }
    expect(end.top[0]).toBe(100);
    expect(end.view.drawn).toBeNull();
    expect(end.h.gestureRunning()).toBe(false);

    // a let-go at the list end starts no glide: momentum never turns a section
    // and never scrolls it; the pull the steps built springs back
    const at = setUp(LONG, 0, END);
    at.wheel(0, 40);
    at.wheel(16, 30);
    at.wheel(32, 20);
    at.wheel(48, 0);
    at.wheel(64, 10);
    at.time.frame(300);
    expect(at.top[1]).toBe(0);
    expect(at.h.open).toBe(0);
    expect(at.h.folding).toBe(false);
    at.time.frame(600);
    expect(at.view.drawn).toBeNull();
  });

  it('ACC-PANEL-418-HARMONICA-NOTCH: without lifts, a swipe that scrolled rows never pulls, the next swipe does; a flick that starts at the list end turns one section at most; a mouse notch pulls after a swipe scrolled rows', () => {
    // a swipe that scrolled rows cannot pull at the end until a new swipe starts
    const s = setUp(LONG, 0, END - 90);
    s.wheel(0, 40);
    s.wheel(16, 30);
    s.wheel(32, 20);
    expect(s.top[0]).toBe(END);
    s.wheel(48, 10);
    expect(s.view.drawn).toBeNull();
    expect(s.top[0]).toBe(END);
    // the next swipe pulls
    s.wheel(220, 40);
    expect(s.view.drawn).toEqual({ 0: SPAN - 10, 1: 10 });

    // one section turns at most: the fold marks the movement moved, so the
    // continuation never pulls. The drag steps alternate, so they read as no notch.
    const t = setUp(LONG, 0, END);
    for (let n = 0; n < 16; n++) {
      t.wheel(n * 16, 8 + (n % 2));
    }
    expect([t.h.open, t.h.folding]).toEqual([0, true]);
    for (let n = 16; n <= 24; n++) {
      t.wheel(n * 16, 8 + (n % 2));
    }
    t.time.frame(640);
    expect([t.h.open, t.h.folding]).toEqual([1, false]);
    for (let n = 0; n < 20; n++) {
      t.wheel(656 + n * 16, 8 + ((n + 25) % 2));
    }
    expect(t.view.drawn).toBeNull();
    expect(t.h.open).toBe(1);

    // a mouse notch pulls after a swipe scrolled rows: line mode reads as a notch
    const m = setUp(LONG, 0, END - 60);
    m.wheel(0, 4, 1);
    expect(m.top[0]).toBe(END);
    m.wheel(16, 1, 1);
    expect(m.view.drawn).toEqual({ 0: SPAN - 4, 1: 4 });
  });

  it('ACC-PANEL-419-HARMONICA-EXPAND: the focused section takes up to min(|dy|, 160 px) of free space per event, from the other open sections in proportion to their base heights; with the whole list taken, the rows scroll by dy', () => {
    const s = setUp(LONG, 0, 0);
    s.h.layout([156, 244, 0, 0], 0);
    s.wheel(0, 100);
    expect([s.h.baseHeight(0), s.h.baseHeight(1)]).toEqual([256, 144]);
    expect(s.top[0]).toBe(0);
    // the focused section takes the whole list first, then the rows scroll
    s.wheel(16, 100);
    expect([s.h.baseHeight(0), s.h.baseHeight(1)]).toEqual([356, 44]);
    s.wheel(32, 100);
    expect([s.h.baseHeight(0), s.h.baseHeight(1)]).toEqual([400, 0]);
    s.wheel(48, 100);
    expect(s.top[0]).toBe(100);

    // at most 160 px per event, from the others in proportion to their bases
    const p = setUp(LONG, 0, 0);
    p.h.layout([100, 150, 150, 0], 0);
    p.wheel(0, 320);
    expect([p.h.baseHeight(0), p.h.baseHeight(1), p.h.baseHeight(2)]).toEqual([
      260, 70, 70
    ]);
  });

  it('ACC-PANEL-420-HARMONICA-SHORT: a panel too short for the bands handles no wheel: the event is not cancelled, nothing scrolls and no pull draws', () => {
    const s = setUp(LONG, 0, 0, 0);
    expect(s.wheel(0, 100)).toBe(false);
    expect(s.top[0]).toBe(0);
    expect(s.view.drawn).toBeNull();
    expect(s.view.draws).toBe(0);
  });

  it('ACC-PANEL-422-HARMONICA-STOPS: a band click, on the open or a folded band, a stop, a press and a new movement stop the glide; a resize stops a fold and drops the pull, and the section in focus, still the leaving one, takes the panel', () => {
    for (const stop of [
      'select',
      'select-open',
      'stop',
      'press',
      'wheel'
    ] as const) {
      const s = setUp([2000, 1000, 1000, 1000], 0, 0);
      s.wheel(0, 40);
      s.wheel(16, 30);
      s.wheel(32, 20);
      s.wheel(48, 0);
      s.wheel(64, 10);
      expect(s.h.gestureRunning()).toBe(true);
      if (stop === 'select') {
        s.h.select(1);
      } else if (stop === 'select-open') {
        s.h.select(0);
      } else if (stop === 'stop') {
        s.h.stop();
      } else if (stop === 'press') {
        s.h.press();
      } else {
        s.wheel(80, -100);
      }
      expect(s.h.gestureRunning()).toBe(false);
      const after = s.top[0];
      s.time.frame(300);
      expect(s.top[0]).toBe(after);
    }

    // a resize stops a fold and drops the pull; the leaving section takes the panel
    const pull = setUp(LONG, 0, END);
    events(pull, 0, 5, 10);
    expect(pull.view.drawn).not.toBeNull();
    pull.h.stop();
    pull.h.layout([SPAN, 0, 0, 0], 0);
    expect(pull.view.drawn).toBeNull();
    expect(pull.h.open).toBe(0);

    const fold = setUp(LONG, 0, END);
    const foldStart = events(fold, 0, 16, 8);
    fold.time.to(foldStart + 100);
    fold.h.stop();
    fold.h.layout([SPAN, 0, 0, 0], 0);
    expect([fold.h.open, fold.h.folding]).toEqual([0, false]);
    expect(fold.view.drawn).toBeNull();
    const draws = fold.view.draws;
    fold.time.frame(foldStart + 400);
    // no fold frames ran
    expect(fold.view.draws).toBe(draws);
  });

  it('ACC-PANEL-421-HARMONICA-FRAME: a frame of the spring, the fold and the glide writes and reads no layout; a fold that starts during a glide leaves one frame pending', () => {
    const time = fakeClock();
    const top = [600, 0, 0, 0];
    const log: string[] = [];
    const view = {
      open: 0,
      drawn: null as Record<number, number> | null,
      freeSpace: () => {
        log.push('free');
        return 400;
      },
      rowHeights: () => {
        log.push('rows');
        return [1000, 1000, 1000, 1000];
      },
      scrollTop: (i: number) => {
        log.push(`top ${i}`);
        return top[i];
      },
      scrollHeight: (i: number) => {
        log.push(`rows ${i}`);
        return 1000;
      },
      scroll: (i: number, t: number) => {
        log.push(`write ${i}`);
        top[i] = Math.max(0, Math.min(t, 600));
      },
      draw: (o: number, h: Record<number, number> | null) => {
        log.push('draw');
        view.open = o;
        view.drawn = h;
      }
    };
    const h = new Harmonica(view as IHarmonicaView, 4, 0, time.clock);
    h.layout([400, 0, 0, 0], 0);
    /** Run one frame at `t`; inside it, no read follows a write. */
    const runFrame = (t: number) => {
      log.length = 0;
      time.frame(t);
      let wrote = false;
      for (const entry of log) {
        if (entry === 'draw' || entry.startsWith('write')) {
          wrote = true;
        } else if (wrote) {
          throw new Error(`the frame reads ${entry} after a write`);
        }
      }
    };
    // the spring
    h.wheel({ timeStamp: 0, deltaY: 10, deltaX: 0, deltaMode: 0 });
    runFrame(176);
    runFrame(192);
    // the fold
    for (let n = 0; n < 16; n++) {
      h.wheel({ timeStamp: 200 + n * 16, deltaY: 8, deltaX: 0, deltaMode: 0 });
    }
    runFrame(456);
    runFrame(472);
    // the glide
    h.wheel({ timeStamp: 500, deltaY: 40, deltaX: 0, deltaMode: 0 });
    h.wheel({ timeStamp: 516, deltaY: 30, deltaX: 0, deltaMode: 0 });
    h.wheel({ timeStamp: 532, deltaY: 20, deltaX: 0, deltaMode: 0 });
    h.wheel({ timeStamp: 548, deltaY: 0, deltaX: 0, deltaMode: 0 });
    h.wheel({ timeStamp: 564, deltaY: 10, deltaX: 0, deltaMode: 0 });
    runFrame(580);
    runFrame(596);

    // a fold that starts during a glide leaves one frame pending
    const t = fakeClock();
    const tops = [0, 0, 0, 0];
    const quiet = {
      open: 1,
      drawn: null as Record<number, number> | null,
      freeSpace: () => 400,
      rowHeights: () => [1000, 1000, 1000, 1000],
      scrollTop: (i: number) => tops[i],
      scrollHeight: (i: number) => 1000,
      scroll: (i: number, x: number) => {
        tops[i] = Math.max(0, Math.min(x, 600));
      },
      draw: (o: number, x: Record<number, number> | null) => {
        quiet.open = o;
        quiet.drawn = x;
      }
    };
    const g = new Harmonica(quiet as IHarmonicaView, 4, 1, t.clock);
    g.layout([0, 400, 0, 0], 1);
    g.wheel({ timeStamp: 0, deltaY: 40, deltaX: 0, deltaMode: 0 });
    g.wheel({ timeStamp: 16, deltaY: 30, deltaX: 0, deltaMode: 0 });
    g.wheel({ timeStamp: 32, deltaY: 20, deltaX: 0, deltaMode: 0 });
    g.wheel({ timeStamp: 48, deltaY: 0, deltaX: 0, deltaMode: 0 });
    g.wheel({ timeStamp: 64, deltaY: 10, deltaX: 0, deltaMode: 0 });
    expect(t.pending()).toBe(1);
    // a new movement stops the glide: a direction change scrolls back to the top
    g.wheel({ timeStamp: 80, deltaY: -100, deltaX: 0, deltaMode: 0 });
    expect(t.pending()).toBe(0);
    // two notches pull to the give and fold upward: the fold's one frame stays
    g.wheel({ timeStamp: 96, deltaY: -100, deltaX: 0, deltaMode: 0 });
    g.wheel({ timeStamp: 112, deltaY: -100, deltaX: 0, deltaMode: 0 });
    expect(g.folding).toBe(true);
    expect(t.pending()).toBe(1);
  });
});
