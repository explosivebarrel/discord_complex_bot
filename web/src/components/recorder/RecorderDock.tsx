import { useEffect, useRef, useState } from "react";
import {
  Box,
  Button,
  Collapse,
  IconButton,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { alpha, useTheme } from "@mui/material/styles";
import { Mic, Subtitles, SubtitlesOff } from "@mui/icons-material";
import { useAppTheme } from "../../themes/AppThemeContext";
import { useGlassIsland } from "../glass/glassRegistry";
import { surfaceStyle } from "../../themes/buildTheme";
import { MsIcon } from "../MsIcon";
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
  const theme = useTheme();
  const fabFrost = glassTuning.fabFrost;
  const fabKind = fabFrost ? "panel" : "lens";
  const fabTint = fabFrost ? glassTuning.fabTint : glassTuning.lensTint;
  const fabTintAlpha = fabFrost ? glassTuning.fabTintAlpha : glassTuning.lensTintAlpha;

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
    const el = slotRef.current;
    if (!onResize || !el) return;
    onResize(el.offsetHeight);
    const ro = new ResizeObserver(() => onResize(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [onResize]);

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
    : (myChannel?.channel_id || picked || channels[0]?.id || "");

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
        <Box sx={{ mx: { xs: 1.5, md: 3 }, mb: 1, display: "flex", alignItems: "center" }}>
          <Button
            size="small"
            variant={fieldsOpen ? "tonal" : "outlined"}
            startIcon={<MsIcon name="tune" fontSize={18} />}
            onClick={() => setFieldsOpen(!fieldsOpen)}
            sx={{
              borderRadius: "999px",
              textTransform: "none",
              py: 0.5,
              px: 1.5,
              fontSize: "0.8125rem",
              ...(fieldsOpen
                ? { bgcolor: "action.selected", color: "primary.main", borderColor: "transparent" }
                : { color: "text.secondary", borderColor: alpha(theme.palette.divider, 0.6) }),
            }}
          >
            {fieldsOpen ? "Hide recording settings" : "Recording settings"}
          </Button>
        </Box>
      )}
      {/* Expanded settings card above the dock. */}
      <Collapse in={fieldsOpen && !recording}>
        <Box
          sx={(t) => ({
            mx: { xs: 1.5, md: 3 },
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
              label="Title"
              placeholder="Defaults to the channel name"
              value={fields.title}
              onChange={(e) => onFieldsChange({ ...fields, title: e.target.value })}
              sx={{ flex: 1 }}
              slotProps={{ inputLabel: { shrink: true } }}
            />
            <TextField
              select
              size="small"
              label="Language"
              value={fields.language}
              onChange={(e) => onFieldsChange({ ...fields, language: e.target.value })}
              sx={{ width: { xs: 140, sm: 180, md: 220 }, flexShrink: 0 }}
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

          {/* Row 2: Whisper prompt multiline block with vertical resize capability */}
          <TextField
            size="small"
            fullWidth
            multiline
            minRows={2}
            maxRows={8}
            label="Whisper prompt"
            placeholder="Names, terms, context, custom vocabulary…"
            value={fields.prompt}
            onChange={(e) => onFieldsChange({ ...fields, prompt: e.target.value })}
            slotProps={{ inputLabel: { shrink: true } }}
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

      {/* The floating dock itself at bottom: matches PlayerDock geometry and glass styling. */}
      <Box
        ref={dockRef}
        sx={(t) => ({
          position: "relative",
          mx: { xs: 1.5, md: 3 },
          mb: { xs: 2, md: 3 },
          borderRadius: "20px",
          px: { xs: 1.5, md: 2.5 },
          py: 1.25,
          boxShadow: glassWebgl ? "none" : "0 12px 32px rgba(0,0,0,.30)",
          ...(glassWebgl ? { bgcolor: "transparent" } : surfaceStyle(t, t.palette.m3.surfaceContainerLow, "card")),
        })}
      >
        {/* Dock sheen animation layer (identical to PlayerDock) */}
        <Box sx={{ position: "absolute", inset: 0, borderRadius: "inherit", overflow: "hidden", pointerEvents: "none", zIndex: 1 }}>
          <Box
            sx={{
              position: "absolute",
              top: 0,
              bottom: 0,
              width: "34%",
              background: "linear-gradient(105deg, transparent, rgba(255,255,255,0.09), transparent)",
              transform: "translateX(-150%) skewX(-18deg)",
              animation: "dock-sheen 11s ease-in-out infinite",
              "@keyframes dock-sheen": {
                "0%, 55%": { transform: "translateX(-150%) skewX(-18deg)" },
                "85%, 100%": { transform: "translateX(400%) skewX(-18deg)" },
              },
              "@media (prefers-reduced-motion: reduce)": { animation: "none" },
            }}
          />
        </Box>

        <Box
          sx={{
            position: "relative",
            zIndex: 2,
            display: "flex",
            flexWrap: { xs: "wrap", sm: "nowrap" },
            alignItems: "center",
            gap: { xs: 1, sm: 1.5, md: 2.5 },
            minHeight: { xs: 48, md: 56 },
            minWidth: 0,
          }}
        >
          {/* Left FAB: Single Start / Stop toggle, never disabled, styled identically to PlayerDock FAB */}
          <Tooltip
            title={recording ? "Stop recording" : startChannel ? "Start recording" : "Pick a voice channel first"}
          >
            <IconButton
              ref={fabRef}
              onClick={handleToggle}
              aria-label={recording ? "Stop recording" : "Start recording"}
              sx={(t) => {
                const recBg = t.palette.error.main;
                return {
                  width: { xs: 48, md: 56 },
                  height: { xs: 48, md: 56 },
                  borderRadius: "999px",
                  flexShrink: 0,
                  position: "relative",
                  transition: "all .2s ease",
                  ...(recording
                    ? {
                        // High-contrast stop button: rich vivid red with pure white square & neon glow
                        bgcolor: recBg,
                        color: "#FFFFFF",
                        boxShadow: `0 0 20px ${alpha(recBg, 0.65)}, inset 0 1px 0 rgba(255,255,255,0.35)`,
                        "&:hover": {
                          bgcolor: recBg,
                          filter: "brightness(1.15)",
                          boxShadow: `0 0 26px ${alpha(recBg, 0.85)}, inset 0 1px 0 rgba(255,255,255,0.5)`,
                        },
                      }
                    : t.surface.islands
                    ? glassWebgl
                      ? fabFrost
                        ? {
                            bgcolor: alpha(fabTint, fabTintAlpha),
                            backdropFilter: `blur(${glassTuning.fabBlur}px)`,
                            WebkitBackdropFilter: `blur(${glassTuning.fabBlur}px)`,
                            boxShadow: `inset 0 1px 0 ${alpha("#FFFFFF", 0.25)}`,
                            color: t.palette.m3.onSurface,
                            "&:hover": {
                              bgcolor: alpha(fabTint, Math.min(fabTintAlpha + 0.15, 1)),
                            },
                          }
                        : {
                            bgcolor: alpha(fabTint, fabTintAlpha),
                            color: t.palette.m3.onSurface,
                            "&:hover": {
                              bgcolor: alpha(fabTint, Math.min(fabTintAlpha + 0.15, 1)),
                            },
                          }
                      : {
                          bgcolor: alpha(t.palette.primary.main, 0.42),
                          color: t.palette.primary.contrastText,
                          boxShadow: `inset 0 1px 0 ${alpha("#FFFFFF", 0.3)}, 0 6px 20px rgba(0,0,0,.45)`,
                          "&:hover": {
                            bgcolor: alpha(t.palette.primary.main, 0.55),
                          },
                        }
                    : {
                        bgcolor: "primary.main",
                        color: "primary.contrastText",
                        boxShadow:
                          t.palette.mode === "dark"
                            ? "0 6px 16px rgba(0,0,0,.4)"
                            : "0 6px 16px rgba(0,0,0,.18)",
                        "&:hover": {
                          bgcolor: "primary.main",
                          filter: "brightness(1.08)",
                        },
                      }),
                };
              }}
            >
              <Box
                component="span"
                sx={{
                  position: "relative",
                  zIndex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {recording ? (
                  <Box
                    sx={{
                      width: 18,
                      height: 18,
                      borderRadius: "4px",
                      bgcolor: "#FFFFFF",
                      boxShadow: "0 1px 4px rgba(0,0,0,0.4)",
                    }}
                  />
                ) : (
                  <Mic sx={{ fontSize: 28 }} />
                )}
              </Box>
            </IconButton>
          </Tooltip>

          {/* Live timer display */}
          <Typography
            sx={{
              ml: { xs: 0.25, md: 1 },
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
              fontSize: { xs: 15, sm: 20, md: 26 },
              fontWeight: 600,
              letterSpacing: { xs: "0.02em", md: "0.04em" },
              fontVariantNumeric: "tabular-nums",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {timer}
          </Typography>

          {/* REC pulse indicator */}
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

          <Box sx={{ flex: { xs: recording ? 1 : 0, sm: 1 }, minWidth: 0 }} />

          {/* Voice channel picker (dropdown) */}
          {!recording && channels.length > 0 && (
            <TextField
              select
              size="small"
              value={picked || myChannel?.channel_id || channels[0]?.id || ""}
              onChange={(e) => setPicked(e.target.value)}
              sx={{
                minWidth: 0,
                flex: { xs: "1 1 110px", sm: "0 1 190px" },
                maxWidth: { xs: "100%", sm: 220 },
                "& select": {
                  textOverflow: "ellipsis",
                },
              }}
              slotProps={{
                select: { native: true } as never,
                input: { startAdornment: null },
              }}
            >
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  🎙 #{c.name}
                </option>
              ))}
            </TextField>
          )}

          {/* Channel status & size info */}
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

          {/* Live transcript toggle */}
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
              {liveTranscript ? <Subtitles sx={{ fontSize: 22 }} /> : <SubtitlesOff sx={{ fontSize: 22 }} />}
            </IconButton>
          </Tooltip>
        </Box>
      </Box>
    </Box>
  );
}
