import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { LiveMode } from './types';

type Topics = Record<string, string>;
type PushState = { generation: number; versions: Topics };
const PublicPush = createContext<PushState>({ generation: 0, versions: {} });
const topicName = /^[a-z][a-z0-9.-]{0,63}$/;
const revisionNumber = /^\d+$/;

export function usePublicTopic(topic: string) {
  const { generation, versions } = useContext(PublicPush);
  return generation ? generation + '/' + (versions[topic] ?? '0') : undefined;
}

export function PublicPushProvider({ mode, children }: { mode?: LiveMode; children: ReactNode }) {
  const [state, setState] = useState<PushState>({ generation: 0, versions: {} });
  useEffect(() => {
    if (!mode) return;
    const url = new URL('/v1/push/ws', location.origin);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('mode', mode);
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    let handshake: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let generation = 0;
    let versions: Topics = {};
    let disposed = false;
    const initial = setTimeout(() => { generation++; flush(); }, 450);

    function flush() {
      clearTimeout(initial);
      if (refresh !== undefined) return;
      refresh = setTimeout(() => {
        refresh = undefined;
        setState({ generation, versions });
      }, 150);
    }

    function connect() {
      const connection = new WebSocket(url);
      socket = connection;
      handshake = setTimeout(() => connection.close(), 8000);
      connection.onmessage = event => {
        if (disposed || connection !== socket || typeof event.data !== 'string') return;
        try {
          const data = JSON.parse(event.data);
          if (data?.mode !== mode) return;
          if (data.type === 'ready') {
            clearTimeout(handshake);
            attempt = 0;
            generation++;
            versions = Object.fromEntries(Object.entries(data.versions ?? {}).filter(([topic, revision]) =>
              topicName.test(topic) && typeof revision === 'string' && revisionNumber.test(revision))) as Topics;
            // Resync the list after a reconnect, including missed publications.
            flush();
          } else if (data.type === 'public.changed' && typeof data.topic === 'string' && topicName.test(data.topic)
            && typeof data.version === 'string' && revisionNumber.test(data.version) && data.version !== versions[data.topic]) {
            versions = { ...versions, [data.topic]: data.version };
            flush();
          }
        } catch { /* Ignore malformed WebSocket messages. */ }
      };
      connection.onclose = () => {
        clearTimeout(handshake);
        if (!disposed) retry = setTimeout(connect, Math.min(1000 * 2 ** attempt++, 20_000) + Math.random() * 500);
      };
    }

    connect();
    return () => {
      disposed = true;
      clearTimeout(initial);
      clearTimeout(retry);
      clearTimeout(refresh);
      clearTimeout(handshake);
      socket.onclose = null;
      socket.close();
    };
  }, [mode]);
  return <PublicPush.Provider value={state}>{children}</PublicPush.Provider>;
}
