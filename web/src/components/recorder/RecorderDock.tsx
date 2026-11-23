import { useEffect, useRef, useState } from "react";
import {
  Box,
  Collapse,
  IconButton,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { alpha } from "@mui/material/styles";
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

export type RecorderFields = {
  title: string;
  prompt: string;
  language: string;
};

/**
 * The recorder dock slot: a collapsible pre-recording settings bar (title /
 * whisper prompt / language) above the Liquid Glass dock itself. The dock
 * mirrors the player dock — a single REC/Stop toggle protruding through the
 * LEFT edge, a millisecond timer, the live-transcript toggle and session
 * size. The toggle never disables: it always stops or starts.
 */
export function RecorderDockSlot({
  active,
  liveTranscript,
  onLiveTranscriptToggle,
  onStart,
  onStop,
  channels,
  myChannel,
  fields,
  onFieldsChange,
  onResize,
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
  fields: RecorderFields;
  onFieldsChange: (f: RecorderFields) => void;
  /** Reports the slot height so parents can reserve space. */
  onResize?: (height: number) => void;
}) {
  const recording = active !== null;
  const dockRef = useRef<HTMLDivElement | null>(null);
  const fabRef = useRef<HTMLButtonElement | null>(null);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [picked, setPicked] = useState("");
  const [fieldsOpen, setFieldsOpen] = useState(false);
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

  // Recording starts -> the settings bar collapses.
  useEffect(() => {
    if (recording) setFieldsOpen(false);
  }, [recording]);

  useEffect(() => {
    if (onResize && slotRef.current) onResize(slotRef.current.offsetHeight);
  });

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
      title: fields.title.trim() || undefined,
      prompt: fields.prompt.trim() || undefined,
      language: fields.language || undefined,
    });
  };

  return (
    <Box ref={slotRef}>
      {/* Collapsed state: a narrow settings pill above the dock. */}
      {!recording && (
        <Box sx={{ ml: { xs: 6.5, md: 7.5 }, mb: 1 }}>
          <Tooltip title={fieldsOpen ? "Hide recording settings" : "Recording settings (title, prompt, language)"}>
            <IconButton
              onClick={() => setFieldsOpen(!fieldsOpen)}
              aria-label="Recording settings"
              sx={{
                borderRadius: "999px",
                ...(fieldsOpen
                  ? { bgcolor: "action.selected", color: "primary.main" }
                  : { bgcolor: "action.hover", color: "text.secondary" }),
              }}
              size="small"
            >
              <MsIcon name="tune" fontSize={20} />
            </IconButton>
          </Tooltip>
        </Box>
      )}
      {/* Expanded settings card. */}
      <Collapse in={fieldsOpen && !recording}>
        <Box
          sx={(t) => ({
            mx: { xs: 1.5, md: 3 },
            ml: { xs: 5.5, md: 6.5 },
            mb: 1.5,
            borderRadius: "16px",
            px: 2,
            py: 1.5,
            display: "flex",
            flexDirection: "column",
            gap: 1.5,
            ...(glassWebgl
              ? {
                  bgcolor: alpha(t.palette.m3.surfaceContainerLow, 0.5),
                  border: `1px solid ${t.surface.neonBorder ?? "rgba(255,255,255,.12)"}`,
                }
              : surfaceStyle(t, t.palette.m3.surfaceContainerLow, "card")),
          })}
        >
          {/* Row 1: Title and Language side-by-side */}
          <Box sx={{ display: "flex", gap: 1.5, width: "100%", alignItems: "center" }}>
            <TextField
              size="small"
              fullWidth
              placeholder="Title — defaults to the channel name"
              value={fields.title}
              onChange={(e) => onFieldsChange({ ...fields, title: e.target.value })}
              sx={{ flex: 1 }}
            />
            <TextField
              select
              size="small"
              value={fields.language}
              onChange={(e) => onFieldsChange({ ...fields, language: e.target.value })}
              sx={{ width: { xs: 140, sm: 180, md: 220 }, flexShrink: 0 }}
              slotProps={{
                select: { native: true } as never,
                input: { startAdornment: null },
              }}
            >
              {LANGUAGES.map(([code, label]) => (
                <option key={code || "auto"} value={code}>
                  {label}
                </option>
              ))}
            </TextField>
          </Box>

          {/* Row 2: Whisper prompt multiline block with vertical resize capability */}
          <TextField
            size="small"
            fullWidth
            multiline
            minRows={2}
            maxRows={8}
            placeholder="Whisper prompt — names, terms, context, custom vocabulary…"
            value={fields.prompt}
            onChange={(e) => onFieldsChange({ ...fields, prompt: e.target.value })}
            sx={{
              width: "100%",
              "& .MuiInputBase-root": {
                alignItems: "flex-start",
              },
              "& textarea": {
                resize: "vertical",
              },
            }}
          />
        </Box>
      </Collapse>

      {/* The dock itself. */}
      <Box
        ref={dockRef}
        sx={(t) => ({
          position: "relative",
          ml: { xs: 5.5, md: 6.5 },
          mr: { xs: 1.5, md: 3 },
          mb: { xs: 2, md: 3 },
          borderRadius: "20px",
          pl: { xs: 5.5, md: 6.5 },
          pr: { xs: 1.5, md: 3 },
          py: 1.5,
          boxShadow: glassWebgl ? "none" : "0 12px 32px rgba(0,0,0,.30)",
          ...(glassWebgl ? { bgcolor: "transparent" } : surfaceStyle(t, t.palette.m3.surfaceContainerLow, "card")),
        })}
      >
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
            <Box sx={{ display: "inline-flex", alignItems: "center", gap: 0.85, height: 20 }}>
              <Box
                sx={{
                  width: 9,
                  height: 9,
                  borderRadius: "50%",
                  bgcolor: "error.main",
                  flexShrink: 0,
                  animation: "rec-pulse 1.6s ease-in-out infinite",
                  "@keyframes rec-pulse": {
                    "0%, 100%": { opacity: 1 },
                    "50%": { opacity: 0.25 },
                  },
                }}
              />
              <Typography
                variant="caption"
                sx={{
                  color: "text.secondary",
                  whiteSpace: "nowrap",
                  lineHeight: 1,
                  display: "inline-flex",
                  alignItems: "center",
                  fontWeight: 700,
                  letterSpacing: "0.05em",
                }}
              >
                REC
              </Typography>
            </Box>
          )}
          <Box sx={{ flex: 1 }} />
          {!recording && !myChannel && (
            <TextField
              select
              size="small"
              placeholder="Channel"
              value={picked || channels[0]?.id || ""}
              onChange={(e) => setPicked(e.target.value)}
              sx={{ minWidth: 180 }}
              slotProps={{
                select: { native: true } as never,
                input: { startAdornment: null },
              }}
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
        {/* The single REC/Stop toggle protrudes through the LEFT edge.
            Style mirrors the player's play FAB (glass lens / frost panel /
            primary fallback) and the button never disables. */}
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
              ...(t.surface.islands
                ? glassWebgl
                  ? fabFrost
                    ? {
                        bgcolor: alpha(glassTuning.fabTint, glassTuning.fabTintAlpha),
                        backdropFilter: `blur(${glassTuning.fabBlur}px)`,
                        WebkitBackdropFilter: `blur(${glassTuning.fabBlur}px)`,
                        boxShadow: `inset 0 1px 0 ${alpha("#FFFFFF", 0.25)}`,
                        color: t.palette.m3.onSurface,
                        "&:hover": { bgcolor: alpha(glassTuning.fabTint, Math.min(glassTuning.fabTintAlpha + 0.15, 1)) },
                      }
                    : {
                        bgcolor: alpha(glassTuning.fabTint, glassTuning.fabTintAlpha),
                        color: t.palette.m3.onSurface,
                        "&:hover": { bgcolor: alpha(glassTuning.fabTint, Math.min(glassTuning.fabTintAlpha + 0.15, 1)) },
                      }
                  : {
                      bgcolor: alpha(t.palette.primary.main, 0.42),
                      color: t.palette.primary.contrastText,
                      boxShadow: `inset 0 1px 0 ${alpha("#FFFFFF", 0.3)}, 0 6px 20px rgba(0,0,0,.45)`,
                      "&:hover": { bgcolor: alpha(t.palette.primary.main, 0.55) },
                    }
                : {
                    bgcolor: "primary.main",
                    color: "primary.contrastText",
                    boxShadow: t.palette.mode === "dark" ? "0 6px 16px rgba(0,0,0,.4)" : "0 6px 16px rgba(0,0,0,.18)",
                    "&:hover": { bgcolor: "primary.main", filter: "brightness(1.08)" },
                  }),
              ...(recording
                ? { "& span": { color: t.palette.error.main } }
                : {}),
            })}
          >
            <Box component="span" sx={{ position: "relative", zIndex: 1, display: "flex" }}>
              {recording ? (
                <Box sx={{ width: 20, height: 20, borderRadius: "4px", bgcolor: "currentColor" }} />
              ) : (
                <IconMic fontSize={26} />
              )}
            </Box>
          </IconButton>
        </Tooltip>
      </Box>
    </Box>
  );
}
