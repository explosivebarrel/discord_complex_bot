import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  Avatar,
  Box,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  InputAdornment,
  Menu,
  MenuItem,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { alpha, useTheme } from "@mui/material/styles";
import { Headphones, Refresh, Mic, Notes, MoreHoriz, Search } from "@mui/icons-material";
import { IconPause, IconPlayArrow } from "../icons";
import { useDeleteRecording, useRecordingPeaks, useRetranscribeRange, useRetranscribeRecording } from "../../queries";
import type { TranscriptSegment, TranscriptWord, VoiceRecordingInfo } from "../../api";

function stamp(seconds: number): string {
  const s = Math.floor(seconds);
  return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

const PeaksContext = createContext<{ peaks: number[] }>({ peaks: [] });

function withAlpha(color: string, alphaValue: number): string {
  if (color.startsWith("rgba")) return color;
  if (color.startsWith("rgb")) {
    const nums = color.slice(4, -1).split(",").map((s) => parseInt(s, 10));
    return `rgba(${nums[0]},${nums[1]},${nums[2]},${alphaValue})`;
  }
  return color;
}

/** Canvas waveform renderer: smooth rounded bars, subtle silence baselines and interactive playhead. */
function Waveform({
  peaks,
  progress,
  scope,
  variant,
  onSeek,
}: {
  peaks: number[];
  /** Playhead position 0..1 relative to the full recording. */
  progress: number;
  /** Visible window 0..1 pair (for the zoomed lower timeline). */
  scope?: [number, number];
  variant: "full" | "zoom";
  onSeek?: (fraction: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const theme = useTheme();
  const [canvasWidth, setCanvasWidth] = useState(0);
  const isDragging = useRef(false);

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
    const mid = h / 2;

    // Continuous subtle hairline baseline for silence across the entire track (never dotted or dashed)
    ctx.fillStyle = withAlpha(color, 0.15);
    ctx.fillRect(0, mid - 0.5, w, 1);
    if (progress > 0) {
      const activeProgress = variant === "zoom" ? Math.min(Math.max((progress - a) / Math.max(b - a, 0.001), 0), 1) : progress;
      const playedW = Math.min(Math.max(activeProgress * w, 0), w);
      ctx.fillStyle = withAlpha(color, 0.45);
      ctx.fillRect(0, mid - 0.5, playedW, 1);
    }

    if (slice.length > 0) {
      for (let i = 0; i < barCount; i += 1) {
        const from = Math.floor((i / barCount) * slice.length);
        const to = Math.min(slice.length, Math.max(from + 1, Math.ceil(((i + 1) / barCount) * slice.length)));
        let peak = 0;
        for (let j = from; j < to; j += 1) peak = Math.max(peak, slice[j] ?? 0);
        const x = i * (barW + gap) + gap;
        const fraction = a + (i / barCount) * (b - a);
        const played = fraction <= progress;

        if (peak > 0.02) {
          ctx.fillStyle = played ? color : dim;
          const barH = Math.max(3, peak * (h * 0.90));
          if (typeof (ctx as any).roundRect === "function") {
            ctx.beginPath();
            (ctx as any).roundRect(x, mid - barH / 2, barW, barH, 1);
            ctx.fill();
          } else {
            ctx.fillRect(x, mid - barH / 2, barW, barH);
          }
        }
      }
    }

    // Playhead in zoomed lower timeline: luminous vertical needle with top handle
    if (variant === "zoom" && progress >= 0) {
      const zoomProgress = Math.min(Math.max((progress - a) / Math.max(b - a, 0.001), 0), 1);
      const px = Math.min(Math.max(zoomProgress * w, 0), w - 1);

      // Glow & needle
      ctx.save();
      ctx.shadowColor = color;
      ctx.shadowBlur = 8;
      ctx.fillStyle = color;
      ctx.fillRect(px - 1, 0, 2, h);
      ctx.restore();

      // Top handle flag / pin
      ctx.beginPath();
      ctx.moveTo(px - 5, 0);
      ctx.lineTo(px + 5, 0);
      ctx.lineTo(px, 7);
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.fill();
    }

    // Full variant: boundary lines marking the selected scope + playhead hairline
    if (variant === "full") {
      if (scope) {
        ctx.fillStyle = theme.palette.primary.main;
        for (const bound of scope) {
          const x = Math.min(Math.max(bound * w, 0), w - 1.5);
          ctx.fillRect(x, 0, 1.5, h);
        }
      }
      if (progress >= 0) {
        const px = Math.min(Math.max(progress * w, 0), w - 1.5);
        ctx.save();
        ctx.shadowColor = color;
        ctx.shadowBlur = 6;
        ctx.fillStyle = color;
        ctx.fillRect(px - 0.75, 0, 1.5, h);
        ctx.restore();
      }
    }
  }, [peaks, progress, scope, variant, canvasWidth, theme]);

  const seekFromPointer = (clientX: number) => {
    if (!onSeek || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    let fraction = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
    if (variant === "zoom" && scope) {
      fraction = scope[0] + fraction * (scope[1] - scope[0]);
    }
    onSeek(Math.min(Math.max(fraction, 0), 1));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!onSeek) return;
    isDragging.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    seekFromPointer(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (isDragging.current) {
      seekFromPointer(e.clientX);
    }
  };

  const handlePointerUp = () => {
    isDragging.current = false;
  };

  return (
    <canvas
      ref={canvasRef}
      onPointerDown={onSeek ? handlePointerDown : undefined}
      onPointerMove={onSeek ? handlePointerMove : undefined}
      onPointerUp={onSeek ? handlePointerUp : undefined}
      onPointerCancel={onSeek ? handlePointerUp : undefined}
      style={{
        width: "100%",
        height: variant === "full" ? 44 : 64,
        display: "block",
        cursor: onSeek ? "pointer" : "default",
        color: "inherit",
        touchAction: "none",
      }}
    />
  );
}

/** Drag-select window over the full waveform. */
function ScopeSelector({
  scope,
  onScope,
  progress,
}: {
  scope: [number, number];
  onScope: (s: [number, number]) => void;
  progress: number;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ startX: number } | null>(null);
  const [ghost, setGhost] = useState<[number, number] | null>(null);
  const { peaks: ctxPeaks } = useContext(PeaksContext);

  const toFraction = (clientX: number) => {
    const rect = ref.current!.getBoundingClientRect();
    return Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
  };

  const activeWindow = ghost ?? (scope[0] > 0 || scope[1] < 1 ? scope : null);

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
      <Waveform peaks={ctxPeaks} progress={progress} variant="full" />
      {activeWindow && (
        <Box
          sx={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: `${activeWindow[0] * 100}%`,
            width: `${(activeWindow[1] - activeWindow[0]) * 100}%`,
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
  return `/api/guilds/${guildId}/recordings/${recordingId}/audio?user_id=${encodeURIComponent(track)}`;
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
  onDeleted,
}: {
  segments: TranscriptSegment[];
  peaks: number[];
  recording: VoiceRecordingInfo;
  guildId: string;
  onDeleted?: () => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [speakers, setSpeakers] = useState<{ id: string; name: string; avatar_url?: string | null; is_bot?: boolean }[]>([]);
  const [selectedSpeakers, setSelectedSpeakers] = useState<Set<string>>(new Set());
  const [tracksModalOpen, setTracksModalOpen] = useState(false);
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
  const [wordHighlight, setWordHighlight] = useState(true);

  const storedDuration = recording.duration_s > 0 ? recording.duration_s : 0;
  const segmentsEnd = useMemo(
    () => Math.max(...segments.map((s) => s.offset_s + s.duration_s), 0),
    [segments],
  );
  const durationS = Math.max(storedDuration, segmentsEnd, duration > 0 ? duration : 0, 1);

  // Derive track query string from selected speakers
  const track = useMemo(() => {
    if (selectedSpeakers.size === 0 || selectedSpeakers.size === speakers.length) {
      return "mixed";
    }
    return Array.from(selectedSpeakers).join(",");
  }, [selectedSpeakers, speakers.length]);

  const seekTo = useCallback(
    (s: number) => {
      const el = audioRef.current;
      const clamped = Math.min(Math.max(s, 0), durationS);
      if (el) {
        try {
          el.currentTime = clamped;
        } catch {
          // ogg without seek index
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

  useEffect(() => {
    const el = listRef.current?.querySelector("[data-active='true']");
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeIdx]);

  // Reset playback state only when switching to a different recording.
  const prevRecIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (prevRecIdRef.current !== recording.id) {
      prevRecIdRef.current = recording.id;
      setScope([0, 1]);
      setCurrentTime(0);
      setPlaying(false);
    }
  }, [recording.id]);

  // Derive speaker list from transcript + recording metadata (keep IDs as strings, deduplicate near snowflakes)
  useEffect(() => {
    const map = new Map<string, { id: string; name: string; avatar_url?: string | null; is_bot?: boolean }>();
    for (const sp of recording.speakers ?? []) {
      const uid = String(sp.user_id);
      map.set(uid, {
        id: uid,
        name: sp.username,
        avatar_url: sp.avatar_url ?? null,
        is_bot: sp.is_bot,
      });
    }
    segments.forEach((s) => {
      const uid = String(s.user_id);
      const existing = map.get(uid);
      if (!existing) {
        // Look for matching speaker by name or close snowflake diff (JS float precision error < 2000)
        let matched = false;
        for (const val of map.values()) {
          const matchName = val.name && s.username && val.name === s.username;
          let matchSnowflake = false;
          try {
            matchSnowflake = Math.abs(Number(BigInt(val.id) - BigInt(uid))) < 2000;
          } catch {
            matchSnowflake = false;
          }
          if (matchName || matchSnowflake) {
            if (val.name.startsWith("user ") && s.username && !s.username.startsWith("user ")) {
              val.name = s.username;
            }
            matched = true;
            break;
          }
        }
        if (!matched) {
          map.set(uid, { id: uid, name: s.username || `user ${uid}`, avatar_url: null });
        }
      } else if (existing.name.startsWith("user ") && s.username && !s.username.startsWith("user ")) {
        existing.name = s.username;
      }
    });
    const list = Array.from(map.values());
    setSpeakers(list);
    setSelectedSpeakers((prev) => {
      // Preserve custom speaker selection during background refetches of the same recording
      if (prev.size > 0 && list.some((s) => prev.has(s.id))) {
        return prev;
      }
      return new Set(list.map((s) => s.id));
    });
  }, [segments, recording.id, recording.speakers]);

  // Dynamic audio waveform peaks for the currently selected track (mixed, solo speaker or multi-speaker mix)
  const { data: trackPeaksData } = useRecordingPeaks(guildId, recording.id, track);
  const activePeaks = trackPeaksData?.peaks && trackPeaksData.peaks.length > 0 ? trackPeaksData.peaks : peaks;

  const fullProgress = Math.min(Math.max(currentTime / Math.max(durationS, 0.1), 0), 1);

  // Label for track button
  const trackButtonLabel = useMemo(() => {
    if (selectedSpeakers.size === 0 || selectedSpeakers.size === speakers.length) {
      return "All Speakers";
    }
    if (selectedSpeakers.size === 1) {
      const onlyId = Array.from(selectedSpeakers)[0];
      const sp = speakers.find((s) => s.id === onlyId);
      return sp ? sp.name : "Solo";
    }
    return `${selectedSpeakers.size}/${speakers.length} Speakers`;
  }, [selectedSpeakers, speakers]);

  return (
    <PeaksContext.Provider value={{ peaks: activePeaks }}>
      <Box sx={{ display: "flex", flexDirection: "column", height: "100%", gap: 1.5, p: 1.5, minWidth: 0 }}>
        {/* Header: title + actions menu */}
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
            <Button
              size="small"
              variant={wordHighlight ? "contained" : "outlined"}
              startIcon={
                wordHighlight ? (
                  <Mic sx={{ fontSize: "16px !important" }} />
                ) : (
                  <Notes sx={{ fontSize: "16px !important" }} />
                )
              }
              onClick={() => setWordHighlight(!wordHighlight)}
              sx={{
                borderRadius: "999px",
                textTransform: "none",
                fontWeight: 600,
                fontSize: "0.75rem",
                lineHeight: 1,
                py: 0.5,
                pl: 1,
                pr: 1.25,
                minHeight: 28,
                height: 28,
                "& .MuiButton-startIcon": {
                  mr: 0.5,
                  ml: 0,
                },
              }}
            >
              {wordHighlight ? "Words" : "Phrases"}
            </Button>
          </Tooltip>
          <IconButton onClick={(e) => setMenuOpen({ x: e.clientX, y: e.clientY })} aria-label="Recording actions">
            <MoreHoriz />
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
              Re-transcribe whole recording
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
                  del.mutate(recording.id, { onSuccess: () => onDeleted?.() });
                }
              }}
              sx={{ color: "error.main" }}
            >
              Delete
            </MenuItem>
          </Menu>
        </Box>

        {/* Player controls */}
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          <Tooltip title={playing ? "Pause" : "Play"}>
            <IconButton
              onClick={() => {
                const el = audioRef.current;
                if (!el) return;
                if (playing) el.pause();
                else el.play().catch(() => setPlaying(false));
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
          {speakers.length > 0 && (
            <Button
              size="small"
              variant="outlined"
              startIcon={<Headphones sx={{ fontSize: 18 }} />}
              onClick={() => setTracksModalOpen(true)}
              sx={{ textTransform: "none", borderRadius: "8px" }}
            >
              {trackButtonLabel}
            </Button>
          )}
        </Box>

        <audio
          ref={audioRef}
          src={audioSrcFor(guildId, recording.id, track)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onError={() => setPlaying(false)}
          onTimeUpdate={(e) => setCurrentTime((e.target as HTMLAudioElement).currentTime)}
          onLoadedMetadata={(e) => {
            const el = e.target as HTMLAudioElement;
            if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
          }}
          hidden
        />

        {/* Upper timeline: full waveform + scope window */}
        <Box>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            Scope: {stamp(scope[0] * durationS)} – {stamp(scope[1] * durationS)} (drag to reselect)
          </Typography>
          <ScopeSelector scope={scope} onScope={setScope} progress={fullProgress} />
        </Box>

        {/* Lower timeline: zoomed waveform with the interactive playhead scrubber */}
        <Box>
          <Waveform
            peaks={activePeaks}
            progress={fullProgress}
            scope={scope}
            variant="zoom"
            onSeek={(f) => seekTo(f * durationS)}
          />
        </Box>

        {/* Transcript lines */}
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
                startIcon={<Refresh sx={{ fontSize: 18 }} />}
                disabled={retranscribeAll.isPending}
                onClick={() => retranscribeAll.mutate({ id: recording.id })}
              >
                {retranscribeAll.isPending ? "Transcribing…" : "Re-transcribe recording"}
              </Button>
            </Box>
          ) : (
            segments.map((seg, i) => {
              const active = i === activeIdx;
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
                          )} 8%, ${alpha(
                            t.palette.primary.main,
                            wordHighlight && seg.words?.length ? 0.09 : 0.18,
                          )} 92%, transparent 100%)`
                      : "transparent",
                    transition: "background 0.2s ease",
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
                    {(() => {
                      const uid = String(seg.user_id);
                      const sp =
                        speakers.find((s) => s.id === uid) ||
                        speakers.find((s) => s.name && seg.username && s.name === seg.username) ||
                        speakers.find((s) => {
                          try {
                            return Math.abs(Number(BigInt(s.id) - BigInt(uid))) < 2000;
                          } catch {
                            return false;
                          }
                        });
                      return sp ? sp.name : seg.username || `user ${seg.user_id}`;
                    })()}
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

        {/* Retranscribe range modal */}
        <RetranscribeRangeModal
          open={retranscribeOpen}
          onClose={() => setRetranscribeOpen(false)}
          recordingId={recording.id}
          durationS={durationS}
          speakers={speakers}
          currentTime={currentTime}
          retranscribe={retranscribe}
        />

        {/* Speakers / Tracks selection modal */}
        <TracksModal
          open={tracksModalOpen}
          onClose={() => setTracksModalOpen(false)}
          speakers={speakers}
          selectedSpeakers={selectedSpeakers}
          onSelectionChange={setSelectedSpeakers}
        />
      </Box>
    </PeaksContext.Provider>
  );
}

/** Modal to mute/unmute and isolate individual speakers during playback. */
function TracksModal({
  open,
  onClose,
  speakers,
  selectedSpeakers,
  onSelectionChange,
}: {
  open: boolean;
  onClose: () => void;
  speakers: { id: string; name: string; avatar_url?: string | null; is_bot?: boolean }[];
  selectedSpeakers: Set<string>;
  onSelectionChange: (s: Set<string>) => void;
}) {
  const [search, setSearch] = useState("");
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? speakers.filter((s) => s.name.toLowerCase().includes(q)) : speakers;
  }, [speakers, search]);

  const toggleSpeaker = (id: string) => {
    const next = new Set(selectedSpeakers);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onSelectionChange(next);
  };

  const selectAll = () => onSelectionChange(new Set(speakers.map((s) => s.id)));
  const deselectAll = () => onSelectionChange(new Set());

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle sx={{ pb: 1 }}>Audio Tracks & Speakers</DialogTitle>
      <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 1.5, pt: "8px !important" }}>
        <TextField
          size="small"
          placeholder="Search speakers…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          slotProps={{
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <Search sx={{ fontSize: 18 }} />
                </InputAdornment>
              ),
            },
          }}
        />
        <Box sx={{ display: "flex", gap: 1 }}>
          <Button size="small" variant="text" onClick={selectAll} sx={{ textTransform: "none" }}>
            Select all
          </Button>
          <Button size="small" variant="text" onClick={deselectAll} sx={{ textTransform: "none" }}>
            Deselect all
          </Button>
        </Box>
        <Box sx={{ maxHeight: 280, overflowY: "auto", display: "flex", flexDirection: "column", gap: 0.5 }}>
          {filtered.map((sp) => {
            const checked = selectedSpeakers.has(sp.id);
            return (
              <Box
                key={sp.id}
                onClick={() => toggleSpeaker(sp.id)}
                sx={{
                  display: "flex",
                  alignItems: "center",
                  gap: 1.5,
                  p: 1,
                  borderRadius: 1,
                  cursor: "pointer",
                  bgcolor: (t) => (checked ? alpha(t.palette.primary.main, 0.08) : "transparent"),
                  "&:hover": {
                    bgcolor: (t) => alpha(t.palette.primary.main, 0.14),
                  },
                }}
              >
                <Checkbox size="small" checked={checked} sx={{ p: 0.5 }} />
                <Avatar src={sp.avatar_url ?? undefined} sx={{ width: 28, height: 28 }}>
                  {sp.name.slice(0, 1)}
                </Avatar>
                <Typography variant="body2" sx={{ flex: 1, fontWeight: checked ? 600 : 400 }}>
                  {sp.name}
                </Typography>
                {sp.is_bot && (
                  <Chip label="BOT" size="small" sx={{ height: 18, fontSize: "0.625rem", opacity: 0.7 }} />
                )}
              </Box>
            );
          })}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} variant="contained">
          Done
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function RetranscribeRangeModal({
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
  speakers: { id: string; name: string; avatar_url?: string | null; is_bot?: boolean }[];
  currentTime: number;
  retranscribe: ReturnType<typeof useRetranscribeRange>;
}) {
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState("30");
  const [speakerId, setSpeakerId] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setError(null);
      const s = Math.max(0, Math.floor(currentTime - 5));
      setStart(String(s));
      setEnd(String(Math.min(Math.round(durationS), Math.floor(currentTime + 30))));
    }
  }, [open, currentTime, durationS]);

  const handleSubmit = () => {
    setError(null);
    retranscribe.mutate(
      {
        id: recordingId,
        start_s: Number(start) || 0,
        end_s: Number(end) || durationS,
        user_id: speakerId || null,
      },
      {
        onSuccess: () => {
          onClose();
        },
        onError: (err: any) => {
          setError(err?.message || "Retranscription failed");
        },
      },
    );
  };

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Re-transcribe range</DialogTitle>
      <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2, pt: 1 }}>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          Replaces transcript lines inside the range (anchored at the current playhead).
        </Typography>
        {error && (
          <Typography variant="body2" sx={{ color: "error.main", bgcolor: (t) => alpha(t.palette.error.main, 0.1), p: 1, borderRadius: 1 }}>
            {error}
          </Typography>
        )}
        <Box sx={{ display: "flex", gap: 2 }}>
          <TextField size="small" type="number" label="Start (s)" value={start} onChange={(e) => setStart(e.target.value)} />
          <TextField size="small" type="number" label="End (s)" value={end} onChange={(e) => setEnd(e.target.value)} />
        </Box>
        <TextField
          size="small"
          select
          label="Speaker (optional)"
          value={speakerId}
          onChange={(e) => setSpeakerId(e.target.value)}
          slotProps={{ select: { native: true } as never }}
        >
          <option value="">All speakers</option>
          {speakers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </TextField>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="contained"
          onClick={handleSubmit}
          disabled={retranscribe.isPending}
        >
          {retranscribe.isPending ? "Transcribing…" : "Re-transcribe"}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
