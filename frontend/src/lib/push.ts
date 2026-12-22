import { get, post } from './api';

export type PushState = 'unsupported' | 'denied' | 'off' | 'on' | 'insecure';
// Remembers that alerts were on in this browser, so it can say so when they stop.
const WANTED = 'push_wanted';
export const pushWanted = () => localStorage.getItem(WANTED) === '1';
export const forgetPush = () => localStorage.removeItem(WANTED);

export function b64ToBytes(b64: string) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export async function checkPush(): Promise<PushState> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return window.isSecureContext ? 'unsupported' : 'insecure';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await navigator.serviceWorker.getRegistration();
  let sub = await reg?.pushManager.getSubscription();
  if (sub) {
    // Alerts are on only if the server still sends to this browser with its current key. If not
    // (turned off from another device, expired, or after a restore or move), they are off and the person
    // can turn them on again; never re-register silently.
    try {
      const { public_key } = await get('/api/push/vapid');
      const want = b64ToBytes(public_key), have = new Uint8Array(sub.options.applicationServerKey || new ArrayBuffer(0));
      const keyOk = have.length === want.length && have.every((b, i) => b === want[i]);
      const known = keyOk && (await post('/api/push/known', { endpoint: sub.endpoint })).known;
      if (!known) { await sub.unsubscribe(); sub = null; }
    } catch { return 'on'; /* offline, not signed in, or a server without this check: the browser's own state */ }
  }
  if (sub) localStorage.setItem(WANTED, '1');
  return sub ? 'on' : 'off';
}

export async function enablePush(): Promise<PushState> {
  if ((await Notification.requestPermission()) !== 'granted') return 'denied';
  const reg = (await navigator.serviceWorker.getRegistration()) ?? (await navigator.serviceWorker.register('/sw.js'));
  await navigator.serviceWorker.ready;
  const { public_key } = await get('/api/push/vapid');
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(public_key) });
  await post('/api/push/subscribe', sub.toJSON());
  localStorage.setItem(WANTED, '1');
  return 'on';
}

export async function disablePush(): Promise<PushState> {
  forgetPush();
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  if (sub) {
    await post('/api/push/unsubscribe', sub.toJSON()).catch(() => {});
    await sub.unsubscribe();
  }
  return 'off';
}
