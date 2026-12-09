/**
 * The harmonica of the panel's sections (design system, Harmonica navigation): one
 * section is open and takes the panel; the wheel scrolls its list, and at the list's
 * end, either end of a list that cannot scroll, each wheel event stretches the pull
 * that eases the neighbour in; the event that stretches it to the give length folds
 * the open section into its band while the neighbour opens. The swipe reader
 * (swipe.ts) labels every wheel event: a new movement always acts, a fold cancels
 * only the events of the movement that started it, and the swipe continues through
 * its fold into the next section. The clock and the drawing come from outside, so a
 * test drives it with a fake clock.
 */

import { SwipeReader, type WheelLike } from './swipe';

/** The values of the chapter. */
export const PULL_STEP = 3; // the least px a wheel event eases the neighbour in; a quarter of its scroll distance when more
export const GIVE_PX = 48; // the pull that folds a list whose base is GIVE_BASE_PX or more
export const GIVE_BASE_PX = 88; // below this base the give length is half the base, never under 3 px
export const RELEASE_MS = 160; // wheel idle before a pull short of the give springs back
export const SPRING_MS = 260; // the spring exp(-8t) cos(19t) settles by this time
export const FOLD_MS = 400; // the fold from one section to the next
export const EXPAND_STEP = 160; // px of free space one wheel event may take for the open section
export const GLIDE_TAU_MS = 325; // the glide's time constant, as JavaScript kinetic scrolling uses
export const COAST_STOP_MS = 50; // ms: a glide with no let-go event for this long stops

/** Time, timers and animation frames. */
export interface IClock {
  now(): number;
  setTimeout(f: () => void, ms: number): number;
  clearTimeout(id: number): void;
  requestFrame(f: () => void): number;
  cancelFrame(id: number): void;
}

/** What the controller reads from the panel and draws on it; section `i` counts from the top. */
export interface IHarmonicaView {
  /** The rows' space: the list column's height less every band's painted height, clamped at 0. */
  freeSpace(): number;
  /** Every list's rows, read in the same pass as freeSpace, before the handler's first write. */
  rowHeights(): number[];
  scrollTop(i: number): number;
  scrollHeight(i: number): number;
  scroll(i: number, top: number): void;
  /** `open` is the open section; `heights` holds the lists a pull or a fold moves, in px, and is null at rest. */
  draw(open: number, heights: Record<number, number> | null): void;
}

const browserClock: IClock = {
  now: () => performance.now(),
  setTimeout: (f, ms) => window.setTimeout(f, ms),
  clearTimeout: id => window.clearTimeout(id),
  requestFrame: f => window.requestAnimationFrame(() => f()),
  cancelFrame: id => window.cancelAnimationFrame(id)
};

export class Harmonica {
  constructor(
    private readonly _view: IHarmonicaView,
    private readonly _count: number,
    private _open: number,
    private readonly _clock: IClock = browserClock
  ) {}

  /** The open section. */
  get open(): number {
    return this._open;
  }

  /** Whether a fold runs. */
  get folding(): boolean {
    return this._folding;
  }

  /** The base height of section `i`: its rest height, never a pull's drawn height. */
  baseHeight(i: number): number {
    return this._baseHeights[i] ?? 0;
  }

  /** Whether a fold, a pending frame, the spring timer, the coast stop or a pull on screen runs. */
  gestureRunning(): boolean {
    return (
      this._folding ||
      this._frame !== 0 ||
      this._timer !== 0 ||
      this._coastTimer !== 0 ||
      this._pull !== null
    );
  }

  /**
   * Lay the sections out at rest: `baseHeights` and `open` describe the drawn list.
   * Called after every render, resize and band click; it re-measures the sizes the
   * frames read, so a frame reads no layout.
   */
  layout(baseHeights: number[], open: number): void {
    this._baseHeights = baseHeights;
    this._open = open;
    this._measure();
    this._draw(open, null);
  }

  /**
   * A click, Enter or Space on band `i`: a folded section opens at once at its first
   * row; a click on the open band stops the running gesture and keeps its openness
   * and scroll. During a fold only the continuation ends.
   */
  select(i: number): void {
    this._clearContinuation();
    this._coastDone = true;
    if (this._folding) {
      return;
    }
    this.stop();
    if (i === this._open) {
      this._draw(this._open, null);
      return;
    }
    this._open = i;
    this._measure();
    this._baseHeights = this._baseHeights.map((_, j) =>
      j === i ? this._free : 0
    );
    this._view.scroll(i, 0);
    this._draw(i, null);
  }

  /** A press in the panel: the glide stops; with no fold and no pull on screen the spring stops too. */
  press(): void {
    this._coastDone = true;
    if (!this._folding && this._pull === null) {
      this._stopSpring();
    }
  }

  /** Stop a fold, a spring, a glide and the coast-out, and drop the pull. */
  stop(): void {
    this._stopSpring();
    this._folding = false;
    this._coastDone = true;
    this._pull = null;
  }

  /** End the post-fold continuation: a new gesture, a band click or a hide does. */
  clearContinuation(): void {
    this._clearContinuation();
  }

  /**
   * One wheel event over the panel: the reader labels it, then it drives the open
   * section - expand, scroll, pull, then fold. Returns whether the panel cancels the
   * event; a deltaY 0 event is read and not cancelled.
   */
  wheel(e: WheelLike): boolean {
    const reading = this._reader.read(e);
    if (reading === 'new-swipe') {
      // A new movement stops the glide of the one before it.
      this._stopGlide();
      this._clearContinuation();
      this._lifted = false;
      this._moved = false;
      this._coastDone = false;
    } else if (reading === 'lift') {
      this._lifted = true;
    }
    // Only the swipe's first let-go event can start its glide.
    const glides = reading === 'let-go' && !this._coastDone;
    this._coastDone ||= glides;
    // Every later let-go event of that swipe restarts the glide's coast stop, also
    // when it moves nothing itself.
    if (reading === 'let-go' && this._coastTimer !== 0) {
      this._armCoastStop();
    }
    const dy = this._reader.dy;
    if (!dy) {
      return false;
    }
    const dir = dy > 0 ? 1 : -1;
    const falling = reading === 'brake' || reading === 'let-go';
    if (falling && this._pull !== null) {
      // A brake or a let-go is no idle time: a pull on screen springs back 160 ms after it.
      this._armSpring();
    }
    if (this._folding && reading !== 'new-swipe') {
      // A fold cancels every event of the movement that started it.
      return true;
    }
    // The handler reads the sizes here and below, before its first write, never after.
    this._measure();
    // A new movement ends the fold at once: the last frame draws where the list rests.
    const rest = this._folding ? this._endFold() : null;
    // Until a lift is seen, the coast-out can read as the hand: only a movement that
    // has scrolled no rows and turned no section pulls, and mouse notches.
    const pulls = this._reader.liftSignal || !this._moved || this._reader.notch;
    if (this._continuation) {
      // Right after a fold the hand stretches the next section's pull from zero and
      // never scrolls the new section's rows, and a brake and the coast-out move
      // nothing. With no next section, the finger's events scroll the rows, below.
      const to = this._open + dir;
      const next = to >= 0 && to < this._count;
      if (next || this._lifted || reading === 'let-go') {
        if (!falling && pulls) {
          this._pullNext(to, dir, dy);
        }
        return true;
      }
    }
    if (this._free <= 0) {
      // The bands alone do not fit: the list scrolls natively, as before.
      return false;
    }
    let i = this._open;
    let staleTop: number | null = null;
    if (this._baseHeights[i] === 0) {
      i = this._openFrom(i, dir);
      if (i < 0 && this._baseHeights.every(h => h === 0)) {
        // The list had no room at its last layout and has some now, with no resize
        // message and no redraw: lay it out once, then act on this event. The focused
        // position is read before the layout writes.
        staleTop = this._view.scrollTop(this._open);
        this._baseHeights = this._baseHeights.map((_, j) =>
          j === this._open ? this._free : 0
        );
        this._draw(this._open, null);
        i = this._openFrom(this._open, dir);
      }
      if (i < 0) {
        return true;
      }
      this._open = i;
    }
    const base = this._baseHeights[i];
    const top = rest ?? staleTop ?? this._view.scrollTop(i);
    const rows = this._rows[i];
    // A list that cannot scroll is at its end in both directions; the boundary reads
    // the base height, never the drawn one.
    const atEnd = dir > 0 ? top + base >= rows - 1 : top <= 0;
    if (reading === 'let-go') {
      // The coast-out moves nothing itself: the glide scrolls the rows, and never pulls.
      if (glides && !atEnd) {
        this._glide(i, base, dir, this._reader.speed, top, rows);
      }
      return true;
    }
    if (reading === 'brake') {
      // A brake scrolls the rows, also in its coast-out, but never pulls. Without the
      // signal, any brake can be the coast-out.
      const coasts = this._lifted || !this._reader.liftSignal;
      if (atEnd || (coasts && this._coastDone)) {
        return true;
      }
    }
    const step = Math.min(Math.abs(dy) || 100, EXPAND_STEP);
    // 1. The focused section takes the whole list first.
    if (this._grow(step)) {
      this._clearPull();
      return true;
    }
    // 2. Then its rows scroll.
    if (!atEnd) {
      this._clearPull();
      // a whole-pixel scrollTop write drops the fraction: the next event carries it
      const want = top + this._carry + dy;
      this._view.scroll(i, want);
      const left = want - this._view.scrollTop(i);
      this._carry = Math.abs(left) < 1 ? left : 0;
      this._moved = true;
      return true;
    }
    // 3. At the list end the neighbour eases in, up to the give length.
    const to = i + dir;
    if (to < 0 || to >= this._count) {
      this._clearPull();
      return true;
    }
    if (pulls) {
      this._pullNext(to, dir, dy);
    }
    return true;
  }

  /** Read the list's free space and every list's rows; the sizes a frame needs. */
  private _measure(): void {
    this._free = this._view.freeSpace();
    this._rows = this._view.rowHeights();
  }

  /** The give length: 48 px at a base of 88 px or more, else half the base rounded down, never under 3 px. */
  private _giveLength(base: number): number {
    return base >= GIVE_BASE_PX ? GIVE_PX : Math.max(3, Math.floor(base / 2));
  }

  /** The next section with a base height in a direction, or -1. */
  private _openFrom(i: number, dir: number): number {
    for (let j = i; j >= 0 && j < this._count; j += dir) {
      if (this._baseHeights[j] > 0) {
        return j;
      }
    }
    return -1;
  }

  /** The focused section takes up to `step` px more, from the other open sections in proportion to their base heights. */
  private _grow(step: number): boolean {
    let want = Math.min(step, this._free - this._baseHeights[this._open]);
    if (want <= 0) {
      return false;
    }
    const others = this._baseHeights
      .map((h, i) => (i !== this._open && h > 0 ? i : -1))
      .filter(i => i >= 0);
    const total = others.reduce((sum, i) => sum + this._baseHeights[i], 0);
    if (total <= 0) {
      return false;
    }
    want = Math.min(want, total);
    let left = want;
    others.forEach((i, n) => {
      const take = Math.min(
        n === others.length - 1
          ? left
          : Math.round((want * this._baseHeights[i]) / total),
        this._baseHeights[i],
        left
      );
      this._baseHeights[i] -= take;
      left -= take;
    });
    this._baseHeights[this._open] += want - left;
    this._draw(this._open, null);
    return true;
  }

  /**
   * Ease the neighbour in by max(3 px, |dy| / 4) from the pull on screen, up to the
   * give length; the event that reaches it folds on the same event.
   */
  private _pullNext(to: number, dir: number, dy: number): void {
    const i = this._open;
    // The two lists' rows, read before the event's first write: the fold's frames
    // pin the lists to their ends without reading. The one read-after-write
    // exception below: a folded section mounts its body only once a drawn height
    // exists, so upward the entering list's real content height is read after the
    // draw.
    const rows: [number, number] = [this._rows[i], this._rows[to]];
    let from = this._pull === null ? 0 : Math.max(0, this._pull.amount);
    if (this._pull === null || this._pull.from !== i || this._pull.to !== to) {
      // A direction change drops the preview and starts at zero.
      this._clearPull();
      from = 0;
    } else {
      this._stopSpring();
    }
    const give = this._giveLength(this._baseHeights[i]);
    this._pull = {
      from: i,
      to,
      amount: Math.min(give, from + Math.max(PULL_STEP, Math.abs(dy) / 4))
    };
    this._drawPull();
    if (dir < 0) {
      // Upward, the neighbour previews its last rows: the body the first draw just
      // mounted carries its real content height, so it is read after the draw.
      rows[1] = this._view.scrollHeight(to);
      this._view.scroll(to, rows[1]);
    }
    if (this._pull.amount >= give) {
      // The fold starts from the give drawn on screen.
      this._foldInto(to, dir, rows);
      return;
    }
    this._armSpring();
  }

  /** Draw the pull as an offset on its two boundary sections; a negative half draws as 0, never taller than the base. */
  private _drawPull(): void {
    const pull = this._pull!;
    const amount = Math.max(0, pull.amount);
    this._draw(this._open, {
      [pull.from]: this._baseHeights[pull.from] - amount,
      [pull.to]: amount
    });
  }

  /** Arm the 160 ms idle spring that returns a short pull to rest. */
  private _armSpring(): void {
    this._stopSpring();
    this._timer = this._clock.setTimeout(() => this._springBack(), RELEASE_MS);
  }

  /** The damped spring of the pull, t in seconds from its start; it moves no scroll position. */
  private _springBack(): void {
    this._timer = 0;
    const pull = this._pull!;
    const from = pull.amount;
    if (this._folding) {
      return;
    }
    if (from <= 0) {
      // A late let-go re-armed the spring in its negative half, where no frame runs:
      // settle the pull here, or the swipe would defer every refresh forever.
      this._pull = null;
      this._draw(this._open, null);
      return;
    }
    const start = this._clock.now();
    const frame = (): void => {
      const elapsed = this._clock.now() - start;
      const t = elapsed / 1000;
      const value = from * Math.exp(-8 * t) * Math.cos(19 * t);
      if (Math.abs(value) < 1 || elapsed >= SPRING_MS) {
        this._pull = null;
        this._frame = 0;
        this._draw(this._open, null);
        return;
      }
      this._pull = { from: pull.from, to: pull.to, amount: value };
      this._drawPull();
      this._frame = this._clock.requestFrame(frame);
    };
    this._frame = this._clock.requestFrame(frame);
  }

  /** Cancel the idle timer and the frame of a running spring; a glide stops too. */
  private _stopSpring(): void {
    this._stopGlide();
    if (this._timer !== 0) {
      this._clock.clearTimeout(this._timer);
      this._timer = 0;
    }
    if (this._frame !== 0) {
      this._clock.cancelFrame(this._frame);
      this._frame = 0;
    }
  }

  /** Stop the glide: its animation frame and its coast stop. */
  private _stopGlide(): void {
    if (this._coastTimer === 0) {
      return;
    }
    this._clock.clearTimeout(this._coastTimer);
    this._coastTimer = 0;
    if (this._frame !== 0) {
      this._clock.cancelFrame(this._frame);
      this._frame = 0;
    }
  }

  /**
   * Arm the glide's coast stop; the first let-go event starts the glide and each
   * later one of the same swipe restarts the stop.
   */
  private _armCoastStop(): void {
    if (this._coastTimer !== 0) {
      this._clock.clearTimeout(this._coastTimer);
    }
    this._coastTimer = this._clock.setTimeout(() => {
      this._stopGlide();
      this._draw(this._open, null);
    }, COAST_STOP_MS);
  }

  /** End a pull: the lists return to rest. */
  private _clearPull(): void {
    this._stopSpring();
    if (this._pull !== null) {
      this._pull = null;
      this._draw(this._open, null);
    }
  }

  /**
   * Fold the open section into its band while `to` opens over FOLD_MS, ease-out
   * cubic, from the heights on screen: the leaving list from its base less the give
   * to 0, the entering one from the give to the free space. `rows` are the leaving
   * and the entering lists' rows, read before the event's first write.
   */
  private _foldInto(to: number, dir: number, rows: [number, number]): void {
    if (to < 0 || to >= this._count) {
      return;
    }
    this._folding = true;
    this._moved = true;
    const token = this._foldToken;
    this._stopSpring();
    const from = this._open;
    const base = this._baseHeights[from];
    const give = this._giveLength(base);
    // The pull is the fold's starting height, so clearing it keeps it from being
    // drawn twice.
    this._pull = null;
    let start = this._clock.now();
    const frame = (): void => {
      const p = Math.min(1, (this._clock.now() - start) / FOLD_MS);
      const e = 1 - Math.pow(1 - p, 3);
      const free = this._free;
      const leave = (base - give) * (1 - e);
      const enter = give + (free - give) * e;
      // A strip that shrinks the list mid-fold scales both heights onto it.
      const fit = leave + enter > free ? free / (leave + enter) : 1;
      const leaving = Math.round(leave * fit);
      this._baseHeights[from] = leaving;
      // The entering list takes the rest, so the two fill the free space exactly.
      this._baseHeights[to] = free - leaving;
      this._draw(this._open, { [from]: leaving, [to]: free - leaving });
      // The last rows stay in view through the fold: the leaving list pins to its
      // bottom; the entering one to its top downward, its bottom upward.
      this._view.scroll(from, rows[0]);
      this._view.scroll(to, dir > 0 ? 0 : rows[1]);
      if (p < 1) {
        this._frame = this._clock.requestFrame(frame);
        return;
      }
      this._open = to;
      this._folding = false;
      // The same swipe continues: its next events pull the next section from zero.
      if (token === this._foldToken) {
        this._continuation = true;
      }
      this._frame = 0;
      // The rest heights take the measured free space, with no new read.
      this._baseHeights = this._baseHeights.map((_, j) =>
        j === to ? free : 0
      );
      this._draw(to, null);
    };
    this._endFold = (): number => {
      this._stopSpring();
      start = -Infinity;
      frame();
      return dir > 0 ? 0 : Math.max(0, rows[1] - this._free);
    };
    this._frame = this._clock.requestFrame(frame);
  }

  /**
   * The glide after a let-go: the open rows scroll on from `v0` px/ms, slowing as
   * v0 * exp(-t / 325 ms), until under 1 px of travel is left or the list end; it
   * never pulls. A frame writes the scroll position and reads no layout.
   */
  private _glide(
    i: number,
    base: number,
    dir: number,
    v0: number,
    from: number,
    rows: number
  ): void {
    const end = dir > 0 ? rows - base : 0;
    this._clearPull();
    const start = this._clock.now();
    this._armCoastStop();
    const frame = (): void => {
      const left =
        v0 *
        GLIDE_TAU_MS *
        Math.exp(-(this._clock.now() - start) / GLIDE_TAU_MS);
      const top = from + dir * (v0 * GLIDE_TAU_MS - left);
      const atEnd = dir > 0 ? top >= end : top <= end;
      this._view.scroll(i, atEnd ? end : top);
      if (atEnd || left < 1) {
        this._frame = 0;
        this._stopGlide();
        this._draw(this._open, null);
        return;
      }
      this._frame = this._clock.requestFrame(frame);
    };
    this._frame = this._clock.requestFrame(frame);
  }

  /** A new gesture: the wheel no longer continues the fold. */
  private _clearContinuation(): void {
    this._continuation = false;
    this._foldToken += 1;
  }

  /** Draw the lists. */
  private _draw(open: number, heights: Record<number, number> | null): void {
    this._view.draw(open, heights);
  }

  private readonly _reader = new SwipeReader();
  /** the section heights at rest; the open one takes the free space, the others 0 */
  private _baseHeights: number[] = [];
  /** the free space and every list's rows, read at the last measure */
  private _free = 0;
  private _rows: number[] = [];
  private _folding = false;
  /** the pull in px on its two boundary sections, null for none */
  private _pull: { from: number; to: number; amount: number } | null = null;
  /** the fraction of a px the last forwarded scroll could not write */
  private _carry = 0;
  private _timer = 0;
  private _frame = 0;
  private _coastTimer = 0;
  /** the fold's last frame, run synchronously when a new movement ends the fold */
  private _endFold: () => number = () => 0;
  /** the swipe continues through its fold until a new gesture increments this */
  private _continuation = false;
  private _foldToken = 0;
  /** the swipe's lift has been read, and it has scrolled rows or turned a section */
  private _lifted = false;
  private _moved = false;
  /** the swipe's coast is done: its first let-go started a glide, or a press or a click latched it */
  private _coastDone = false;
}
