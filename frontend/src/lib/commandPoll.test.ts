import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { followCommand, isBusy, MAX_FAILURES, MAX_FOLLOW_MS, retryDelay } from './commandPoll';
import type { Command } from './types';

const cmd = (status: string) => ({ id: 7, status }) as Command;
const offline = () => Promise.reject(Object.assign(new Error('offline'), { status: 0 }));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function follow(read: (id: number) => Promise<Command>) {
  const h = { read: vi.fn(read), update: vi.fn(), giveUp: vi.fn() };
  return { ...h, stop: followCommand(7, h) };
}

describe('following a command', () => {
  it('backs off exponentially up to a limit', () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(retryDelay)).toEqual([1500, 3000, 6000, 12000, 20000, 20000, 20000]);
  });

  it('gives up once after repeated failures and then stays quiet', async () => {
    const f = follow(offline);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(f.read).toHaveBeenCalledTimes(MAX_FAILURES);
    expect(f.giveUp).toHaveBeenCalledTimes(1);
    expect(f.update).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts the count again after a successful check', async () => {
    let n = 0;
    const f = follow(() => (++n % MAX_FAILURES === 0 ? Promise.resolve(cmd(n >= 16 ? 'verified' : 'verifying')) : offline()));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(f.giveUp).not.toHaveBeenCalled();
    expect(f.update).toHaveBeenLastCalledWith(cmd('verified'));
    expect(f.read).toHaveBeenCalledTimes(16);
  });

  it('stops at a final result', async () => {
    const f = follow(() => Promise.resolve(cmd('not_verified')));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.giveUp).not.toHaveBeenCalled();
  });

  it('gives up when the server never finishes the command', async () => {
    const f = follow(() => Promise.resolve(cmd('verifying')));
    await vi.advanceTimersByTimeAsync(MAX_FOLLOW_MS + 5000);
    expect(f.giveUp).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads once more after a long sleep before giving up', async () => {
    const f = follow(() => Promise.resolve(cmd('verified')));
    vi.setSystemTime(Date.now() + 2 * MAX_FOLLOW_MS); // phone asleep: timers late, clock moved on
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.update).toHaveBeenCalledWith(cmd('verified'));
    expect(f.giveUp).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404])('does not retry a %i answer', async (status) => {
    const f = follow(() => Promise.reject(Object.assign(new Error('no'), { status })));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.giveUp).toHaveBeenCalledTimes(1);
  });

  it('ignores an answer that arrives after it was stopped', async () => {
    let answer!: (c: Command) => void;
    const f = follow(() => new Promise((r) => (answer = r)));
    await vi.advanceTimersByTimeAsync(1000);
    f.stop();
    answer(cmd('verified'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.update).not.toHaveBeenCalled();
    expect(f.giveUp).not.toHaveBeenCalled();
  });

  it('does not count an unknown or finished result as busy', () => {
    expect(isBusy(null)).toBe(false);
    expect(['sending', 'accepted', 'verifying'].map((s) => isBusy(cmd(s)))).toEqual([true, true, true]);
    expect(['unknown', 'verified', 'not_verified', 'rejected', 'error', 'done'].some((s) => isBusy(cmd(s)))).toBe(false);
  });
});
