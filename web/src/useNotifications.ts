import { useSyncExternalStore } from "react";
import { api, type NotificationInfo } from "./api";

const MAX_ITEMS = 50;
const LAST_SEEN_KEY = "ui.notifLastSeen";

let items: NotificationInfo[] = [];
let loaded = false;
const listeners = new Set<() => void>();
// useSyncExternalStore requires a cached snapshot object: a fresh object on
// every getSnapshot call sends React into an infinite re-render (#185).
let snapshot = { items, unread: 0, loaded };

function parseUtcMs(ts: string): number {
  const normalized = ts.endsWith("Z") || ts.includes("+") ? ts : `${ts}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function recompute() {
  const cut = Number(localStorage.getItem(LAST_SEEN_KEY) ?? 0);
  const unread = items.filter((n) => n.created_at && parseUtcMs(n.created_at) > cut).length;
  snapshot = { items, unread, loaded };
}

function emit() {
  recompute();
  listeners.forEach((fn) => fn());
}

/** Client-side unread rule: everything newer than the last "mark read". */
export function useNotifications() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => snapshot,
    () => snapshot,
  );
}

export async function loadRecentNotifications() {
  if (loaded) return;
  loaded = true;
  try {
    const fetched = await api.notifications();
    const seen = new Set(items.map((x) => x.id));
    items = [...items, ...fetched.filter((x) => !seen.has(x.id))].slice(0, MAX_ITEMS);
    emit();
  } catch {
    loaded = false;
  }
}

export function addNotification(n: NotificationInfo) {
  items = [n, ...items.filter((x) => x.id !== n.id)].slice(0, MAX_ITEMS);
  emit();
}

export function markAllRead() {
  localStorage.setItem(LAST_SEEN_KEY, String(Date.now()));
  emit();
}

/** "Clear all": wipes the shared log server-side and empties the local
    list (the last-seen marker moves with it so the badge stays empty). */
export async function clearAllNotifications() {
  items = [];
  localStorage.setItem(LAST_SEEN_KEY, String(Date.now()));
  emit();
  await api.clearNotifications().catch(() => undefined);
}
