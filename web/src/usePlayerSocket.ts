import { useEffect, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { NotificationInfo, PlayerState, RecordingActive } from "./api";
import { addNotification, loadRecentNotifications } from "./useNotifications";

/** Recorder-side live events pushed over the same guild websocket. */
export type RecorderEvent =
  | { type: "recording_state"; state: RecordingActive | null }
  | { type: "recording_speaking"; user_id: string; username: string; speaking: boolean }
  | { type: "recording_draft"; recording_id: number; segments: import("./api").DraftSegment[] };

interface SocketEntry {
  ws: WebSocket | null;
  open: boolean;
  listeners: Set<() => void>;
  retryTimer: number | null;
  retries: number;
  recorderListeners: Set<(e: RecorderEvent) => void>;
}

const sockets = new Map<string, SocketEntry>();
const clients = new Map<string, QueryClient>();

function entryFor(gid: string): SocketEntry {
  let entry = sockets.get(gid);
  if (!entry) {
    entry = {
      ws: null,
      open: false,
      listeners: new Set(),
      retryTimer: null,
      retries: 0,
      recorderListeners: new Set(),
    };
    sockets.set(gid, entry);
  }
  return entry;
}

function notify(entry: SocketEntry) {
  entry.listeners.forEach((fn) => fn());
}

function connect(gid: string) {
  const entry = entryFor(gid);
  if (entry.ws || entry.retryTimer !== null) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/api/guilds/${gid}/player/ws`);
  entry.ws = ws;
  ws.onopen = () => {
    entry.open = true;
    entry.retries = 0;
    notify(entry);
  };
  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data) as
        | { type: "state"; state: PlayerState }
        | { type: "notification"; notification: NotificationInfo }
        | RecorderEvent;
      if (msg.type === "state") {
        // Hand the snapshot to react-query: every usePlayerState reader
        // updates without an HTTP round-trip.
        clients.get(gid)?.setQueryData(["player", gid], msg.state);
      } else if (msg.type === "notification") {
        const n = msg.notification;
        addNotification({
          ...n,
          id: n.id ?? -Date.now(),
          created_at: n.created_at ?? new Date().toISOString(),
        });
      } else if (
        msg.type === "recording_state" ||
        msg.type === "recording_speaking" ||
        msg.type === "recording_draft"
      ) {
        if (msg.type === "recording_state") {
          clients.get(gid)?.setQueryData(["recording-active", gid], msg.state);
          clients.get(gid)?.invalidateQueries({ queryKey: ["recordings", gid] });
        }
        entry.recorderListeners.forEach((fn) => fn(msg as RecorderEvent));
      }
    } catch {
      // Malformed frame: ignore, the connection stays up.
    }
  };
  ws.onclose = () => {
    entry.ws = null;
    entry.open = false;
    notify(entry);
    // Reconnect with capped backoff; the polling fallback covers gaps.
    const delay = Math.min(1000 * 2 ** entry.retries, 15000);
    entry.retries += 1;
    entry.retryTimer = window.setTimeout(() => {
      entry.retryTimer = null;
      connect(gid);
    }, delay);
  };
  ws.onerror = () => ws.close();
}

/** Live connection to the guild's player channel: pushes state snapshots
    into the react-query cache and notification events into the bell store.
    The socket survives unmounts; polling slows down while it is open. */
export function usePlayerSocket(gid: string) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!gid) return;
    clients.set(gid, queryClient);
    connect(gid);
    loadRecentNotifications();
  }, [gid, queryClient]);
}

/** Subscribe to recorder-side live events (state changes, speaking,
    draft transcript segments) carried over the same guild websocket. */
export function useRecorderEvents(gid: string, handler: (e: RecorderEvent) => void) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!gid) return;
    clients.set(gid, queryClient);
    const entry = entryFor(gid);
    entry.recorderListeners.add(handler);
    connect(gid);
    return () => {
      entry.recorderListeners.delete(handler);
    };
  }, [gid, handler, queryClient]);
}

/** Fire-and-forget send over the guild socket (draft opt-in lives here). */
export function sendRecorderCommand(gid: string, payload: Record<string, unknown>) {
  const entry = entryFor(gid);
  if (entry.ws && entry.ws.readyState === WebSocket.OPEN) {
    entry.ws.send(JSON.stringify(payload));
  }
}

/** Reactive "socket open" flag for slowing the polling fallback down. */
export function useSocketOpen(gid: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const entry = entryFor(gid);
      entry.listeners.add(cb);
      return () => entry.listeners.delete(cb);
    },
    () => entryFor(gid).open,
    () => false,
  );
}
