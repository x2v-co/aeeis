/**
 * Credential vault §5.5: a person does one step on a saved login's site (a code, a captcha) in the login browser the
 * Bot was using. The credential host sends the page's picture here and picks up the person's clicks and keys; the
 * person's page reads the picture and sends the clicks. The API never reaches the credential host: it only answers.
 *
 * Everything here lives in this process's memory and nowhere else: pictures, clicks and keys are never written down,
 * and an API restart forgets them (the host sends the next picture within seconds). One API instance is assumed.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/** How long a person's viewer stays valid without a request from it. */
export const LIVE_VIEWER_IDLE_MS = 15 * 60 * 1000;
/** How often the host sends a picture while someone is looking, and while nobody is. */
export const LIVE_WAIT_WATCHED_MS = 300;
export const LIVE_WAIT_IDLE_MS = 2000;
/** Someone counts as looking for this long after their last request. */
const WATCHING_MS = 10_000;
const MAX_QUEUED_EVENTS = 200;
/** A Run nobody's host has sent a picture for in this long is forgotten. */
const FORGET_MS = 30 * 60 * 1000;

export const liveEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('click'), x: z.number().finite().min(0).max(4000), y: z.number().finite().min(0).max(4000) }).strict(),
  z.object({ type: z.literal('key'), key: z.string().regex(/^[A-Za-z0-9]$|^(Enter|Tab|Backspace|Delete|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space)$/) }).strict(),
  z.object({ type: z.literal('text'), text: z.string().min(1).max(200) }).strict(),
  z.object({ type: z.literal('scroll'), dy: z.number().finite().min(-2000).max(2000) }).strict(),
]);
export type LiveEvent = z.infer<typeof liveEventSchema>;

export interface LiveFrame {
  frame: string; url: string; width: number; height: number; at: string;
  /** A box for a code is still open: 好了 asks once more first. */
  codeBox?: true;
  /** A site the page could not open a moment ago; `refused` when this login may not go there. The page stayed or went back. */
  left?: { host: string; refused: boolean };
}

interface Entry {
  credentialId: string;
  frame?: LiveFrame;
  events: LiveEvent[];
  viewer?: { token: Buffer; seenAt: number; person: string };
  hostSeenAt: number;
  /** What the host said once the person finished: whether the site now shows them signed in. */
  finished?: { signedIn: boolean; at: string };
}

export class LiveRelay {
  private readonly runs = new Map<string, Entry>();
  constructor(private readonly clock: () => number = Date.now) {}

  private entry(runId: string, credentialId: string): Entry {
    let entry = this.runs.get(runId);
    if (!entry || entry.credentialId !== credentialId) {
      entry = { credentialId, events: [], hostSeenAt: this.clock() };
      this.runs.set(runId, entry);
    }
    return entry;
  }

  /** The host's picture. Answers with the person's input since the last one and how long to wait for the next. */
  fromHost(runId: string, credentialId: string, frame: Omit<LiveFrame, 'at'> | undefined): { events: LiveEvent[]; waitMs: number } {
    this.sweep();
    const entry = this.entry(runId, credentialId);
    entry.hostSeenAt = this.clock();
    if (frame) entry.frame = { ...frame, at: new Date(this.clock()).toISOString() };
    const events = entry.events.splice(0);
    const watched = entry.viewer && this.clock() - entry.viewer.seenAt < WATCHING_MS;
    return { events, waitMs: watched ? LIVE_WAIT_WATCHED_MS : LIVE_WAIT_IDLE_MS };
  }

  finished(runId: string, credentialId: string, signedIn: boolean): void {
    const entry = this.entry(runId, credentialId);
    entry.finished = { signedIn, at: new Date(this.clock()).toISOString() };
    delete entry.frame; delete entry.viewer; entry.events = [];
  }

  /** A person opens the viewer: any earlier viewer of this Run stops working, so only one page sends input. */
  open(runId: string, credentialId: string, person: string): string {
    const token = randomBytes(32);
    const entry = this.entry(runId, credentialId);
    entry.viewer = { token, seenAt: this.clock(), person };
    entry.events = [];
    return token.toString('base64url');
  }

  private viewer(runId: string, token: string, person: string): Entry | undefined {
    const entry = this.runs.get(runId);
    const given = Buffer.from(typeof token === 'string' ? token : '', 'base64url');
    if (!entry?.viewer || entry.viewer.person !== person || given.length !== entry.viewer.token.length || !timingSafeEqual(given, entry.viewer.token)) return undefined;
    if (this.clock() - entry.viewer.seenAt > LIVE_VIEWER_IDLE_MS) { delete entry.viewer; return undefined; }
    entry.viewer.seenAt = this.clock();
    return entry;
  }

  /**
   * The latest picture, for the person's page. Undefined when the viewer is not (or no longer) valid; `unchanged` when
   * the page already has it (`since` is the `at` of the picture it shows), so the same picture is not sent again.
   */
  frame(runId: string, token: string, person: string, since?: string): { frame?: LiveFrame; finished?: { signedIn: boolean; at: string } } | { unchanged: true } | undefined {
    const entry = this.viewer(runId, token, person);
    if (!entry) return undefined;
    if (since && entry.frame?.at === since && !entry.finished) return { unchanged: true };
    return { ...(entry.frame ? { frame: entry.frame } : {}), ...(entry.finished ? { finished: entry.finished } : {}) };
  }

  input(runId: string, token: string, person: string, events: LiveEvent[]): boolean {
    const entry = this.viewer(runId, token, person);
    if (!entry) return false;
    entry.events.push(...events);
    if (entry.events.length > MAX_QUEUED_EVENTS) entry.events.splice(0, entry.events.length - MAX_QUEUED_EVENTS);
    return true;
  }

  forget(runId: string): void { this.runs.delete(runId); }

  private sweep(): void {
    const cutoff = this.clock() - FORGET_MS;
    for (const [runId, entry] of this.runs) if (entry.hostSeenAt < cutoff && !(entry.viewer && entry.viewer.seenAt >= cutoff)) this.runs.delete(runId);
  }
}

/**
 * Ends a wait for a person when its day is over (§5.5), whether or not the credential host is still sending pictures.
 * Timers live in this process: they are set again whenever the API sees a waiting Run (a picture from the host, the
 * Run being opened, the wait starting), and a wait already past its day ends at once.
 */
export const EXPIRY_SLACK_MS = 2000;
export class HumanStepExpiry {
  private readonly timers = new Map<string, { expiresAt: string; timer: ReturnType<typeof setTimeout> }>();
  constructor(private readonly clock: () => number = Date.now) {}

  /** `expire` ends the wait; it is called once, at `expiresAt`, unless the Run is watched again with another time. */
  watch(runId: string, expiresAt: string, expire: () => Promise<void>): void {
    if (this.timers.get(runId)?.expiresAt === expiresAt) return;
    this.cancel(runId);
    // A little late on purpose: a timer that fires a moment early (the wall clock was adjusted) would be refused as
    // 「还没到一天」 and not tried again.
    const delay = Math.max(0, Date.parse(expiresAt) - this.clock()) + EXPIRY_SLACK_MS;
    if (!Number.isFinite(delay)) return;
    const timer = setTimeout(() => {
      this.timers.delete(runId);
      void expire().catch(() => undefined);
    }, Math.min(delay, 2 ** 31 - 1));
    timer.unref?.();
    this.timers.set(runId, { expiresAt, timer });
  }

  cancel(runId: string): void {
    const entry = this.timers.get(runId);
    if (entry) { clearTimeout(entry.timer); this.timers.delete(runId); }
  }

  close(): void { for (const runId of [...this.timers.keys()]) this.cancel(runId); }
}
