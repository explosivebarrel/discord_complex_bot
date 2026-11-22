import { useEffect, useRef, useState } from "react";
import {
  Box,
  Collapse,
  IconButton,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { useAppTheme } from "../../themes/AppThemeContext";
import { useGlassIsland } from "../glass/glassRegistry";
import { surfaceStyle } from "../../themes/buildTheme";
import { MsIcon } from "../MsIcon";
import { IconMic } from "../icons";
import type { RecordingActive } from "../../api";

/** HH:MM:SS.sss from a wall-clock epoch delta. */
function elapsedTimer(startedAtMs: number, nowMs: number): string {
  const total = Math.max(0, nowMs - startedAtMs);
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const ms = total % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

function bytesLabel(n: number): string {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)} GB`;
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(0)} KB`;
  return `${n} B`;
}

const LANGUAGES = [
  ["", "Auto-detect"],
  ["ru", "Russian"],
  ["en", "English"],
  ["de", "German"],
  ["fr", "French"],
  ["ja", "Japanese"],
  ["uk", "Ukrainian"],
  ["pl", "Polish"],
  ["es", "Spanish"],
] as const;

export type StartPayload = {
  channelId: string;
  title?: string;
  prompt?: string;
  language?: string;
};

/**
 * The recorder dock (Liquid Glass, mirrors the player dock): a single
 * REC/Stop toggle protruding through the LEFT edge, a millisecond timer,
 * pre-recording fields (title / whisper prompt / language) that collapse
 * once the recording starts, the live-transcript toggle and session size.
 */
export function RecorderDock({
  active,
  liveTranscript,
  onLiveTranscriptToggle,
  onStart,
  onStop,
  channels,
  myChannel,
}: {
  active: RecordingActive | null;
  liveTranscript: boolean;
  onLiveTranscriptToggle: (on: boolean) => void;
  onStart: (payload: StartPayload) => void;
  onStop: () => void;
  /** Voice channels for the fallback picker (empty = just the hint). */
  channels: { id: string; name: string }[];
  /** The viewer's current voice channel, when they are in one. */
  myChannel: { channel_id: string; channel_name: string } | null;
}) {
  const recording = active !== null;
  const dockRef = useRef<HTMLDivElement | null>(null);
  const fabRef = useRef<HTMLButtonElement | null>(null);
  const [mounted, setMounted] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [picked, setPicked] = useState("");
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [language, setLanguage] = useState("");
  const { glassWebgl, glassTuning } = useAppTheme();
  const fabFrost = glassTuning.fabFrost;
  const fabKind = fabFrost ? "panel" : "lens";

  useEffect(() => {
    const id = requestAnimationFrame(() => setMounted(true));
    return () => cancelAnimationFrame(id);
  }, []);

  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [recording]);

  useGlassIsland(dockRef, { radius: 20, kind: "lens" }, glassWebgl && mounted);
  useGlassIsland(
    fabRef,
    { radius: 30, kind: fabKind, blur: glassTuning.fabBlur },
    glassWebgl && mounted && !fabFrost,
  );

  const startedMs = active
    ? Date.parse(active.started_at.endsWith("Z") ? active.started_at : `${active.started_at}Z`)
    : 0;
  const timer = recording && startedMs ? elapsedTimer(startedMs, now) : "00:00:00.000";
  const sizeLabel = active ? bytesLabel(active.size_bytes ?? 0) : "0 B";
  const startChannel = active
    ? active.channel_id
    : (myChannel?.channel_id ?? picked ?? channels[0]?.id ?? "");

  const handleToggle = () => {
    if (recording) {
      onStop();
      return;
    }
    if (!startChannel) return;
    onStart({
      channelId: startChannel,
      title: title.trim() || undefined,
      prompt: prompt.trim() || undefined,
      language: language || undefined,
    });
  };

  return (
    <Box
      ref={dockRef}
      sx={(t) => ({
        position: "relative",
        mx: { xs: 1.5, md: 3 },
        mb: { xs: 2, md: 3 },
        mt: 1,
        borderRadius: "20px",
        px: { xs: 1.5, md: 3 },
        pl: { xs: 3.5, md: 5 },
        py: 1.5,
        boxShadow: glassWebgl ? "none" : "0 12px 32px rgba(0,0,0,.30)",
        ...(glassWebgl ? { bgcolor: "transparent" } : surfaceStyle(t, t.palette.m3.surfaceContainerLow, "card")),
      })}
    >
      {/* Pre-recording fields: title / whisper prompt / language. Collapse
          smoothly once the recording starts. */}
      <Collapse in={!recording}>
        <Box
          sx={{
            display: "flex",
            gap: 1.5,
            flexWrap: "wrap",
            alignItems: "center",
            pb: 1.5,
            pr: { md: 2 },
          }}
        >
          <TextField
            size="small"
            fullWidth
            label="Title"
            placeholder="Defaults to the channel name"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            sx={{ flex: { xs: "1 1 200px", md: "1 1 260px" } }}
          />
          <TextField
            size="small"
            fullWidth
            label="Whisper prompt"
            placeholder="Names, terms, context…"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            sx={{ flex: { xs: "1 1 200px", md: "2 1 320px" } }}
          />
          <TextField
            select
            size="small"
            label="Language"
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
            sx={{ flex: "0 1 160px" }}
            slotProps={{
              select: { native: true } as never,
              inputLabel: { shrink: true },
            }}
          >
            {LANGUAGES.map(([code, label]) => (
              <option key={code || "auto"} value={code}>
                {label}
              </option>
            ))}
          </TextField>
        </Box>
      </Collapse>

      <Box
        sx={{
          position: "relative",
          zIndex: 1,
          display: "flex",
          alignItems: "center",
          gap: { xs: 1.5, md: 2.5 },
          minHeight: 56,
        }}
      >
        {/* Timer is the centerpiece of the dock. */}
        <Typography
          sx={{
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
            fontSize: { xs: 20, md: 26 },
            fontWeight: 600,
            letterSpacing: "0.04em",
            fontVariantNumeric: "tabular-nums",
            whiteSpace: "nowrap",
          }}
        >
          {timer}
        </Typography>
        {recording && (
          <Box sx={{ display: "flex", alignItems: "center", gap: 0.75 }}>
            <Box
              sx={{
                width: 10,
                height: 10,
                borderRadius: "50%",
                bgcolor: "error.main",
                animation: "rec-pulse 1.6s ease-in-out infinite",
                "@keyframes rec-pulse": {
                  "0%, 100%": { opacity: 1 },
                  "50%": { opacity: 0.25 },
                },
              }}
            />
            <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "nowrap" }}>
              REC
            </Typography>
          </Box>
        )}
        <Box sx={{ flex: 1 }} />
        {!recording && !myChannel && (
          <TextField
            select
            size="small"
            label="Channel"
            value={picked || channels[0]?.id || ""}
            onChange={(e) => setPicked(e.target.value)}
            sx={{ minWidth: 180 }}
            slotProps={{ select: { native: true } as never }}
          >
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                #{c.name}
              </option>
            ))}
          </TextField>
        )}
        <Box sx={{ display: { xs: "none", md: "flex" }, flexDirection: "column", alignItems: "flex-end", gap: 0.25 }}>
          <Typography variant="body2" sx={{ display: "flex", alignItems: "center", gap: 0.5, color: "text.secondary" }}>
            <MsIcon name="graphic_eq" fontSize={16} />
            {active?.channel_name || myChannel?.channel_name || "—"}
            {active && ` · ${active.participants.length}`}
          </Typography>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {sizeLabel} on disk
          </Typography>
        </Box>
        <Tooltip title={liveTranscript ? "Live transcript on" : "Live transcript off"}>
          <IconButton
            onClick={() => onLiveTranscriptToggle(!liveTranscript)}
            sx={{
              borderRadius: "50%",
              ...(liveTranscript
                ? { color: "primary.main", bgcolor: "action.selected" }
                : { color: "text.secondary" }),
            }}
            aria-label="Toggle live transcript"
          >
            <MsIcon name={liveTranscript ? "subtitles" : "subtitles_off"} fontSize={22} />
          </IconButton>
        </Tooltip>
      </Box>
      {/* The single toggle button protrudes through the LEFT edge: mic to
          start, red square to stop. Never disabled — always responsive. */}
      <Tooltip
        title={recording ? "Stop recording" : startChannel ? "Start recording" : "Pick a voice channel first"}
      >
        <IconButton
          ref={fabRef}
          onClick={handleToggle}
          aria-label={recording ? "Stop recording" : "Start recording"}
          sx={(t) => ({
            position: "absolute",
            left: -28,
            top: "50%",
            transform: "translateY(-50%)",
            width: 60,
            height: 60,
            borderRadius: "999px",
            zIndex: 2,
            ...(fabFrost
              ? {
                  backdropFilter: `blur(${glassTuning.fabBlur ?? 12}px) saturate(1.4)`,
                  bgcolor: glassTuning.fabTint,
                  border: `1px solid ${t.surface.neonBorder ?? "rgba(255,255,255,.2)"}`,
                }
              : {}),
            ...(recording
              ? { bgcolor: t.palette.error.main, color: t.palette.error.contrastText }
              : { bgcolor: t.palette.primary.main, color: t.palette.primary.contrastText }),
            "&:hover": {
              transform: "translateY(-50%) scale(1.06)",
            },
          })}
        >
          {recording ? (
            <Box sx={{ width: 20, height: 20, borderRadius: "4px", bgcolor: "currentColor" }} />
          ) : (
            <IconMic fontSize={26} />
          )}
        </IconButton>
      </Tooltip>
    </Box>
  );
}
