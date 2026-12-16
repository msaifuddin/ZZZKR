// Follows one already-sent command until its result is known. It only ever reads: it never sends a command again.
import type { Command } from './types';

export const FINISHED = new Set(['verified', 'not_verified', 'rejected', 'error', 'done']);
/** Local status (never sent by the server): the app stopped checking without learning the result. */
export const UNKNOWN = 'unknown';
export const UNKNOWN_MESSAGE =
  'The app could not get the result, so the command may or may not have worked. It was not sent again. Check the car before trying again.';

export const FIRST_CHECK_MS = 900;
export const POLL_MS = 1500;
export const MAX_DELAY_MS = 20_000;
export const MAX_FAILURES = 8; // in a row: about a minute and a half of waiting
export const MAX_FOLLOW_MS = 5 * 60_000; // the server itself gives a command about 90 s to be confirmed

/** True while a command is still being worked on. An unknown result is not: the person decides what to do next. */
export function isBusy(c: Command | null): boolean {
  return !!c && c.status !== UNKNOWN && !FINISHED.has(c.status);
}

/** Wait after the nth failed check in a row: 1.5 s, 3 s, 6 s, 12 s, then 20 s. */
export function retryDelay(failures: number): number {
  return Math.min(POLL_MS * 2 ** Math.max(0, failures - 1), MAX_DELAY_MS);
}

type Handlers = { read: (id: number) => Promise<Command>; update: (c: Command) => void; giveUp: () => void };

/** Starts following a command. Returns a function that stops it; nothing is reported after that. */
export function followCommand(id: number, { read, update, giveUp }: Handlers): () => void {
  const started = Date.now();
  let failures = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };
  const tick = async () => {
    let wait = POLL_MS;
    try {
      const c = await read(id);
      if (stopped) return;
      failures = 0;
      update(c);
      if (stopped) return;
      if (FINISHED.has(c.status)) return stop();
    } catch (e) {
      if (stopped) return;
      failures += 1;
      wait = retryDelay(failures);
      // Signed out, not allowed or no such command: asking again can not help.
      const permanent = [401, 403, 404].includes((e as { status?: number }).status ?? 0);
      if (permanent || failures >= MAX_FAILURES) {
        stop();
        return giveUp();
      }
    }
    if (Date.now() - started >= MAX_FOLLOW_MS) {
      stop();
      return giveUp();
    }
    timer = setTimeout(tick, wait);
  };
  timer = setTimeout(tick, FIRST_CHECK_MS);
  return stop;
}
