import { useEffect, useState, type MouseEventHandler } from 'react';

const pages = ['trade', 'events', 'predictions', 'account'] as const;
type Page = (typeof pages)[number];

function pageName(value: string) {
  return pages.find(page => page === value);
}

function legacyPage() {
  return location.pathname === '/' ? pageName(location.hash.slice(1)) : undefined;
}

function currentPage(): Page {
  return legacyPage() ?? pageName(location.pathname.replace(/^\/|\/$/g, '')) ?? 'trade';
}

export function useTerminalNavigation() {
  const [page, setPage] = useState(currentPage);
  const [search, setSearch] = useState(() => location.search);
  useEffect(() => {
    function sync() {
      const legacy = legacyPage();
      if (legacy) history.replaceState(history.state, '', '/' + legacy + location.search);
      setPage(currentPage());
      setSearch(location.search);
    }
    function onHistory() {
      sync();
      window.scrollTo(0, 0);
    }
    sync();
    window.addEventListener('popstate', onHistory);
    window.addEventListener('hashchange', onHistory);
    return () => {
      window.removeEventListener('popstate', onHistory);
      window.removeEventListener('hashchange', onHistory);
    };
  }, []);

  const followPageLink: MouseEventHandler<HTMLElement> = event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const destination = event.currentTarget.getAttribute('href');
    if (!destination?.startsWith('/') || destination.startsWith('//')) return;
    const url = new URL(destination, location.href);
    const next = pageName(url.pathname.slice(1));
    if (!next || url.origin !== location.origin || url.pathname !== '/' + next) return;
    event.preventDefault();
    if (location.pathname + location.search + location.hash !== destination) history.pushState(null, '', destination);
    setPage(next);
    setSearch(url.search);
    window.scrollTo(0, 0);
  };
  return { page, search, followPageLink };
}
