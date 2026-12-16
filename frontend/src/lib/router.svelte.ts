// Minimal history router. Pages are top-level paths; query strings carry filters.
export const routes = ['/', '/controls', '/energy', '/trips', '/map', '/health', '/activity', '/automation-history', '/settings', '/more'] as const;
export type Route = (typeof routes)[number] | '/login' | '/setup';

/** Scroll to #id once the page has rendered it (cards can appear after their data loads). */
let scrollToken = 0; // a newer navigation cancels an older pending scroll
function scrollToHash(hash: string) {
  const mine = ++scrollToken;
  let id = '';
  try { id = decodeURIComponent(hash.slice(1)); } catch { return; } // a malformed #link is ignored
  if (!id) return;
  const attempt = (tries: number) => {
    if (mine !== scrollToken) return;
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else if (tries > 0) setTimeout(() => attempt(tries - 1), 100);
  };
  attempt(20);
}

class Router {
  path = $state<string>(location.pathname);
  query = $state<URLSearchParams>(new URLSearchParams(location.search));

  constructor() {
    window.addEventListener('popstate', () => {
      this.path = location.pathname;
      this.query = new URLSearchParams(location.search);
      if (location.hash) scrollToHash(location.hash); // Back/Forward to a #section
      else scrollToken++;
    });
    if (location.hash) scrollToHash(location.hash);
  }

  go(path: string, replace = false) {
    const url = new URL(path, location.origin);
    const samePage = url.pathname + url.search === location.pathname + location.search;
    if (samePage && url.hash === location.hash) return;
    if (replace) history.replaceState({}, '', url);
    else history.pushState({}, '', url);
    this.path = url.pathname;
    this.query = url.searchParams;
    if (url.hash) scrollToHash(url.hash);
    else { scrollToken++; window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior }); }
  }
}

export const router = new Router();

export function link(node: HTMLAnchorElement) {
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const href = node.getAttribute('href');
    if (!href || !href.startsWith('/') || href.startsWith('/api')) return;
    e.preventDefault();
    router.go(href);
  };
  node.addEventListener('click', onClick);
  return { destroy: () => node.removeEventListener('click', onClick) };
}
