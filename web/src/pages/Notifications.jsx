import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp, navigate } from '../App.jsx';
import { Icon, Avatar, Empty, Skeleton } from '../components/UI.jsx';
import { API } from '../lib/api.js';
import { getSocket } from '../lib/socket.js';
import { timeAgo, dayLabel } from '../lib/utils.js';

/* ===========================================================================
   Notifications
   One place that answers "did anyone like my post or Moment, and is anyone
   trying to connect with me?".

   Before this the Profile row and the Settings section both pointed at
   #/notifications, which had no case in AppShell's router and silently fell
   through to Home. So the bell counted unread rows that the person could never
   open. This page reads the same /ai/notifications feed the badge counts, and
   puts pending connection requests at the top where they can be acted on.
   ========================================================================= */

/* Each notification row stores a `type`. Map it to an icon and a colour so the
   list is scannable without reading every line. */
const KIND = {
  like: { icon: 'heart', tone: 'rose' },
  comment: { icon: 'comment', tone: 'blue' },
  reaction: { icon: 'smile', tone: 'amber' },
  moment_reaction: { icon: 'sparkles', tone: 'amber' },
  follow: { icon: 'user', tone: 'green' },
  post: { icon: 'grid', tone: 'blue' },
  contact_request: { icon: 'users', tone: 'green' },
  contact_accepted: { icon: 'check', tone: 'green' },
  call_missed: { icon: 'phone', tone: 'red' },
  call_declined: { icon: 'phone', tone: 'red' },
  call: { icon: 'phone', tone: 'green' },
};

/* Where a row should take you when tapped. Only destinations that actually
   exist in the router are used. */
const DEST = {
  like: 'explore',
  comment: 'explore',
  post: 'explore',
  reaction: 'chats',
  moment_reaction: 'moments',
  follow: 'people',
  contact_request: 'people',
  contact_accepted: 'people',
  call_missed: 'calls',
  call_declined: 'calls',
  call: 'calls',
};

const isCall = (t) => t === 'call_missed' || t === 'call_declined' || t === 'call';

export default function Notifications() {
  const { notify } = useApp();
  const [items, setItems] = useState(null);
  const [requests, setRequests] = useState([]);
  const [tab, setTab] = useState('all');
  const [busy, setBusy] = useState({});

  const load = useCallback(async () => {
    try {
      const [n, rq] = await Promise.all([
        API.notifications(),
        API.contactRequests().catch(() => ({ incoming: [] })),
      ]);
      setItems(n.notifications || []);
      setRequests(rq.incoming || []);
    } catch (e) {
      notify?.(e.message || 'Could not load notifications.', 'err');
      setItems([]);
    }
  }, [notify]);

  useEffect(() => { load(); }, [load]);

  /* New activity should appear without a refresh, and the badge in AppShell
     listens to the same events. */
  useEffect(() => {
    const s = getSocket();
    if (!s) return;
    const h = () => load();
    const evs = ['notification:new', 'notification', 'contact:request', 'contact:accepted', 'post:new', 'call:missed'];
    evs.forEach((ev) => s.on(ev, h));
    return () => evs.forEach((ev) => s.off(ev, h));
  }, [load]);

  const unread = useMemo(() => (items || []).filter((n) => !n.read).length, [items]);

  const markAll = async () => {
    try {
      await API.readNotifications();
      setItems((list) => (list || []).map((n) => ({ ...n, read: true })));
      window.dispatchEvent(new CustomEvent('azolve:badges'));
    } catch (e) {
      notify?.(e.message || 'Could not mark notifications read.', 'err');
    }
  };

  const clearAll = async () => {
    try {
      await API.clearNotifications();
      setItems([]);
      window.dispatchEvent(new CustomEvent('azolve:badges'));
      notify?.('Notifications cleared', 'ok');
    } catch (e) {
      notify?.(e.message || 'Could not clear notifications.', 'err');
    }
  };

  const open = async (n) => {
    if (!n.read) {
      setItems((list) => (list || []).map((x) => (x.id === n.id ? { ...x, read: true } : x)));
      API.readNotifications().catch(() => {});
      window.dispatchEvent(new CustomEvent('azolve:badges'));
    }
    const to = DEST[n.type];
    if (!to) return;
    if (n.type === 'follow' && n.actor?.username) return navigate('profile', n.actor.username);
    navigate(to);
  };

  const respond = async (rq, action) => {
    setBusy((b) => ({ ...b, [rq.requestId]: true }));
    try {
      await API.respondContact(rq.requestId, action);
      setRequests((list) => list.filter((x) => x.requestId !== rq.requestId));
      notify?.(action === 'accept' ? `You are now connected with ${rq.user?.displayName || 'them'}` : 'Request declined', 'ok');
      window.dispatchEvent(new CustomEvent('azolve:badges'));
      load();
    } catch (e) {
      notify?.(e.message || 'Could not respond to that request.', 'err');
    } finally {
      setBusy((b) => { const n = { ...b }; delete n[rq.requestId]; return n; });
    }
  };

  const visible = useMemo(() => {
    /* A pending request is already shown as an actionable card at the top, so
       its notification row would just repeat it. Drop the duplicate. */
    const pending = new Set(requests.map((r) => r.user?.id).filter(Boolean));
    const list = (items || []).filter((n) => !(n.type === 'contact_request' && pending.has(n.actor?.id)));
    if (tab === 'connections') return list.filter((n) => n.type === 'contact_request' || n.type === 'contact_accepted' || n.type === 'follow');
    if (tab === 'activity') return list.filter((n) => !isCall(n.type) && n.type !== 'contact_request' && n.type !== 'contact_accepted' && n.type !== 'follow');
    if (tab === 'calls') return list.filter((n) => isCall(n.type));
    return list;
  }, [items, tab, requests]);

  /* Group by day so a long feed stays readable. */
  const groups = useMemo(() => {
    const out = [];
    let label = null;
    visible.forEach((n) => {
      const d = dayLabel(n.created_at);
      if (d !== label) { label = d; out.push({ label: d, rows: [] }); }
      out[out.length - 1].rows.push(n);
    });
    return out;
  }, [visible]);

  return (
    <div className="ux-screen">
      <div className="ux-scroll">
        <header className="ux-feed-head">
          <div>
            <h1 className="ux-feed-h1">Notifications</h1>
            <p className="ux-set-sub">
              {unread > 0 ? `${unread} unread` : 'Likes, comments, connections and calls'}
            </p>
          </div>
          <div className="acts">
            {unread > 0 && (
              <button className="ux-round" onClick={markAll} title="Mark all read" aria-label="Mark all read">
                <Icon name="checkcheck" size={18} />
              </button>
            )}
            {(items || []).length > 0 && (
              <button className="ux-round" onClick={clearAll} title="Clear all" aria-label="Clear all">
                <Icon name="trash" size={18} />
              </button>
            )}
          </div>
        </header>

        <div className="ux-filters" style={{ padding: '14px 20px 0' }}>
          {[
            { id: 'all', label: 'All' },
            { id: 'connections', label: 'Connections' },
            { id: 'activity', label: 'Activity' },
            { id: 'calls', label: 'Calls' },
          ].map((t) => (
            <button key={t.id} className={`ux-filter ${tab === t.id ? 'on' : ''}`} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
        </div>

        {/* Pending connection requests are actionable, so they sit above the
            feed rather than being buried in it. */}
        {requests.length > 0 && (
          <>
            <div className="ux-sub">Wants to connect <span>{requests.length}</span></div>
            <div className="ux-people-list">
              {requests.map((rq) => {
                const from = rq.user || {};
                return (
                  <div key={rq.requestId} className="ux-person">
                    <button className="ux-person-main" onClick={() => from.username && navigate('profile', from.username)}>
                      <Avatar user={from} size={44} showStatus online={from.online} />
                      <span style={{ minWidth: 0 }}>
                        <b>{from.displayName || 'Someone'}</b>
                        <small>{rq.note ? `“${rq.note}”` : `@${from.username || 'user'} · wants to connect`}</small>
                      </span>
                    </button>
                    <div className="ux-person-acts">
                      <button className="ux-tiny ghost" disabled={!!busy[rq.requestId]} onClick={() => respond(rq, 'decline')}>Decline</button>
                      <button className="ux-tiny primary" disabled={!!busy[rq.requestId]} onClick={() => respond(rq, 'accept')}>
                        {busy[rq.requestId] ? '…' : 'Accept'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}

        {items === null && (
          <div className="ux-people-list">
            {[1, 2, 3, 4].map((i) => <Skeleton key={i} h={64} r={18} />)}
          </div>
        )}

        {items !== null && visible.length === 0 && requests.length === 0 && (
          <Empty
            icon="bell"
            title="Nothing yet"
            text={tab === 'all'
              ? 'Likes on your posts and Moments, connection requests and missed calls will show up here.'
              : 'Nothing in this tab yet.'}
          />
        )}

        {groups.map((g) => (
          <div key={g.label}>
            <div className="ux-sub">{g.label}</div>
            <div className="ux-notif-list">
              {g.rows.map((n) => {
                const k = KIND[n.type] || { icon: 'bell', tone: 'grey' };
                return (
                  <button
                    key={n.id}
                    className={`ux-notif ${n.read ? '' : 'unread'}`}
                    onClick={() => open(n)}
                  >
                    <span className={`ux-notif-ic ${k.tone}`}>
                      <Icon name={k.icon} size={17} />
                    </span>
                    <span className="ux-notif-main">
                      <span className="tx">{n.text || 'New activity'}</span>
                      <span className="mt">
                        {n.actor?.displayName ? `${n.actor.displayName} · ` : ''}{timeAgo(n.created_at)}
                      </span>
                    </span>
                    {!n.read && <i className="ux-notif-dot" aria-label="unread" />}
                    {n.actor && <Avatar user={n.actor} size={34} />}
                  </button>
                );
              })}
            </div>
          </div>
        ))}

        <div style={{ height: 24 }} />
      </div>
    </div>
  );
}
