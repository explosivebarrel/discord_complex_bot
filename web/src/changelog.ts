/**
 * Project versioning: vX.YY.ZZ — X for logic-changing redesigns, YY for
 * large feature blocks, ZZ for daily fixes. The current version is the
 * last entry of CHANGELOG; bump it with every release commit.
 */
export const BOT_VERSION = "v3.09.01";

export interface ChangelogBlock {
  version: string;
  /** ISO date of the block's last commit. */
  date: string;
  /** The commit the version lands on (the block's last commit). */
  commit: string;
  title: string;
  points: string[];
}

export const CHANGELOG: ChangelogBlock[] = [
  {
    version: "v3.09.01",
    commit: "pending",
    date: "2026-11-29",
    title: "Multi-speaker sync, reactive waveform backdrop, responsive dock & WebSocket reliability",
    points: [
      "Timeline-synchronized Opus compression & mixing: live speaker WAVs stay compact on disk while post-stop Opus encoding and multi-speaker mixing insert exact silence offsets via ffmpeg adelay",
      "Recorder visuals: participant graph spawns centered on the canvas, co-speech edges and speaking glow use string snowflake IDs, and a layered gradient waveform backdrop reacts in real time to voice RMS levels",
      "Mobile RecorderDock layout: adaptive sizing and compact controls prevent button squishing on narrow phone screens",
      "Faster live drafts & reliable WebSocket: 1.2s draft polling with hallucination filtering, socketOpen-gated draft subscription, proxy-safe Origin/Host checks, and OAuth/fetch_member fallback for guild WS auth",
      "Waveform & DB fixes: per-speaker dynamic peaks, accurate zoom scope resampling, 64-bit snowflake precision, automatic SQLite migration for duration_s/words, and security/concurrency audit fixes",
    ],
  },
  {
    version: "v3.09.00",
    commit: "ff0ae3c",
    date: "2026-11-23",
    title: "Recorder polish: physical graph, live draft quality, pagination and audio preprocessing",
    points: [
      "The participant graph is now physical: drag avatars around, co-speech links act as springs pulling people together, soft center gravity returns everything home, the current speaker glows",
      "The graph shows everyone connected to the voice channel (not only speakers); speaking is derived from packet activity, fixing the never-highlighting vertices",
      "Live drafts: faster polling (1s), the catch-up no longer re-fires on every poll tick, and pre-recording fields - title, Whisper prompt and a language pin - collapse into the dock once recording starts",
      "Post-stop audio preprocessing: per-speaker high-pass (80Hz) + EBU R128 loudness normalization (ffmpeg loudnorm) before transcription and compression - quiet and loud microphones end up at the same level",
      "Recordings library: pagination (10/25/50/100 per page with backend-backed offsets), separate scroll containers for the list and the transcript, and the filters modal rebuilt without overlapping labels",
      "Dock UX: a single REC/Stop toggle through the left edge (never disabled), playback fixed for the mixed track (?user_id=mixed), durations backfilled for older recordings",
    ],
  },
  {
    version: "v3.08.00",
    commit: "pending",
    date: "2026-11-23",
    title: "Recorder page redesign: live view, interaction graph, draft transcription and the recordings library",
    points: [
      "The Recordings page becomes the Recorder: an inner sidebar (Record / Recordings) mirroring the player, Liquid Glass dock with the REC button protruding through the left edge and a millisecond timer (HH:MM:SS.sss)",
      "Live interaction graph of the call: participants on a circle, edges grow when two people speak in the same window, the current speaker glows (real-time Discord speaking events)",
      "Instant draft transcription: a tiny-model pipeline runs while recording (opt-in toggle in the dock), draft lines stream to open panels over the guild websocket with sequence-numbered catch-up",
      "Recordings library: search + filter modal (date range, participants, duration, status), day-grouped list with durations, and a full playback view - waveform timelines with a draggable scope window, an <audio> player (mixed or per-speaker track) and a transcript that highlights the current line by playhead",
      "Actions (delete / txt / srt / retranscribe-range / rename) moved into the transcript header menu; the list API gained filters, a total count and a stored duration",
    ],
  },
  {
    version: "v3.07.03",
    commit: "8684405",
    date: "2026-11-15",
    title: "Granular range re-transcription with language selection & interactive transcript editing",
    points: [
      "Range re-transcription API: added POST /api/guilds/{id}/recordings/{id}/retranscribe-range supporting targeted time windows (up to 30 min), speaker isolation, and custom language/prompt overrides",
      "Seamless transcript replacement: replace_recording_segments_in_range cleans overlapping speech slices in database and instantly re-generates transcript.json, transcript.txt, and transcript.srt",
      "Interactive transcript UI: added 'Re-transcribe range' toolbar dialog and quick one-click segment tuning buttons on transcript lines with instant React Query cache updates",
      "Dual audio source support: streams audio ranges directly from WAV files or Opus compressed recordings using bounded in-memory buffer slices (< 1MB)",
    ],
  },
  {
    version: "v3.07.02",
    commit: "4a01194",
    date: "2026-11-15",
    title: "Storage optimization: mono PCM recording, in-memory chunk slicing & disk safety guard",
    points: [
      "Storage optimization: downmixed voice recording to mono 48kHz s16le on the fly, immediately cutting WAV file sizes in half (96 KB/s vs 192 KB/s per speaker)",
      "Zero-file chunking: eliminated writing thousands of separate WAV files into chunks/ during calls; speech activity intervals are indexed in memory with microsecond array slicing during transcription",
      "Archive cleanup: removed chunks.tar.gz generation and automated removal of temporary chunk leftovers once transcription completes",
      "Disk space safety guard: added configurable RECORDING_MIN_DISK_MB (default 2GB) preventing recordings on low storage and auto-stopping calls with administrator notification if disk space is exhausted",
      "Audio decoder resilience: wav_to_whisper_array now dynamically adapts to both mono and legacy stereo WAV files",
    ],
  },
  {
    version: "v3.07.01",
    commit: "2abf5af",
    date: "2026-11-15",
    title: "Userscript VK resolution badges & recorder bot token sanitization",
    points: [
      "Userscript v1.2.2: explicit resolution badges in the track list ('VK: direct' for instant cached stream URLs vs 'VK: resolver' for background headless resolution via vk-resolver)",
      "Bot token sanitization: automatically strips quotes, whitespace, and non-printable control characters (\\r, \\n, 0x00-0x1F, 0x7F) from RECORDER_BOT_TOKEN and DISCORD_BOT_TOKEN, preventing aiohttp header injection exceptions",
      "Recorder error recovery: proper reset of client instance and background task references on startup failure, preventing stale client locks on subsequent /record start attempts",
      "Automated test coverage: added test_clean_token_strips_control_characters_and_quotes and verified userscript v1.2.2 contract in test_api_integration",
    ],
  },
  {
    version: "v3.07.00",
    commit: "2491a1a",
    date: "2026-11-15",
    title: "Draggable userscript queue button, silent VK enqueuing, architectural refactoring & production readiness",
    points: [
      "Userscript v1.2.1: draggable floating '+ Queue' button with per-site independent position memory, viewport edge clamping and auto-update metadata (@updateURL/@downloadURL)",
      "Adaptive userscript panel: opens upward when the button is in the bottom half of the screen, and downward when dragged to the top half",
      "VK enqueue rework: removed legacy synthetic play-to-capture click workaround — adding tracks from VK is now completely silent on the page and resolves headlessly via vk-resolver",
      "Multilingual voice transcription: adaptive chunking with per-utterance language switching (smooth recognition for mixed Russian/English calls)",
      "Database & migrations: all Alembic migrations made idempotent (IF NOT EXISTS / PRAGMA checks) and added Makefile targets (build-api, migrate, run-api)",
      "Architectural refactoring: decomposed god-files (MusicService, RecorderService, Database) into focused modules (effects, playlists, sleep timer, persistence, sinks, repositories)",
      "Automated SQLite backups: daily online backups to data/backups with 7-day retention policy and automatic cleanup",
      "Queue export: download current queue as M3U playlist or plain text (GET /api/guilds/{guild_id}/player/queue/export?fmt=m3u|txt)",
      "Recording safety guard: maximum recording duration limit (default 6h, RECORDING_MAX_HOURS) with automatic graceful stop",
      "Production readiness: Docker Compose healthchecks for Lavalink, Rollup chunk splitting (vendor-react, vendor-mui), GitHub Actions CI workflow, and SSRF/header injection protections",
    ],
  },
  {
    version: "v3.06.00",
    commit: "f43902d",
    date: "2026-11-11",
    title: "Voice call recording with per-speaker transcription",
    points: [
      "/record start|stop|status: the bot records the voice call — exclusive mode, recording and music playback cannot run at the same time",
      "Exact speaker attribution without diarization: every Discord user streams their own opus source (SSRC), the recorder writes one wav per person",
      "Local transcription with faster-whisper (TRANSCRIBE_MODEL, TRANSCRIBE_LANGUAGE envs; no external API, the model downloads into data/voice/models on first use)",
      "Recordings page in the panel (Show more section): live status chips, per-line transcript [time] speaker: text, txt/srt downloads, per-speaker wav audio, delete",
      "Access gating: recordings_access (admins by default, owner-editable in Manage), the bot's voice permission is a hard limit; recording start/stop is audited and hits the notification bell",
      "Optional dedicated recorder bot (RECORDER_BOT_TOKEN): /record runs as a second user and records while the main bot plays music; without it the exclusive mode stays",
      "DAVE E2EE decryption on receive (the reason every earlier capture was noise): frames are unwrapped through the MLS session discord.py already maintains; davey pinned to 0.1.x (0.2.0 moved key updates into transitions discord.py never signals)",
      "Transcription reworked: per-utterance VAD chunks each get their own language detection (rapid ru/en/de/fr/ja switching finally transcribes), and every word carries its own timecode — shown on hover in the panel and stored in the API",
    ],
  },
  {
    version: "v3.05.00",
    commit: "0999ffb",
    date: "2026-11-10",
    title: "Playback stability, lyrics rework and the dock 'more' sheet",
    points: [
      "Dock rework: transport, favorites and repeat stay in the main row; effects, sleep timer, lyrics and add-to-playlist moved into a 'more' sheet sliding up from the bottom (Stop is back in the main row)",
      "Lyrics rework: two-column now-playing in the Yandex Music style - a toggle next to the collapse chevron, a countdown until the first line, a large highlighted active line; unsynced text renders without the fade mask",
      "Queue engine hardening: a track whose source cannot be loaded (expired VK / okcdn links, loadType errors) no longer dead-locks the queue via the in-flight guard - it is skipped with a notification and playback moves on",
      "'Track ended early' detection: streams that die mid-play (previously silent 'finished' events) are reported through notifications, measured by the wall clock since the track started",
      "Skip race fixed: duplicate track-end events (player.stop() racing the natural end) no longer advance the queue by several tracks at once",
      "Fixed the 500 on every panel enqueue (a trailing comma made a model default a tuple) and 500s during Discord outages: /auth/guilds answers 503 and sessions survive instead of being logged out",
      "Icon subset rebuilt from every string literal in the frontend (103 glyphs): ternary and map-driven names like arrow_menu_* no longer break after a rebuild; the build script verifies ligature coverage itself",
      "Liquid Glass home page: section-button lenses register correctly (the render-time ref check kept them off) and the Open player pill carries a neon accent glow while the shader warms up",
      "API integration test suite for the panel contract (enqueue shapes, player actions, settings roundtrip, outage handling) - 127 tests green",
      "Polish: round close button in external playlists, x1.5 speed visible in the effects list",
    ],
  },
  {
    version: "v3.04.00",
    commit: "4de343c",
    date: "2026-11-09",
    title: "Player QoL batch: sleep timer, voice rejoin, vote-skip, lyrics, effects, permissions",
    points: [
      "Sleep timer: fade-out and pause after 15/30/45/60 minutes or at the end of the track (dock menu, /sleep)",
      "The bot rejoins its voice channels and resumes the queues after a restart - deploys no longer drop playback",
      "Vote-skip (per-guild toggle in Manage): a skip fires when half the voice channel agrees",
      "Synced lyrics on the now-playing screen via LRCLIB (cached), click a line to seek",
      "Play next (context menus), save the queue as a personal playlist, keyboard shortcuts (Space / arrows / M)",
      "Sound effects menu in the dock: nightcore, slowed, chipmunk, deep, bass boost, underwater, 8D, robot, karaoke, x1.5 speed",
      "Now-playing announcements to a configurable text channel with pause/skip buttons; /nowplaying renders the same embed",
      "Import external playlists (Yandex Music, YouTube...) into personal playlists from the playlist view",
      "Player action permissions in Manage: volume / effects / clear queue / seek - admins, members or owner only",
      "Fixed the icon subset rebuild pipeline (ligatures were dropped, icons rendered as raw text)",
    ],
  },
  {
    version: "v3.03.10",
    commit: "ab3c6f1",
    date: "2026-11-06",
    title: "VK browser sidecar and infrastructure",
    points: [
      "Aurora mesh: god rays from blob centers - per-blob scheduled events, transparent core, dusty fading rays; mesh-only settings (glow / length / frequency)",
    ],
  },
  {
    version: "v3.03.09",
    commit: "fe12fb5",
    date: "2026-11-06",
    title: "VK browser sidecar and infrastructure",
    points: [
      "vkresolver: a logged-in headless browser resolves VK tracks the page cannot capture (signed CDN URLs, covers, anti-ban pacing with an hourly ceiling and negative caching)",
      "The frontend moved to its own nginx container (dcbot-web) with dynamic app resolution — backend rebuilds no longer break the panel",
      "VK fallback re-routed through yt-dlp after Lavalink's YouTube clients were login-walled from the server IP",
      "Fast no-access detection (~4s instead of 30-60s), clear 'Track skipped' notifications with the reason",
      "Track artwork now arrives from the sidecar / yt-dlp when the queue item has none",
      "Fixes: notification popover in the collapsed rail, FAB frost via CSS backdrop-filter (no more ghost ring on the dock), blur slider minimum 1px, negative owner ids in VK track URLs",
    ],
  },
  {
    version: "v3.02.00",
    commit: "ec31ac9",
    date: "2026-11-05",
    title: "VK Music and the userscript plugin",
    points: [
      "VK Music source: token validation on save, official-client direct auth (login/password + 2FA), serialized audio API calls to reduce antifraud risk, performer search",
      "Userscript plugin v1.0.0 - v1.1.18: personal API keys, /api/extension/queue, hover panel with page tracks per site, VK stream capture (fetch/XHR hooks, DOM scraping, play-to-capture), session log with diagnostics",
      "Extension page with the English install guide and key management",
    ],
  },
  {
    version: "v3.01.00",
    commit: "f231860",
    date: "2026-11-05",
    title: "Liquid Glass v2: a two-pass WebGL scene",
    points: [
      "One scene, two passes: procedural backdrop into a texture, then panels, lenses and the seek line composited over it",
      "Continuous panel frost via the mip pyramid, lens-over-lens z-order, warm-up pill, tint/blur/aberration tuning",
      "Aurora mesh backdrop on WebGL",
    ],
  },
  {
    version: "v3.00.00",
    commit: "f4aaf9b",
    date: "2026-11-04",
    title: "Player redesign v2: tabs, artwork, live panel",
    points: [
      "Player tabs: home / collection / history; now-playing screen; URL routes for nested views",
      "Track artwork cache everywhere a track shows; playlist cover mosaics",
      "Live panel: player-state websocket, notification bell, account menu",
      "Statistics v2: listening minutes, per-source/artist/activity charts",
      "Search cache with stale-while-revalidate; playback resync after Lavalink reconnects",
    ],
  },
  {
    version: "v2.02.00",
    commit: "55aa881",
    date: "2026-10-31",
    title: "Availability monitoring",
    points: [
      "About page with availability strips (hour/day/month), status chip deep-link, color-blind palette",
      "Auto-gating the Lavalink YouTube plugin on reachability; retry when Discord is unreachable",
      "Radio-browser search over every mirror",
    ],
  },
  {
    version: "v2.01.00",
    commit: "e922da5",
    date: "2026-10-18",
    title: "Themes and the first Liquid Glass",
    points: [
      "5 base palettes plus aurora and liquid-glass animated themes with tuning",
      "WebGL dock lens, glass tonal pills, live glass tuning dialog, superadmin effect sandbox",
      "Panel audio uploads for guild members",
    ],
  },
  {
    version: "v2.00.00",
    commit: "dd3bb1d",
    date: "2026-10-17",
    title: "MD3 shell redesign (player and navigation)",
    points: [
      "Reworked to an MD3 shell: nav drawer, queue sidebar, player bar, inset-surface frame",
      "TanStack Query data layer, skeletons, responsive player side sheet, mobile layout pass",
      "Material Symbols Rounded everywhere, unified type scale, permissions single source of truth",
    ],
  },
  {
    version: "v1.03.00",
    commit: "8e89d44",
    date: "2026-10-09",
    title: "Playlists and persistence",
    points: [
      "Playlist browser with lazy full-playlist playback and page splicing; Yandex playlist limit raised to 1000",
      "Personal playlists stored per user; queue/history/repeat persisted across restarts",
      "Queue drag and drop, jump, shuffle, previous, re-queue from history; moderation restricted to the owner",
    ],
  },
  {
    version: "v1.02.00",
    commit: "dd40655",
    date: "2026-10-07",
    title: "Feature core",
    points: [
      "Queue management, repeat modes, play history, favorites, playback statistics",
      "Autoplay radio station, post and thread publishing, local music library",
      "Lazy playlist queueing",
    ],
  },
  {
    version: "v1.01.00",
    commit: "4983bbf",
    date: "2026-10-07",
    title: "Sources and the first MD3 redesign",
    points: [
      "Radio stations, Archive.org audio, SoundCloud, Yandex Music via LavaSrc",
      "YouTube through yt-dlp; the first Material Design 3 panel pass",
    ],
  },
  {
    version: "v1.00.00",
    commit: "ef12d1d",
    date: "2026-10-06",
    title: "Core skeleton",
    points: [
      "discord.py bot + Lavalink music, FastAPI web panel with Discord OAuth2, React SPA, Docker",
      "Auth, snowflake and playback fixes; system settings page; live streams",
    ],
  },
];
