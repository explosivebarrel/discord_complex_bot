import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Menu,
  MenuItem,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { alpha, useTheme } from "@mui/material/styles";
import { IconMoreHoriz, IconPause, IconPlayArrow } from "../icons";
import { MsIcon } from "../MsIcon";
import { useDeleteRecording, useRetranscribeRange, useRetranscribeRecording } from "../../queries";
import type { TranscriptSegment, TranscriptWord, VoiceRecordingInfo } from "../../api";

function stamp(seconds: number): string {
  const s = Math.floor(seconds);
  return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

const PeaksContext = createContext<{ peaks: number[] }>({ peaks: [] });

/** Canvas waveform renderer: bars from a peaks array. */
function Waveform({
  peaks,
  progress,
  scope,
  variant,
  onSeek,
}: {
  peaks: number[];
  /** Playhead position 0..1. */
  progress: number;
  /** Visible window 0..1 pair (for the zoomed lower timeline). */
  scope?: [number, number];
  variant: "full" | "zoom";
  onSeek?: (fraction: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const theme = useTheme();
  const [canvasWidth, setCanvasWidth] = useState(0);

  // Redraw on container resize: the canvas pixels must track the layout.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => setCanvasWidth(canvas.clientWidth));
    ro.observe(canvas);
    setCanvasWidth(canvas.clientWidth);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w === 0 || h === 0) return;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const color = theme.palette.primary.main;
    const dim = withAlpha(color, 0.35);

    const [a, b] = variant === "zoom" && scope ? scope : [0, 1];
    const startIdx = Math.floor(a * peaks.length);
    const endIdx = Math.max(startIdx + 1, Math.ceil(b * peaks.length));
    const slice = peaks.slice(startIdx, endIdx);
    const barW = 2;
    const gap = 1;
    const barCount = Math.floor(w / (barW + gap));
    const bucket = Math.max(1, Math.ceil(slice.length / barCount));
    const mid = h / 2;

    for (let i = 0; i < barCount; i += 1) {
      const from = i * bucket;
      const to = Math.min(slice.length, (i + 1) * bucket);
      let peak = 0;
      for (let j = from; j < to; j += 1) peak = Math.max(peak, slice[j] ?? 0);
      const barH = Math.max(2, peak * (h * 0.92));
      const x = i * (barW + gap) + gap;
      const fraction = (startIdx + (i + 0.5) * bucket) / Math.max(peaks.length, 1);
      const played = fraction <= progress;
      ctx.fillStyle = played ? color : dim;
      ctx.fillRect(x, mid - barH / 2, barW, barH);
    }

    if (variant === "zoom") {
      const x = progress * w;
      ctx.fillStyle = color;
      ctx.fillRect(Math.min(Math.max(x, 0), w - 1), 0, 1.5, h);
    }
    // Full variant: two boundary lines marking the selected scope.
    if (variant === "full" && scope) {
      ctx.fillStyle = theme.palette.primary.main;
      for (const bound of scope) {
        const x = Math.min(Math.max(bound * w, 0), w - 1.5);
        ctx.fillRect(x, 0, 1.5, h);
      }
    }
  }, [peaks, progress, scope, variant, canvasWidth, theme]);

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onSeek) return;
    const rect = e.currentTarget.getBoundingClientRect();
    let fraction = (e.clientX - rect.left) / rect.width;
    if (variant === "zoom" && scope) {
      fraction = scope[0] + fraction * (scope[1] - scope[0]);
    }
    onSeek(Math.min(Math.max(fraction, 0), 1));
  };

  return (
    <canvas
      ref={canvasRef}
      onClick={onSeek ? handleClick : undefined}
      style={{
        width: "100%",
        height: variant === "full" ? 44 : 64,
        display: "block",
        cursor: onSeek ? "pointer" : "default",
        color: "inherit",
      }}
    />
  );
}

function withAlpha(color: string, alphaValue: number): string {
  if (color.startsWith("rgba")) return color;
  if (color.startsWith("rgb")) {
    const nums = color.slice(4, -1).split(",").map((s) => parseInt(s, 10));
    return `rgba(${nums[0]},${nums[1]},${nums[2]},${alphaValue})`;
  }
  return color;
}

/** Drag-select window over the full waveform. */
function ScopeSelector({ onScope }: { onScope: (s: [number, number]) => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ startX: number } | null>(null);
  const [ghost, setGhost] = useState<[number, number] | null>(null);
  const { peaks: ctxPeaks } = useContext(PeaksContext);

  const toFraction = (clientX: number) => {
    const rect = ref.current!.getBoundingClientRect();
    return Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
  };

  return (
    <Box
      ref={ref}
      sx={{ position: "relative", userSelect: "none", "& canvas": { color: "text.secondary" } }}
      onPointerDown={(e) => {
        drag.current = { startX: toFraction(e.clientX) };
        setGhost([drag.current.startX, drag.current.startX]);
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        const cur = toFraction(e.clientX);
        setGhost([Math.min(drag.current.startX, cur), Math.max(drag.current.startX, cur)]);
      }}
      onPointerUp={(e) => {
        if (!drag.current) return;
        const cur = toFraction(e.clientX);
        const lo = Math.min(drag.current.startX, cur);
        const hi = Math.max(drag.current.startX, cur);
        drag.current = null;
        setGhost(null);
        if (hi - lo > 0.02) onScope([lo, hi]);
        else onScope([0, 1]); // a click resets the scope to the full timeline
      }}
    >
      <Waveform peaks={ctxPeaks} progress={-1} variant="full" />
      {ghost && (
        <Box
          sx={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: `${ghost[0] * 100}%`,
            width: `${(ghost[1] - ghost[0]) * 100}%`,
            bgcolor: (t) => alpha(t.palette.primary.main, 0.18),
            borderLeft: "1px solid",
            borderRight: "1px solid",
            borderColor: "primary.main",
            pointerEvents: "none",
          }}
        />
      )}
    </Box>
  );
}

function audioSrcFor(guildId: string, recordingId: number, track: string): string {
  // "mixed" is a query variant: the path route types user_id as an int.
  return track === "mixed"
    ? `/api/guilds/${guildId}/recordings/${recordingId}/audio?user_id=mixed`
    : `/api/guilds/${guildId}/recordings/${recordingId}/audio/${track}`;
}

/**
 * The right panel of the Recordings tab: audio player, two timelines
 * (full scope + zoomed playhead) and the transcript with the active-line
 * highlight. Word timecodes show on hover; clicking a word/line seeks.
 */
export function TranscriptPanel({
  segments,
  peaks,
  recording,
  guildId,
}: {
  segments: TranscriptSegment[];
  peaks: number[];
  recording: VoiceRecordingInfo;
  guildId: string;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [speakers, setSpeakers] = useState<{ id: string; name: string; avatar_url?: string | null }[]>([]);
  const [track, setTrack] = useState("mixed");
  const [playing, setPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [scope, setScope] = useState<[number, number]>([0, 1]);
  const [menuOpen, setMenuOpen] = useState<{ x: number; y: number } | null>(null);
  const del = useDeleteRecording(guildId);
  const retranscribe = useRetranscribeRange(guildId);
  const retranscribeAll = useRetranscribeRecording(guildId);
  const [retranscribeOpen, setRetranscribeOpen] = useState(false);
  // Highlight mode: the current word glows as it is spoken (word timecodes)
  // or the whole phrase is boxed.
  const [wordHighlight, setWordHighlight] = useState(true);
  // Authoritative duration: priority is database recording.duration_s,
  // then max segment end timestamp, and only if neither is present fallback to audio metadata.
  const storedDuration = recording.duration_s > 0 ? recording.duration_s : 0;
  const segmentsEnd = useMemo(
    () => Math.max(...segments.map((s) => s.offset_s + s.duration_s), 0),
    [segments],
  );
  const durationS = Math.max(storedDuration, segmentsEnd, duration > 0 ? duration : 0, 1);

  const seekTo = useCallback(
    (s: number) => {
      const el = audioRef.current;
      const clamped = Math.min(Math.max(s, 0), durationS);
      if (el) {
        try {
          el.currentTime = clamped;
        } catch {
          // ogg without a seek index may reject far seeks — the UI time is
          // still authoritative for the timelines and highlight.
        }
      }
      setCurrentTime(clamped);
    },
    [durationS],
  );

  const activeIdx = useMemo(() => {
    let idx = -1;
    segments.forEach((s, i) => {
      if (s.offset_s <= currentTime && currentTime <= s.offset_s + Math.max(s.duration_s, 1)) idx = i;
    });
    return idx;
  }, [segments, currentTime]);

  // Auto-scroll to the active line (NowPlayingScreen pattern).
  useEffect(() => {
    const el = listRef.current?.querySelector("[data-active='true']");
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeIdx]);

  // Derive the speaker list from the transcript + recording metadata.
  useEffect(() => {
    const map = new Map<string, { name: string; avatar_url?: string | null }>();
    for (const sp of recording.speakers ?? []) {
      map.set(String(sp.user_id), { name: sp.username, avatar_url: sp.avatar_url ?? null });
    }
    segments.forEach((s) => {
      const uid = String(s.user_id);
      if (!map.has(uid)) map.set(uid, { name: s.username || `user ${uid}`, avatar_url: null });
    });
    setSpeakers(
      [...map.entries()].map(([id, v]) => ({ id, name: v.name, avatar_url: v.avatar_url })),
    );
    setScope([0, 1]);
    setCurrentTime(0);
  }, [segments, recording.id]);

  const zoomPeaks = useMemo(() => {
    const [a, b] = scope;
    const start = Math.floor(a * peaks.length);
    const end = Math.max(start + 1, Math.ceil(b * peaks.length));
    return peaks.slice(start, end);
  }, [peaks, scope]);
  const zoomDuration = (scope[1] - scope[0]) * durationS;
  const zoomProgress = Math.min(
    Math.max((currentTime - scope[0] * durationS) / Math.max(zoomDuration, 0.1), 0),
    1,
  );

  return (
    <PeaksContext.Provider value={{ peaks }}>
      <Box sx={{ display: "flex", flexDirection: "column", height: "100%", gap: 1.5, p: 1.5, minWidth: 0 }}>
        {/* Header: title + actions menu. */}
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          <Typography variant="h6" noWrap sx={{ flex: 1 }}>
            {recording.title}
          </Typography>
          <Tooltip
            title={
              wordHighlight
                ? "Word karaoke highlight active (click to switch to phrase mode)"
                : "Phrase highlight active (click to switch to word karaoke)"
            }
          >
            <Chip
              size="small"
              icon={<MsIcon name={wordHighlight ? "mic" : "lyrics"} fontSize={16} />}
              label={wordHighlight ? "Words" : "Phrases"}
              color={wordHighlight ? "primary" : "default"}
              variant={wordHighlight ? "filled" : "outlined"}
              onClick={() => setWordHighlight(!wordHighlight)}
              sx={{
                cursor: "pointer",
                fontWeight: 600,
                pl: 0.5,
                pr: 1,
                "& .MuiChip-icon": {
                  ml: 0.25,
                  mr: -0.5,
                },
              }}
            />
          </Tooltip>
          <IconButton onClick={(e) => setMenuOpen({ x: e.clientX, y: e.clientY })} aria-label="Recording actions">
            <IconMoreHoriz />
          </IconButton>
          <Menu
            open={menuOpen !== null}
            onClose={() => setMenuOpen(null)}
            anchorReference="anchorPosition"
            anchorPosition={menuOpen ? { top: menuOpen.y, left: menuOpen.x } : undefined}
          >
            <MenuItem
              disabled={retranscribeAll.isPending}
              onClick={() => {
                setMenuOpen(null);
                retranscribeAll.mutate({ id: recording.id });
              }}
            >
              Re-transcribe all
            </MenuItem>
            <MenuItem
              onClick={() => {
                setMenuOpen(null);
                setRetranscribeOpen(true);
              }}
            >
              Re-transcribe range…
            </MenuItem>
            <MenuItem
              component="a"
              href={`/api/guilds/${guildId}/recordings/${recording.id}/download`}
              onClick={() => setMenuOpen(null)}
            >
              Download txt
            </MenuItem>
            <MenuItem
              component="a"
              href={`/api/guilds/${guildId}/recordings/${recording.id}/download?fmt=srt`}
              onClick={() => setMenuOpen(null)}
            >
              Download srt
            </MenuItem>
            <MenuItem
              onClick={() => {
                setMenuOpen(null);
                if (window.confirm(`Delete recording #${recording.id} with its audio files?`)) {
                  del.mutate(recording.id);
                }
              }}
              sx={{ color: "error.main" }}
            >
              Delete
            </MenuItem>
          </Menu>
        </Box>

        {/* Player: play/pause + speaker track chips. */}
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          <Tooltip title={playing ? "Pause" : "Play"}>
            <IconButton
              onClick={() => {
                const el = audioRef.current;
                if (!el) return;
                if (playing) el.pause();
                else void el.play();
              }}
              sx={{ borderRadius: "50%", bgcolor: "primary.main", color: "primary.contrastText", width: 44, height: 44 }}
              aria-label={playing ? "Pause" : "Play"}
            >
              {playing ? <IconPause /> : <IconPlayArrow />}
            </IconButton>
          </Tooltip>
          <Typography
            variant="caption"
            sx={{ color: "text.secondary", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}
          >
            {stamp(currentTime)} / {stamp(durationS)}
          </Typography>
          <Box sx={{ flex: 1 }} />
          {speakers.length > 1 && (
            <TextField
              select
              size="small"
              value={track}
              onChange={(e) => setTrack(e.target.value)}
              label="Track"
              sx={{ minWidth: 200 }}
              slotProps={{
                select: { native: true } as never,
                inputLabel: { shrink: true },
              }}
            >
              <option value="mixed">🔊 Mixed track</option>
              {speakers.map((sp) => (
                <option key={sp.id} value={sp.id}>
                  🎙 {sp.name}
                </option>
              ))}
            </TextField>
          )}
        </Box>
        <audio
          ref={audioRef}
          src={audioSrcFor(guildId, recording.id, track)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onTimeUpdate={(e) => setCurrentTime((e.target as HTMLAudioElement).currentTime)}
          onLoadedMetadata={(e) => {
            const el = e.target as HTMLAudioElement;
            if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
          }}
          hidden
        />

        {/* Upper timeline: full waveform + scope window. */}
        <Box>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            Scope: {stamp(scope[0] * durationS)} – {stamp(scope[1] * durationS)} (drag to reselect)
          </Typography>
          <ScopeSelector onScope={setScope} />
        </Box>

        {/* Lower timeline: zoomed waveform with the playhead. */}
        <Box>
          <Waveform
            peaks={zoomPeaks}
            progress={zoomProgress}
            variant="zoom"
            onSeek={(f) => seekTo(scope[0] * durationS + f * zoomDuration)}
          />
        </Box>

        {/* Transcript. */}
        <Box
          ref={listRef}
          sx={{
            flex: 1,
            overflowY: "auto",
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            gap: 0.75,
            py: 1,
          }}
        >
          {segments.length === 0 ? (
            <Box
              sx={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 1.5,
                p: 2,
                textAlign: "center",
              }}
            >
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {recording.error
                  ? `Status: ${recording.status} (${recording.error})`
                  : "No speech was detected in this recording."}
              </Typography>
              <Button
                size="small"
                variant="outlined"
                startIcon={<MsIcon name="refresh" fontSize={18} />}
                disabled={retranscribeAll.isPending}
                onClick={() => retranscribeAll.mutate({ id: recording.id })}
              >
                {retranscribeAll.isPending ? "Transcribing…" : "Re-transcribe recording"}
              </Button>
            </Box>
          ) : (
            segments.map((seg, i) => {
              const active = i === activeIdx;
              const inScope =
                seg.offset_s + seg.duration_s >= scope[0] * durationS && seg.offset_s <= scope[1] * durationS;
              return (
                <Box
                  key={i}
                  data-active={active}
                  onClick={() => seekTo(seg.offset_s + 0.01)}
                  sx={{
                    px: 1.5,
                    py: 0.75,
                    borderRadius: 1,
                    cursor: "pointer",
                    border: "none",
                    outline: "none",
                    background: active
                      ? (t) =>
                          `linear-gradient(90deg, transparent 0%, ${alpha(
                            t.palette.primary.main,
                            wordHighlight && seg.words?.length ? 0.09 : 0.18,
                          )} 5%, ${alpha(
                            t.palette.primary.main,
                            wordHighlight && seg.words?.length ? 0.09 : 0.18,
                          )} 95%, transparent 100%)`
                      : "transparent",
                    transition: "background .25s ease, opacity .25s",
                    opacity: inScope ? 1 : 0.55,
                  }}
                >
                  <Typography
                    component="span"
                    variant="caption"
                    sx={{ color: "text.secondary", mr: 1, fontVariantNumeric: "tabular-nums" }}
                  >
                    {stamp(seg.offset_s)}
                  </Typography>
                  <Typography component="span" variant="body2" sx={{ fontWeight: 600, mr: 1 }}>
                    {seg.username || `user ${seg.user_id}`}
                  </Typography>
                  {seg.words?.length ? (
                    seg.words.map((w: TranscriptWord, j: number) => {
                      const wordActive =
                        wordHighlight && currentTime >= w.start - 0.05 && currentTime <= w.end + 0.05;
                      return (
                        <Typography
                          key={j}
                          component="span"
                          variant="body2"
                          sx={{
                            display: "inline-block",
                            color: wordActive ? "primary.main" : "text.primary",
                            fontWeight: wordActive ? 700 : 400,
                            bgcolor: wordActive ? (t) => alpha(t.palette.primary.main, 0.22) : "transparent",
                            borderRadius: "4px",
                            px: wordActive ? "3px" : "1px",
                            mx: "1px",
                            textShadow: wordActive
                              ? (t) => `0 0 10px ${alpha(t.palette.primary.main, 0.75)}`
                              : "none",
                            transition: "all .12s ease",
                          }}
                          title={`${stamp(w.start)} – ${stamp(w.end)}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            seekTo(w.start);
                          }}
                        >
                          {w.w}{" "}
                        </Typography>
                      );
                    })
                  ) : (
                    <Typography component="span" variant="body2" sx={{ color: "text.primary" }}>
                      {seg.text}
                    </Typography>
                  )}
                </Box>
              );
            })
          )}
        </Box>

        <RetranscribeModal
          open={retranscribeOpen}
          onClose={() => setRetranscribeOpen(false)}
          recordingId={recording.id}
          durationS={durationS}
          speakers={speakers.map((s) => ({ user_id: Number(s.id), username: s.name }))}
          currentTime={currentTime}
          retranscribe={retranscribe}
        />
      </Box>
    </PeaksContext.Provider>
  );
}

function RetranscribeModal({
  open,
  onClose,
  recordingId,
  durationS,
  speakers,
  currentTime,
  retranscribe,
}: {
  open: boolean;
  onClose: () => void;
  recordingId: number;
  durationS: number;
  speakers: { user_id: number; username: string }[];
  currentTime: number;
  retranscribe: ReturnType<typeof useRetranscribeRange>;
}) {
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState("30");
  const [userId, setUserId] = useState("");
  useEffect(() => {
    if (open) {
      const s = Math.max(0, Math.floor(currentTime - 5));
      setStart(String(s));
      setEnd(String(Math.min(Math.round(durationS), Math.floor(currentTime + 30))));
    }
  }, [open, currentTime, durationS]);
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Re-transcribe range</DialogTitle>
      <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2, pt: 1 }}>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          Replaces transcript lines inside the range (anchored at the current playhead).
        </Typography>
        <Box sx={{ display: "flex", gap: 2 }}>
          <TextField size="small" type="number" label="Start (s)" value={start} onChange={(e) => setStart(e.target.value)} />
          <TextField size="small" type="number" label="End (s)" value={end} onChange={(e) => setEnd(e.target.value)} />
        </Box>
        <TextField
          size="small"
          select
          label="Speaker (optional)"
          value={userId}
          onChange={(e) => setUserId(e.target.value)}
          slotProps={{ select: { native: true } as never }}
        >
          <option value="">All speakers</option>
          {speakers.map((s) => (
            <option key={s.user_id} value={s.user_id}>
              {s.username}
            </option>
          ))}
        </TextField>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="contained"
          onClick={() => {
            retranscribe.mutate({
              id: recordingId,
              start_s: Number(start) || 0,
              end_s: Number(end) || durationS,
              user_id: userId ? Number(userId) : null,
            });
            onClose();
          }}
          disabled={retranscribe.isPending}
        >
          Re-transcribe
        </Button>
      </DialogActions>
    </Dialog>
  );
}
