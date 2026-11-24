export type AccessMockTier = "owner" | "admin" | "member" | "guest";

export interface Me {
  discord_id: string;
  username: string;
  global_name: string;
  avatar_url: string;
  is_superadmin: boolean;
  /** Super-admin testing override: guild id -> pretended tier. */
  access_mock?: Record<string, AccessMockTier>;
}

/** One personal API key of the current user (the userscript's credential).
    The raw key is only ever returned by createApiToken, never listed. */
export interface ApiTokenInfo {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
}

export type GuildSection = keyof GuildBrief["access"];

export interface GuildBrief {
  id: string;
  name: string;
  icon: string | null;
  is_admin: boolean;
  /** Owner-level trust: section access matrix and the panel admin list. */
  is_owner?: boolean;
  is_superadmin?: boolean;
  access: {
    player: boolean;
    manage: boolean;
    stats: boolean;
    posts: boolean;
    moderation: boolean;
    recordings: boolean;
  };
  /** Which sections the BOT can perform on this server. Missing on stale
      cached payloads; a false here is the reason access is false. */
  bot_access?: Partial<Record<GuildSection, boolean>>;
}

/** Single source of truth for section availability, shared by the home
    cards and the sidebar so the two can never disagree. The API already
    bakes the super-admin shortcut and any access mock into the flags. */
export function guildAllows(guild: GuildBrief, section: GuildSection): boolean {
  return !!guild.access?.[section];
}

/** Tooltip for a disabled section: user rights vs the bot's permissions. */
export function guildSectionHint(guild: GuildBrief, section: GuildSection): string {
  if (guildAllows(guild, section)) return "";
  return guild.bot_access?.[section] === false
    ? "The bot is missing Discord permissions on this server"
    : "You don't have access to this section";
}

export interface ModerationWarning {
  id: number;
  user_id: string;
  user_name: string;
  issuer_id: string | null;
  issuer_name: string;
  reason: string;
  created_at: string;
}

export interface ModerationAction {
  action: string;
  actor_id: string | null;
  details: Record<string, unknown>;
  created_at: string;
}

/** Search endpoint reply with the stale-while-revalidate verdict: "fresh"
    results came from a ≤30-min cache (instant), "stale" from an older
    cached query (a forced re-search follows), "miss" from a live search. */
export interface NotificationInfo {
  id: number | null;
  guild_id: string | null;
  category: "player" | "availability";
  title: string;
  body: string;
  created_at: string | null;
}

export interface SearchResponse {
  results: TrackInfo[];
  cache: "fresh" | "stale" | "miss";
}

export interface TrackInfo {
  title: string;
  author: string | null;
  uri: string | null;
  length: number;
  artwork: string | null;
  source: string | null;
  requested_by: string;
  position?: number;
  paused?: boolean;
  encoded?: string;
  /** "hls" or "drm" when the All-search probe found a playback limit. */
  issue?: string | null;
  /** True while the next track is resolving its stream (transition). */
  loading?: boolean;
  /** Set on the lazy playlist row: open the browser for this playlist. */
  playlist_id?: number;
  /** Local library rows: the library-relative path and file facts. */
  path?: string;
  size_mb?: number;
  uploader?: string;
}

/** A file uploaded to the guild's library folder. */
export interface GuildUpload {
  path: string;
  name: string;
  size_mb: number;
  uploader: string;
}

export interface PlayerPermissions {
  volume: boolean;
  effects: boolean;
  queue_clear: boolean;
  seek: boolean;
}

export interface PlayerState {
  guild_id: string;
  guild_name: string | null;
  connected: boolean;
  channel_id: string | null;
  channel_name: string | null;
  /** Guild setting: the channel the panel preselects while not connected. */
  default_voice_channel_id?: string | null;
  volume: number;
  effect?: string;
  sleep_remaining?: number | null;
  playing: boolean;
  repeat: "off" | "one" | "all";
  current: TrackInfo | null;
  queue: TrackInfo[];
  /** Session history, newest first. */
  played: TrackInfo[];
}

export interface PlaylistTrack {
  index: number;
  title: string;
  author: string;
  length: number;
  artwork: string | null;
  uri: string | null;
}

export interface PlaylistPageInfo {
  id: number;
  title: string;
  source: string;
  total: number;
  matched: number;
  page: number;
  pages: number;
  tracks: PlaylistTrack[];
}

export interface UserPlaylistBrief {
  id: number;
  name: string;
  tracks: number;
  artwork?: string | null;
  /** Up to 4 first track artworks: the card mosaic. */
  artworks?: string[];
  created_at: string;
}

export interface UserPlaylistTrack {
  id: number;
  position: number;
  title: string;
  author: string;
  uri: string;
  source: string;
  length_ms: number;
  artwork: string | null;
}

export interface UserPlaylistFull {
  id: number;
  name: string;
  tracks: UserPlaylistTrack[];
}

export interface VoiceChannel {
  id: string;
  name: string;
  user_limit: number;
}

export interface Integrations {
  discord: { ready: boolean; user: string | null; guilds: number };
  lavalink: { host: string; connected: boolean; players: number };
  youtube: {
    reachable: boolean;
    oauth_configured?: boolean;
    refresh_token_masked?: string | null;
    error?: string;
    token_saved_in_db?: boolean;
    pot_saved_in_db?: boolean;
    last_error?: { message: string; context: Record<string, unknown>; at: string } | null;
  };
  yandexmusic: {
    configured: boolean;
    token_masked?: string | null;
    token_saved_in_db?: boolean;
  };
  vkmusic: {
    configured: boolean;
    token_masked?: string | null;
    token_saved_in_db?: boolean;
  };
}

/** Which search sources can do their job right now. Keys are the panel's
    source ids; a false entry disables the tab until the next poll. */
export interface SourceAvailability {
  [key: string]: boolean | string | null;
  all: boolean;
  yt: boolean;
  sc: boolean;
  ym: boolean;
  vk: boolean;
  radio: boolean;
  archive: boolean;
  local: boolean;
  checked_at: string | null;
}

/** Latest probe pass of the availability monitor. Statuses per service:
    2 = up, 1 = degraded (slow or recently failing), 0 = down, null = n/a. */
export interface SystemStatus {
  ts: string | null;
  bot_ready: boolean;
  statuses: Record<string, number | null>;
}

/** Uptime buckets for one range (hour | day | month). Each value is
    [epoch_seconds, up, degraded, down, na]; a bucket with 0 real samples
    is a gap (the whole app was unreachable). */
export interface AvailabilitySeries {
  bucket_seconds: number;
  values: [number, number, number, number, number][];
}

export interface AvailabilityResponse {
  range: string;
  from: number;
  to: number;
  series: Record<string, AvailabilitySeries>;
  overall: { bucket_seconds: number; values: [number, number | null][] };
  per_service: Record<string, {
    up_pct: number | null;
    degraded_pct: number | null;
    down_pct: number | null;
  }>;
}

export interface GuildSettings {
  guild: { id: string; name: string; member_count?: number };
  default_voice_channel_id: string | null;
  admin_role_ids: string[];
  admins: string[];
  autoplay_enabled: boolean;
  autoplay_query: string;
  autoplay_playlist_id: number | null;
  stats_access: string;
  posts_access: string;
  moderation_access: string;
  mod_log_channel_id: string | null;
  vote_skip: boolean;
  np_channel_id: string | null;
  volume_access: string;
  effects_access: string;
  queue_clear_access: string;
  seek_access: string;
  recordings_access: string;
}

/** One voice-call recording in the panel list. */
export interface VoiceRecordingInfo {
  id: number;
  guild_id: string;
  channel_id: string;
  started_by: string;
  started_at: string;
  ended_at: string | null;
  status: "recording" | "queued" | "transcribing" | "done" | "failed";
  error: string;
  title: string;
  duration_s: number;
  speakers?: { user_id: string; username: string; avatar_url?: string | null; is_bot?: boolean }[];
}

/** Live recording snapshot for the Recorder dock and graph. */
export interface RecordingActive {
  recording_id: number;
  guild_id: string;
  channel_id: string;
  channel_name: string;
  started_by: string;
  started_at: string;
  elapsed_s: number;
  prompt: string;
  language: string;
  participants: { user_id: string; username: string; avatar_url?: string | null }[];
  speaking: string[];
  draft_seq: number;
  size_bytes: number;
}

export interface DraftSegment {
  seq: number;
  user_id: string;
  username: string;
  offset_s: number;
  duration_s: number;
  text: string;
}

export interface TranscriptWord {
  w: string;
  start: number;
  end: number;
}

export interface TranscriptSegment {
  user_id: string;
  username: string;
  offset_s: number;
  duration_s: number;
  text: string;
  /** Per-word timecodes; absent on old recordings. */
  words?: TranscriptWord[];
}

export interface GuildStats {
  totals: {
    plays_total: number;
    plays_30d: number;
    unique_tracks: number;
    minutes_30d: number;
    minutes_total: number;
  };
  top_tracks: { title: string; author: string; source: string; plays: number }[];
  top_requesters: { name: string; plays: number }[];
  by_source: { source: string; plays: number }[];
  top_authors: { author: string; plays: number }[];
  by_day: { day: string; plays: number }[];
  recent: { title: string; author: string; source: string; requested_by: string; played_at: string }[];
}

export interface FavoriteTrackInfo {
  id: number;
  title: string;
  author: string;
  uri: string;
  source: string;
  length_ms: number;
  artwork: string | null;
  added_at: string;
}

export interface PostChannel {
  id: string;
  name: string;
  type: "text" | "forum";
}

export interface ComposerData {
  channels: PostChannel[];
  roles: { id: string; name: string; color: string | null; mentionable: boolean }[];
  users: { id: string; name: string; avatar: string | null }[];
  emojis: { name: string; id: string; animated: boolean }[];
}

async function handle<T>(resp: Response): Promise<T> {
  if (resp.status === 401) {
    if (window.location.pathname !== "/login") {
      window.location.href = "/login";
    }
    throw new Error("unauthorized");
  }
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({ detail: resp.statusText }));
    const err = new Error(body.detail ?? `HTTP ${resp.status}`) as Error & { status?: number };
    err.status = resp.status;
    throw err;
  }
  return resp.json() as Promise<T>;
}

export const api = {
  me: () => fetch("/api/auth/me").then((r) => handle<Me>(r)),

  listApiTokens: () => fetch("/api/auth/me/tokens").then((r) => handle<ApiTokenInfo[]>(r)),
  createApiToken: (label: string) =>
    fetch("/api/auth/me/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label }),
    }).then((r) => handle<{ token: string }>(r)),
  revokeApiToken: (id: string) =>
    fetch(`/api/auth/me/tokens/${id}`, { method: "DELETE" }).then((r) => handle<{ status: string }>(r)),

  logout: () => fetch("/api/auth/logout", { method: "POST" }),

  myGuilds: () => fetch("/api/auth/guilds").then((r) => handle<GuildBrief[]>(r)),

  setAccessMock: (guildId: string, tier: AccessMockTier | null) =>
    fetch("/api/auth/access-mock", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ guild_id: guildId, tier }),
    }).then((r) => handle<{ status: string }>(r)),

  playerPermissions: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/player/permissions`).then((r) => handle<PlayerPermissions>(r)),

  playerState: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/player/state`).then((r) => handle<PlayerState>(r)),

  voiceChannels: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/player/channels`).then((r) => handle<VoiceChannel[]>(r)),

  join: (guildId: string, channelId: string) =>
    fetch(`/api/guilds/${guildId}/player/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel_id: channelId }),
    }).then((r) => handle<{ connected: boolean }>(r)),

  leave: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/player/leave`, { method: "POST" }).then((r) => handle<unknown>(r)),

  notifications: () => fetch("/api/notifications?limit=40").then((r) => handle<NotificationInfo[]>(r)),

  clearNotifications: () =>
    fetch("/api/notifications", { method: "DELETE" }).then((r) => handle<{ status: string }>(r)),

  playlistPreview: (guildId: string, query: string, source = "all") =>
    fetch(`/api/guilds/${guildId}/player/playlist/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, source }),
    }).then((r) => handle<PlaylistPageInfo>(r)),

  search: (guildId: string, q: string, source: string = "yt", fresh = false, performer = false) =>
    fetch(
      `/api/guilds/${guildId}/player/search?q=${encodeURIComponent(q)}&source=${encodeURIComponent(source)}${fresh ? "&fresh=true" : ""}${performer ? "&performer=true" : ""}`,
    ).then((r) => handle<SearchResponse>(r)),

  uploadTrack: (guildId: string, file: File) => {
    const body = new FormData();
    body.append("file", file);
    return fetch(`/api/guilds/${guildId}/player/uploads`, { method: "POST", body }).then((r) =>
      handle<GuildUpload>(r),
    );
  },

  guildUploads: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/player/uploads`).then((r) => handle<GuildUpload[]>(r)),

  deleteUpload: (guildId: string, path: string) =>
    fetch(`/api/guilds/${guildId}/player/uploads/${path.split("/").map(encodeURIComponent).join("/")}`, {
      method: "DELETE",
    }).then((r) => handle<{ deleted: string }>(r)),

  enqueue: (
    guildId: string,
    body: {
      query?: string;
      encoded?: string;
      source?: string | null;
      title?: string | null;
      author?: string | null;
      length_ms?: number | null;
      artwork?: string | null;
      play_next?: boolean;
    },
  ) =>
    fetch(`/api/guilds/${guildId}/player/enqueue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) =>
      handle<{ queued: number; title: string; now_playing: boolean; preview?: PlaylistPageInfo }>(r),
    ),

  skipWithVote: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/player/skip`, { method: "POST" }).then(
      (r) => handle<{ skipped: boolean; votes: number; needed: number }>(r),
    ),

  simpleAction: (guildId: string, action: "pause" | "resume" | "skip" | "stop" | "previous") =>
    fetch(`/api/guilds/${guildId}/player/${action}`, { method: "POST" }).then((r) => handle<unknown>(r)),

  repeat: (guildId: string, mode: "off" | "one" | "all") =>
    fetch(`/api/guilds/${guildId}/player/repeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    }).then((r) => handle<{ repeat: "off" | "one" | "all" }>(r)),

  favorites: () => fetch("/api/favorites").then((r) => handle<FavoriteTrackInfo[]>(r)),

  addFavorite: (body: {
    title: string;
    author?: string;
    uri: string;
    source?: string;
    length_ms?: number;
    artwork?: string | null;
  }) =>
    fetch("/api/favorites", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => handle<{ id: number }>(r)),

  postComposer: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/posts/composer`).then((r) => handle<ComposerData>(r)),

  createPost: (guildId: string, body: { channel_id: string; text: string; title?: string }) =>
    fetch(`/api/guilds/${guildId}/posts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => handle<{ result: string }>(r)),

  removeFavorite: (id: number) =>
    fetch(`/api/favorites/${id}`, { method: "DELETE" }).then((r) => handle<{ removed: boolean }>(r)),

  moderationUsers: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/moderation/users`).then((r) =>
      handle<{ id: string; name: string; avatar: string | null }[]>(r),
    ),

  moderationWarnings: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/moderation/warnings`).then((r) => handle<ModerationWarning[]>(r)),

  moderationLog: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/moderation/log`).then((r) => handle<ModerationAction[]>(r)),

  moderationAction: (
    guildId: string,
    kind: "timeout" | "kick" | "ban",
    body: { user_id: string; reason?: string; minutes?: number; delete_days?: number },
  ) =>
    fetch(`/api/guilds/${guildId}/moderation/${kind}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => handle<Record<string, string>>(r)),

  clearQueue: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/player/queue/clear`, { method: "POST" }).then((r) =>
      handle<{ cleared: number }>(r),
    ),

  expandQueuedPlaylist: (guildId: string, index: number) =>
    fetch(`/api/guilds/${guildId}/player/queue/${index}/expand`, { method: "POST" }).then((r) =>
      handle<{ expanded: number; remaining: number; total: number }>(r),
    ),

  removeQueued: (guildId: string, index: number) =>
    fetch(`/api/guilds/${guildId}/player/queue/${index}`, { method: "DELETE" }).then((r) =>
      handle<{ removed: string }>(r),
    ),

  moveQueued: (guildId: string, from: number, to: number) =>
    fetch(`/api/guilds/${guildId}/player/queue/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from, to }),
    }).then((r) => handle<{ moved: string }>(r)),

  shuffleQueue: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/player/queue/shuffle`, { method: "POST" }).then((r) =>
      handle<{ shuffled: number }>(r),
    ),

  jumpQueued: (guildId: string, index: number) =>
    fetch(`/api/guilds/${guildId}/player/queue/jump`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index }),
    }).then((r) => handle<{ jumped: string }>(r)),

  replayPlayed: (guildId: string, position: number) =>
    fetch(`/api/guilds/${guildId}/player/played/replay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ position }),
    }).then((r) => handle<{ playing: string }>(r)),

  requeuePlayed: (guildId: string, position: number) =>
    fetch(`/api/guilds/${guildId}/player/played/requeue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ position }),
    }).then((r) => handle<{ queued: string }>(r)),

  playlistPage: (guildId: string, playlistId: number, page: number, q: string) =>
    fetch(
      `/api/guilds/${guildId}/player/playlist/${playlistId}?page=${page}&q=${encodeURIComponent(q)}`,
    ).then((r) => handle<PlaylistPageInfo>(r)),

  playlistAdd: (guildId: string, playlistId: number, indices: number[]) =>
    fetch(`/api/guilds/${guildId}/player/playlist/${playlistId}/add`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ indices }),
    }).then((r) => handle<{ added: number }>(r)),

  playlistAddAll: (guildId: string, playlistId: number) =>
    fetch(`/api/guilds/${guildId}/player/playlist/${playlistId}/add_all`, { method: "POST" }).then(
      (r) => handle<{ queued: number; remaining: number; total: number }>(r),
    ),

  playlistPlay: (guildId: string, playlistId: number, index: number) =>
    fetch(`/api/guilds/${guildId}/player/playlist/${playlistId}/play`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index }),
    }).then((r) => handle<{ playing: string }>(r)),

  myPlaylists: () => fetch("/api/playlists").then((r) => handle<UserPlaylistBrief[]>(r)),

  createUserPlaylist: (name: string) =>
    fetch("/api/playlists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }).then((r) => handle<{ id: number }>(r)),

  deleteUserPlaylist: (playlistId: number) =>
    fetch(`/api/playlists/${playlistId}`, { method: "DELETE" }).then((r) =>
      handle<{ removed: boolean }>(r),
    ),

  userPlaylist: (playlistId: number) =>
    fetch(`/api/playlists/${playlistId}`).then((r) => handle<UserPlaylistFull>(r)),

  addUserPlaylistTracks: (
    playlistId: number,
    tracks: { title?: string; author?: string; uri: string; source?: string; length_ms?: number; artwork?: string | null }[],
  ) =>
    fetch(`/api/playlists/${playlistId}/tracks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tracks }),
    }).then((r) => handle<{ added: number; skipped: number }>(r)),

  removeUserPlaylistTrack: (playlistId: number, trackId: number) =>
    fetch(`/api/playlists/${playlistId}/tracks/${trackId}`, { method: "DELETE" }).then((r) =>
      handle<{ removed: boolean }>(r),
    ),

  playUserPlaylistTrack: (guildId: string, playlistId: number, index: number) =>
    fetch(`/api/guilds/${guildId}/player/myplaylist/${playlistId}/play`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index }),
    }).then((r) => handle<{ playing: string }>(r)),

  queueFavorites: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/player/favorites/queue`, { method: "POST" }).then(
      (r) => handle<{ queued: number }>(r),
    ),

  queueUserPlaylist: (guildId: string, playlistId: number, shuffle = false) =>
    fetch(`/api/guilds/${guildId}/player/myplaylist/${playlistId}/queue${shuffle ? "?shuffle=true" : ""}`, {
      method: "POST",
    }).then((r) => handle<{ queued: number }>(r)),

  queueUserPlaylistTrack: (guildId: string, playlistId: number, index: number) =>
    fetch(`/api/guilds/${guildId}/player/myplaylist/${playlistId}/queue/${index}`, {
      method: "POST",
    }).then((r) => handle<{ queued: number }>(r)),

  volume: (guildId: string, volume: number) =>
    fetch(`/api/guilds/${guildId}/player/volume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ volume }),
    }).then((r) => handle<{ volume: number }>(r)),

  setEffect: (guildId: string, name: string) =>
    fetch(`/api/guilds/${guildId}/player/effects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }).then((r) => handle<{ effect: string }>(r)),

  setSleep: (guildId: string, minutes: number | null) =>
    fetch(`/api/guilds/${guildId}/player/sleep`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ minutes }),
    }).then((r) => handle<{ sleep_remaining: number | null }>(r)),

  lyrics: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/player/lyrics`).then((r) =>
      handle<{ synced: [number, string][]; plain: string | null }>(r),
    ),

  saveQueueAsPlaylist: (guildId: string, name: string) =>
    fetch(`/api/playlists/from-queue/${guildId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }).then((r) => handle<{ saved: number; total: number }>(r)),

  importPlaylist: (body: { name: string; url: string; source: string }) =>
    fetch("/api/playlists/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => handle<{ imported: number; total: number }>(r)),

  seek: (guildId: string, position: number) =>
    fetch(`/api/guilds/${guildId}/player/seek`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ position }),
    }).then((r) => handle<unknown>(r)),

  guildStats: (guildId: string) =>
    fetch(`/api/admin/guilds/${guildId}/stats`).then((r) => handle<GuildStats>(r)),

  guildRecordings: (
    guildId: string,
    filters?: {
      status?: string;
      started_after?: string;
      started_before?: string;
      min_duration_s?: number;
      max_duration_s?: number;
      participant?: string;
      search?: string;
      offset?: number;
    },
  ) => {
    const q = new URLSearchParams();
    if (filters) {
      for (const [k, v] of Object.entries(filters)) {
        if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
      }
    }
    return fetch(`/api/guilds/${guildId}/recordings?${q}`).then(
      (r) => handle<{ recordings: VoiceRecordingInfo[]; total: number }>(r),
    );
  },

  recorderMyChannel: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/recordings/my-channel`).then((r) =>
      handle<{ channel_id: string; channel_name: string } | null>(r),
    ),

  recordingActive: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/recordings/active`).then((r) =>
      handle<RecordingActive | null>(r),
    ),

  recordingStart: (guildId: string, channelId: string, title?: string, prompt?: string, language?: string) =>
    fetch(`/api/guilds/${guildId}/recordings/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel_id: channelId, title, prompt, language }),
    }).then((r) => handle<VoiceRecordingInfo>(r)),

  recordingStop: (guildId: string) =>
    fetch(`/api/guilds/${guildId}/recordings/stop`, { method: "POST" }).then((r) =>
      handle<VoiceRecordingInfo>(r),
    ),

  recordingDraft: (guildId: string, id: number, sinceSeq: number) =>
    fetch(`/api/guilds/${guildId}/recordings/${id}/draft?since_seq=${sinceSeq}`).then((r) =>
      handle<{ segments: DraftSegment[]; last_seq: number }>(r),
    ),

  recordingPeaks: (guildId: string, id: number, userId: string, buckets = 400) =>
    fetch(`/api/guilds/${guildId}/recordings/${id}/peaks?user_id=${encodeURIComponent(userId)}&buckets=${buckets}`).then((r) =>
      handle<{ peaks: number[]; cached: boolean }>(r),
    ),

  recordingTranscript: (guildId: string, id: number) =>
    fetch(`/api/guilds/${guildId}/recordings/${id}/transcript`).then((r) => handle<TranscriptSegment[]>(r)),

  recordingDetails: (guildId: string, id: number) =>
    fetch(`/api/guilds/${guildId}/recordings/${id}`).then((r) => handle<VoiceRecordingInfo>(r)),

  retranscribeRecording: (
    guildId: string,
    id: number,
    body?: {
      prompt?: string;
      language?: string;
    },
  ) =>
    fetch(`/api/guilds/${guildId}/recordings/${id}/retranscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    }).then((r) => handle<VoiceRecordingInfo>(r)),

  retranscribeRecordingRange: (
    guildId: string,
    id: number,
    body: {
      start_s: number;
      end_s: number;
      user_id?: string | null;
      language?: string | null;
      prompt?: string | null;
    },
  ) =>
    fetch(`/api/guilds/${guildId}/recordings/${id}/retranscribe-range`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => handle<TranscriptSegment[]>(r)),

  deleteRecording: (guildId: string, id: number) =>
    fetch(`/api/guilds/${guildId}/recordings/${id}`, { method: "DELETE" }).then((r) =>
      handle<{ status: string }>(r),
    ),

  guildSettings: (guildId: string) =>
    fetch(`/api/admin/guilds/${guildId}/settings`).then((r) => handle<GuildSettings>(r)),

  updateGuildSettings: (
    guildId: string,
    body: {
      default_voice_channel_id?: string | null;
      autoplay_enabled?: boolean;
      autoplay_query?: string;
      autoplay_playlist_id?: number | null;
      stats_access?: string;
      posts_access?: string;
      moderation_access?: string;
      mod_log_channel_id?: string | null;
      vote_skip?: boolean;
      np_channel_id?: string | null;
      clear_np_channel?: boolean;
      volume_access?: string;
      effects_access?: string;
      queue_clear_access?: string;
      seek_access?: string;
      recordings_access?: string;
    },
  ) =>
    fetch(`/api/admin/guilds/${guildId}/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => handle<GuildSettings>(r)),

  addGuildAdmin: (guildId: string, discordId: string) =>
    fetch(`/api/admin/guilds/${guildId}/admins`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ discord_id: discordId }),
    }).then((r) => handle<{ admins: string[] }>(r)),

  removeGuildAdmin: (guildId: string, discordId: string) =>
    fetch(`/api/admin/guilds/${guildId}/admins/${discordId}`, { method: "DELETE" }).then((r) =>
      handle<{ admins: string[] }>(r),
    ),

  allBotGuilds: () => fetch("/api/admin/guilds").then((r) => handle<GuildBrief[]>(r)),

  integrations: () => fetch("/api/admin/system/integrations").then((r) => handle<Integrations>(r)),

  /** Panel-wide source availability, refreshed by the backend every 5 min. */
  sources: () => fetch("/api/system/sources").then((r) => handle<SourceAvailability>(r)),

  /** Latest availability probe pass (shell status chip). */
  systemStatus: () => fetch("/api/system/status").then((r) => handle<SystemStatus>(r)),

  /** Uptime buckets for the About page. range: hour | day | month. */
  availability: (range: string) =>
    fetch(`/api/system/availability?range=${encodeURIComponent(range)}`).then((r) => handle<AvailabilityResponse>(r)),

  updateYoutubeConfig: (body: { refresh_token?: string; po_token?: string; visitor_data?: string }) =>
    fetch("/api/admin/system/youtube", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => handle<{ oauth_configured: boolean; refresh_token_masked: string; pot_saved: boolean }>(r)),

  clearYoutubePot: () =>
    fetch("/api/admin/system/youtube/pot", { method: "DELETE" }).then((r) => handle<{ cleared: boolean }>(r)),

  clearYoutubeLastError: () =>
    fetch("/api/admin/system/youtube/last-error", { method: "DELETE" }).then((r) => handle<{ cleared: boolean }>(r)),

  updateYandexToken: (accessToken: string) =>
    fetch("/api/admin/system/yandexmusic", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ access_token: accessToken }),
    }).then((r) =>
      handle<{ token_masked: string; env_updated: boolean; note: string }>(r),
    ),

  updateVkToken: (accessToken: string) =>
    fetch("/api/admin/system/vkmusic", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ access_token: accessToken }),
    }).then((r) =>
      handle<{ token_masked: string; env_updated: boolean; note: string }>(r),
    ),

  vkAuth: (login: string, password: string, code = "") =>
    fetch("/api/admin/system/vkmusic/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login, password, code }),
    }).then((r) =>
      handle<{ token_masked: string; env_updated: boolean; note: string }>(r),
    ),
};
