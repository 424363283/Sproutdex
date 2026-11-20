import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Drawer, Space, Spin, Tabs, notification } from 'antd';
import { ArrowLeft, Bell, Mail, Megaphone, Wallet, type LucideIcon } from 'lucide-react';
import type { EIP1193Provider } from 'viem';
import type { FundingProvider } from './funding';
import { EmptyState } from './empty-state';
import { usePublicTopic } from './public-push';
import { NETWORK_LABELS, type Address, type LiveMode } from './types';
import { matchesWalletSession, verifyWalletSession, walletSessionChange, walletSessionRequest } from './wallet-session';

type Announcement = { id: string; title: string; body?: string; publishedAt: string; version: string };
type InboxMessage = { id: string; title: string; body: string; sentAt: string };
type Page<T> = { items: T[]; nextCursor?: string };
type Tab = 'announcements' | 'inbox';
const clock = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const announcementToast = 'sprout:announcement';
const announcementVersion = /^\d+$/;

function wasAnnounced(version: string, previous: string | null) {
  return previous !== null && announcementVersion.test(previous) && BigInt(previous) >= BigInt(version);
}

function noticeURL(path: string, mode: LiveMode, cursor?: string) {
  const params = new URLSearchParams({ mode });
  if (cursor) params.set('cursor', cursor);
  return path + '?' + params;
}

function mergeItems<T extends { id: string }>(first: T[], second: T[]) {
  const seen = new Set(first.map(item => item.id));
  return first.concat(second.filter(item => !seen.has(item.id)));
}

function useNoticePages<T extends { id: string }>(endpoint: string | undefined, version?: string) {
  const current = useRef<AbortController | null>(null);
  const [state, setState] = useState<Page<T> & { loading?: boolean; error?: string }>({ items: [] });
  const load = useCallback((cursor?: string) => {
    current.current?.abort();
    if (!endpoint) {
      setState({ items: [] });
      return;
    }
    const request = new AbortController();
    current.current = request;
    setState(old => ({ ...old, loading: true, error: undefined }));
    const url = new URL(endpoint, location.origin);
    if (cursor) url.searchParams.set('cursor', cursor);
    void walletSessionRequest(url.pathname + url.search, request.signal).then(async response => {
      if (!response.ok) throw new Error(response.status === 401 ? '会话已失效，请重新验证钱包。' : '暂时无法读取列表。');
      const page = await response.json() as Page<T>;
      if (!Array.isArray(page.items)) throw new Error('暂时无法读取列表。');
      if (!request.signal.aborted) setState(old => ({
        items: cursor ? mergeItems(old.items, page.items) : page.items, nextCursor: page.nextCursor,
      }));
    }).catch(error => {
      if (!request.signal.aborted) setState(old => ({
        ...old, loading: false, error: error instanceof Error ? error.message : '暂时无法读取列表。',
      }));
    });
  }, [endpoint]);
  useEffect(() => {
    load();
    return () => current.current?.abort();
  }, [load, version]);
  return { ...state, retry: () => load(), more: () => { if (state.nextCursor && !state.loading) load(state.nextCursor); } };
}

function subscribeNotices(endpoint: string, kind: string, callbacks: {
  message: (data: string) => void; error?: () => void;
}) {
  if (typeof EventSource === 'undefined') return () => {};
  let stream: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 3000;
  let cursor = '';
  let closed = false;

  function connect() {
    if (closed) return;
    const url = new URL(endpoint, location.origin);
    if (cursor) url.searchParams.set('after', cursor);
    const next = new EventSource(url.pathname + url.search);
    stream = next;
    next.addEventListener('ready', (event: MessageEvent<string>) => {
      cursor = event.lastEventId || cursor;
      delay = 3000;
    });
    next.addEventListener(kind, (event: MessageEvent<string>) => {
      if (event.lastEventId && !/^\d+$/.test(event.lastEventId)) return;
      if (event.lastEventId && /^\d+$/.test(cursor) && BigInt(event.lastEventId) <= BigInt(cursor)) return;
      cursor = event.lastEventId || cursor;
      callbacks.message(event.data);
    });
    next.onerror = () => {
      if (closed || stream !== next) return;
      callbacks.error?.();
      // Network interruptions normally reconnect with Last-Event-ID. A
      // terminal HTTP error needs a new EventSource and an explicit cursor.
      if (next.readyState === EventSource.CLOSED && retry === undefined) {
        retry = setTimeout(() => { retry = undefined; connect(); }, delay);
        delay = Math.min(delay * 2, 30000);
      }
    };
  }

  connect();
  return () => {
    closed = true;
    stream?.close();
    if (retry !== undefined) clearTimeout(retry);
  };
}

function useWalletInbox(mode: LiveMode, owner?: Address) {
  const [verified, setVerified] = useState(false);
  const [live, setLive] = useState<InboxMessage[]>([]);
  const [newMessage, setNewMessage] = useState(false);
  const checkRef = useRef<(signal: AbortSignal) => Promise<void> | undefined>(() => undefined);

  useEffect(() => {
    if (!owner) return;
    const controller = new AbortController();
    let checking = false;
    async function check(signal: AbortSignal) {
      if (checking) return;
      checking = true;
      try {
        const result = await walletSessionRequest('/v1/session', signal);
        if (signal.aborted) return;
        if (result.status === 401) setVerified(false);
        else if (result.ok && owner) {
          const valid = matchesWalletSession(await result.json(), mode, owner);
          if (!signal.aborted) setVerified(valid);
        }
      } catch {
        // A transient network error leaves the active connection free to retry.
      } finally {
        checking = false;
      }
    }
    function refresh() { void check(controller.signal); }
    checkRef.current = check;
    refresh();
    window.addEventListener(walletSessionChange, refresh);
    return () => {
      controller.abort();
      window.removeEventListener(walletSessionChange, refresh);
    };
  }, [mode, owner]);

  useEffect(() => {
    if (!verified) {
      setLive([]);
      setNewMessage(false);
      return;
    }
    const controller = new AbortController();
    const close = subscribeNotices(noticeURL('/v1/inbox/stream', mode), 'inbox.message', {
      message(data) {
        try {
          const item = JSON.parse(data) as InboxMessage;
          if (typeof item.id !== 'string' || typeof item.title !== 'string' || typeof item.body !== 'string') return;
          setLive(items => mergeItems([item], items).slice(0, 50));
          setNewMessage(true);
        } catch { /* Ignore malformed frames. */ }
      },
      error() { void checkRef.current(controller.signal); },
    });
    return () => { controller.abort(); close(); };
  }, [mode, verified]);

  return { verified, setVerified, live, newMessage, markSeen: () => setNewMessage(false) };
}

export default function NoticeCenter({ mode, owner, getProvider, onConnect }: {
  mode: LiveMode; owner?: Address; getProvider: FundingProvider; onConnect: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>('announcements');
  const [newAnnouncement, setNewAnnouncement] = useState(false);
  const [announcementID, setAnnouncementID] = useState<string>();
  const [announcement, setAnnouncement] = useState<Announcement>();
  const [detailError, setDetailError] = useState<string>();
  const [inboxItem, setInboxItem] = useState<InboxMessage>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [signing, setSigning] = useState(false);
  const [signError, setSignError] = useState<string>();
  const presented = useRef<string | null>(null);
  const version = usePublicTopic('announcements');
  const [notify, notificationHolder] = notification.useNotification({ placement: 'bottomRight', bottom: 16, duration: 6, maxCount: 1 });
  const announcements = useNoticePages<Announcement>(version ? noticeURL('/v1/announcements', mode) : undefined, version);
  const inbox = useWalletInbox(mode, owner);
  const history = useNoticePages<InboxMessage>(open && tab === 'inbox' && historyOpen && inbox.verified
    ? noticeURL('/v1/inbox', mode) : undefined);

  const latestAnnouncement = announcements.items[0];
  useEffect(() => {
    if (!latestAnnouncement || !announcementVersion.test(latestAnnouncement.version)) return;
    const { id, title, version } = latestAnnouncement;
    if (wasAnnounced(version, presented.current)) return;
    presented.current = version;
    try {
      const storageKey = 'sprout:announcement-version:' + mode;
      if (wasAnnounced(version, localStorage.getItem(storageKey))) return;
      localStorage.setItem(storageKey, version);
    } catch { /* Keep deduplicating for this page when storage is unavailable. */ }

    if (!open || tab !== 'announcements') setNewAnnouncement(true);
    notify.open({
      key: announcementToast,
      className: 'announcement-toast',
      role: 'status',
      icon: <Megaphone size={18} aria-hidden="true" />,
      title: '新公告',
      description: title,
      actions: <Button type="link" size="small" onClick={() => {
        notify.destroy(announcementToast);
        setOpen(true);
        setTab('announcements');
        setNewAnnouncement(false);
        setAnnouncementID(id);
        setInboxItem(undefined);
        setHistoryOpen(false);
      }}>查看公告</Button>,
    });
  }, [latestAnnouncement, mode, notify, open, tab]);

  useEffect(() => {
    if (!announcementID) return;
    const request = new AbortController();
    setAnnouncement(undefined);
    setDetailError(undefined);
    void walletSessionRequest(noticeURL('/v1/announcements/' + encodeURIComponent(announcementID), mode), request.signal)
      .then(async response => {
        if (!response.ok) throw new Error(response.status === 404 ? '此公告已撤下。' : '暂时无法加载公告。');
        const item = await response.json() as Announcement;
        if (!request.signal.aborted) setAnnouncement(item);
      }).catch(error => {
        if (!request.signal.aborted) setDetailError(error instanceof Error ? error.message : '暂时无法加载公告。');
      });
    return () => request.abort();
  }, [announcementID, mode, version]);

  useEffect(() => {
    if (!inbox.verified) setInboxItem(undefined);
  }, [inbox.verified]);

  async function activateInbox() {
    if (!owner || signing) return;
    const address = owner;
    setSigning(true);
    setSignError(undefined);
    try {
      async function activeProvider(expected?: EIP1193Provider) {
        const provider = getProvider(address);
        if (!provider || (expected && provider !== expected)) throw new Error('钱包连接已变更，请重新确认。');
        const accounts = await provider.request({ method: 'eth_accounts' });
        if (getProvider(address) !== provider || accounts[0]?.toLowerCase() !== address.toLowerCase()) {
          throw new Error('钱包地址已变更，请重新确认。');
        }
        return provider;
      }
      await verifyWalletSession(mode, address, mode === 'mainnet' ? 42161 : 421614, activeProvider);
      inbox.setVerified(true);
    } catch (error) {
      setSignError(error instanceof Error ? error.message : '钱包验证未完成，请重试。');
    } finally {
      setSigning(false);
    }
  }

  function select(value: Tab) {
    setTab(value);
    setAnnouncementID(undefined);
    setInboxItem(undefined);
    setHistoryOpen(false);
    if (value === 'announcements') setNewAnnouncement(false);
    else inbox.markSeen();
  }

  const visibleInbox = inbox.verified ? (historyOpen ? mergeItems(inbox.live, history.items) : inbox.live) : [];
  return <>
    {notificationHolder}
    <Badge dot={newAnnouncement || inbox.newMessage} color="#35d5a1" offset={[-3, 4]}>
      <Button className="notice-trigger" aria-label="通知" title="通知" icon={<Bell size={16} />}
        onClick={() => {
          setOpen(true);
          select(tab);
          if (tab === 'announcements' && announcements.error) announcements.retry();
        }} />
    </Badge>
    <Drawer title={<Space>通知 <span className="muted">{NETWORK_LABELS[mode]}</span></Space>} open={open} size="min(420px, 100vw)"
      className="notice-drawer" onClose={() => { setOpen(false); setAnnouncementID(undefined); setInboxItem(undefined); }}>
      {open && <Tabs activeKey={tab} onChange={key => select(key as Tab)} items={[
        { key: 'announcements', label: <Badge dot={newAnnouncement} offset={[5, 1]}>公告</Badge>, children:
          announcementID ? <>
            <Button type="text" icon={<ArrowLeft size={15} />} onClick={() => setAnnouncementID(undefined)}>返回公告</Button>
            {detailError ? <Alert type="warning" message={detailError} /> : announcement
              ? <NoticeArticle title={announcement.title} body={announcement.body ?? ''} date={announcement.publishedAt} />
              : <Spin size="small" />}
          </> : <NoticeList items={announcements.items} loading={!version || announcements.loading} error={announcements.error}
            empty="暂无公告" icon={Megaphone}
            retry={announcements.retry} more={announcements.nextCursor ? announcements.more : undefined}
            date={item => item.publishedAt} onSelect={item => setAnnouncementID(item.id)} />,
        },
        { key: 'inbox', label: <Badge dot={inbox.newMessage} offset={[5, 1]}>站内信</Badge>, children:
          !owner ? <EmptyState icon={Wallet} title="连接钱包后查看站内信"
            action={<Button onClick={onConnect}>连接钱包</Button>} /> : !inbox.verified ? <>
            <EmptyState icon={Mail} title="验证钱包后查看站内信"
              action={<Button type="primary" loading={signing} onClick={() => void activateInbox()}>验证钱包</Button>} />
            {signError && <Alert type="error" showIcon message={signError} />}
          </> : inboxItem ? <>
            <Button type="text" icon={<ArrowLeft size={15} />} onClick={() => setInboxItem(undefined)}>返回站内信</Button>
            <NoticeArticle title={inboxItem.title} body={inboxItem.body} date={inboxItem.sentAt} />
          </> : <>
            <Button className="notice-history" type="text" onClick={() => setHistoryOpen(value => !value)}>
              {historyOpen ? '仅看实时消息' : '查看历史'}
            </Button>
            <NoticeList items={visibleInbox} loading={historyOpen && history.loading} error={historyOpen ? history.error : undefined}
              empty={historyOpen ? '暂无历史站内信' : '暂无实时站内信'} icon={Mail}
              retry={history.retry} more={historyOpen && history.nextCursor ? history.more : undefined}
              date={item => item.sentAt} onSelect={setInboxItem} />
          </>,
        },
      ]} />}
    </Drawer>
  </>;
}

function NoticeArticle({ title, body, date }: { title: string; body: string; date: string }) {
  return <article className="notice-article">
    <h2>{title}</h2>
    <time dateTime={date}>{clock.format(new Date(date))}</time>
    <p>{body}</p>
  </article>;
}

function NoticeList<T extends { id: string; title: string }>({ items, loading, error, empty, icon, retry, more, date, onSelect }: {
  items: T[]; loading?: boolean; error?: string; empty: string; icon: LucideIcon; retry: () => void; more?: () => void;
  date: (item: T) => string; onSelect: (item: T) => void;
}) {
  return <div className="notice-list">
    {error && <Alert type="warning" showIcon message={error} action={<Button size="small" onClick={retry}>重试</Button>} />}
    {!loading && !error && items.length === 0 && <EmptyState icon={icon} title={empty} />}
    {items.map(item => <button type="button" className="notice-row" key={item.id} onClick={() => onSelect(item)}>
      <span>{item.title}</span>
      <time dateTime={date(item)}>{clock.format(new Date(date(item)))}</time>
    </button>)}
    {loading && <Spin size="small" />}
    {more && <Button block disabled={loading} onClick={more}>加载更多</Button>}
  </div>;
}
