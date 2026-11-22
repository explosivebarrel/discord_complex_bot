import { useEffect, useRef, useState } from "react";
import { Box, IconButton, TextField, Tooltip, Typography } from "@mui/material";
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

/**
 * The recorder dock (Liquid Glass, mirrors the player dock): a REC/Stop
 * button protruding through the LEFT edge, a millisecond recording timer,
 * channel + participants, the live-transcript toggle and the session size.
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
  /** Start with the resolved channel id (my channel or picked one). */
  onStart: (channelId: string) => void;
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
  const { glassWebgl, glassTuning } = useAppTheme();
  const fabFrost = glassTuning.fabFrost;
  const fabKind = fabFrost ? "panel" : "lens";

  useEffect(() => {
    // Register after the first commit so the glass scene sees a laid-out node.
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

  const startedMs = active ? Date.parse(active.started_at.endsWith("Z") ? active.started_at : `${active.started_at}Z`) : 0;
  const timer = recording && startedMs ? elapsedTimer(startedMs, now) : "00:00:00.000";
  const sizeLabel = active ? bytesLabel(active.size_bytes ?? 0) : "0 B";
  // Idle start target: the viewer's channel, else the picked one from the
  // fallback dropdown.
  const [picked, setPicked] = useState("");
  const startChannel = active
    ? active.channel_id
    : (myChannel?.channel_id ?? picked ?? channels[0]?.id ?? "");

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
      {/* Content rides above the lens window so text is never distorted. */}
      <Box sx={{ position: "relative", zIndex: 1, display: "flex", alignItems: "center", gap: { xs: 1.5, md: 2.5 }, minHeight: 56 }}>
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
        {/* Channel + participants + disk size. */}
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
        {/* Live transcript toggle. */}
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
        {/* Stop while recording. */}
        {recording && (
          <Tooltip title="Stop recording">
            <IconButton
              onClick={onStop}
              aria-label="Stop recording"
              sx={{
                width: 44,
                height: 44,
                borderRadius: "50%",
                color: "error.main",
                bgcolor: "rgba(255,0,0,0.08)",
                "&:hover": { bgcolor: "rgba(255,0,0,0.15)" },
              }}
            >
              <MsIcon name="stop" fontSize={24} />
            </IconButton>
          </Tooltip>
        )}
      </Box>
      {/* The REC button protrudes through the LEFT edge of the dock. */}
      <Tooltip title={recording ? "Recording…" : "Start recording"}>
        <IconButton
          ref={fabRef}
          onClick={recording ? undefined : () => onStart(startChannel)}
          disabled={recording}
          aria-label={recording ? "Recording" : "Start recording"}
          sx={(t) => ({
            position: "absolute",
            left: -28,
            top: "50%",
            transform: "translateY(-50%)",
            width: 60,
            height: 60,
            borderRadius: "999px",
            zIndex: 2,
            // Same treatment as the player's play FAB (glass lens or frost
            // panel, primary tint), just protruding through the left edge.
            ...(fabFrost
              ? {
                  backdropFilter: `blur(${glassTuning.fabBlur ?? 12}px) saturate(1.4)`,
                  bgcolor: glassTuning.fabTint,
                  border: `1px solid ${t.surface.neonBorder ?? "rgba(255,255,255,.2)"}`,
                }
              : {}),
            color: recording ? "error.main" : t.palette.primary.contrastText,
            "&:hover": recording
              ? {}
              : { transform: "translateY(-50%) scale(1.06)" },
            ...(glassWebgl || fabFrost
              ? { bgcolor: recording ? t.palette.error.main : glassTuning.lensTint }
              : { bgcolor: recording ? t.palette.error.main : t.palette.primary.main }),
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
