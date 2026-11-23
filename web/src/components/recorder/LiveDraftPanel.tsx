import { useEffect, useRef } from "react";
import { Box, Chip, Typography } from "@mui/material";
import type { DraftSegment } from "../../api";

function stamp(seconds: number): string {
  const s = Math.floor(seconds);
  return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * Right-sidebar live draft transcript (A.2): rough in-flight lines from
 * the tiny model while the accurate transcription runs after the stop.
 * Segments arrive via WS + catch-up; they live in the viewer session only.
 */
export function LiveDraftPanel({
  segments,
  enabled,
  onEnable,
  active = true,
}: {
  segments: DraftSegment[];
  enabled: boolean;
  onEnable: (on: boolean) => void;
  active?: boolean;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [segments.length]);

  return (
    <Box sx={{ display: "flex", flexDirection: "column", height: "100%", gap: 1, p: 1.5 }}>
      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <Typography variant="overline" sx={{ color: "text.secondary" }}>
          Live draft
        </Typography>
        {active && (
          <Chip
            size="small"
            label={enabled ? "receiving" : "paused"}
            color={enabled ? "success" : "default"}
            onClick={() => onEnable(!enabled)}
            sx={{ cursor: "pointer" }}
          />
        )}
      </Box>
      <Box
        ref={boxRef}
        sx={{
          flex: 1,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 1,
          minHeight: 0,
        }}
      >
        {segments.length === 0 ? (
          <Typography variant="body2" sx={{ color: "text.secondary", px: 0.5, py: 1 }}>
            {!active
              ? "No recording in progress. Press the REC button in the dock below to begin recording."
              : enabled
              ? "Waiting for speech… draft lines appear a few seconds after each utterance."
              : "Live draft is paused. Toggle the subtitles button in the dock (or the chip above) to receive rough in-flight lines."}
          </Typography>
        ) : (
          segments.map((seg) => (
            <Box key={seg.seq} sx={{ px: 0.5 }}>
              <Typography component="span" variant="caption" sx={{ color: "text.secondary", mr: 1 }}>
                {stamp(seg.offset_s)}
              </Typography>
              <Typography component="span" variant="body2" sx={{ fontWeight: 600, mr: 1 }}>
                {seg.username}
              </Typography>
              <Typography component="span" variant="body2" sx={{ opacity: 0.85, fontStyle: "italic" }}>
                {seg.text}
              </Typography>
            </Box>
          ))
        )}
      </Box>
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        Draft lines are session-only; the accurate transcript replaces them
        after the recording stops.
      </Typography>
    </Box>
  );
}
