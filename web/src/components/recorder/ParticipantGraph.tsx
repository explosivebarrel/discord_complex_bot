import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar, Box, Tooltip } from "@mui/material";
import type { RecordingActive } from "../../api";

/** Edge weight between two participants (co-speech within the same 5s window). */
type EdgeMap = Map<string, number>;

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Interaction graph of the live call: participants on a circle (planar,
 * no crossings), an edge appears/thickens when two people speak in the
 * same 5-second window, the currently speaking vertex glows.
 */
export function ParticipantGraph({
  active,
  speaking,
  size = 460,
}: {
  active: RecordingActive;
  /** Current speaking user ids (kept by the parent from WS events). */
  speaking: Set<string>;
  size?: number;
}) {
  const participants = active.participants;
  const edgesRef = useRef<EdgeMap>(new Map());
  const [, setTick] = useState(0);

  // Register co-speech pairs whenever the speaking set changes.
  useEffect(() => {
    const ids = [...speaking];
    if (ids.length >= 2) {
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i + 1; j < ids.length; j += 1) {
          const key = pairKey(ids[i], ids[j]);
          edgesRef.current.set(key, Math.min((edgesRef.current.get(key) ?? 0) + 1, 12));
        }
      }
    }
  }, [speaking]);

  // Decay edge weights periodically so stale links fade out.
  useEffect(() => {
    const timer = setInterval(() => {
      const map = edgesRef.current;
      for (const [key, weight] of map) {
        const next = weight - 0.15;
        if (next <= 0.2) map.delete(key);
        else map.set(key, next);
      }
      setTick((t) => t + 1);
    }, 5000);
    return () => clearInterval(timer);
  }, []);

  const layout = useMemo(() => {
    const n = Math.max(participants.length, 1);
    const cx = size / 2;
    const cy = size / 2;
    const r = size / 2 - 56;
    return participants.map((p, i) => {
      const angle = (2 * Math.PI * i) / n - Math.PI / 2;
      return { ...p, x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) };
    });
  }, [participants, size]);

  const edges = useMemo(() => {
    const list: { from: number; to: number; weight: number }[] = [];
    for (let i = 0; i < layout.length; i += 1) {
      for (let j = i + 1; j < layout.length; j += 1) {
        const weight = edgesRef.current.get(pairKey(layout[i].user_id, layout[j].user_id)) ?? 0;
        if (weight > 0.01) list.push({ from: i, to: j, weight });
      }
    }
    return list;
  }, [speaking]);

  return (
    <Box sx={{ display: "flex", alignItems: "center", justifyContent: "center", flex: 1, minHeight: 0 }}>
      <svg width={size} height={size} style={{ maxWidth: "100%", maxHeight: "100%" }}>
        {edges.map((e) => {
          const a = layout[e.from];
          const b = layout[e.to];
          if (!a || !b) return null;
          return (
            <line
              key={`${e.from}-${e.to}`}
              x1={a.x}
              y1={a.y}
              x2={b.x}
              y2={b.y}
              stroke="var(--mui-palette-primary-main, #b39ddb)"
              strokeWidth={Math.min(1 + e.weight * 0.6, 5)}
              opacity={Math.min(0.25 + e.weight * 0.08, 0.85)}
              strokeLinecap="round"
            />
          );
        })}
        {layout.map((p) => {
          const isSpeaking = speaking.has(p.user_id);
          return (
            <foreignObject key={p.user_id} x={p.x - 30} y={p.y - 30} width={60} height={60}>
              <Tooltip title={p.username} placement="top">
                <Avatar
                  src={p.avatar_url ?? undefined}
                  sx={{
                    width: 56,
                    height: 56,
                    border: "2px solid",
                    borderColor: isSpeaking ? "primary.main" : "divider",
                    boxShadow: isSpeaking ? "0 0 18px rgba(179,157,219,.85)" : "none",
                    transition: "box-shadow .25s, border-color .25s",
                    cursor: "default",
                  }}
                >
                  {p.username.slice(0, 1)}
                </Avatar>
              </Tooltip>
            </foreignObject>
          );
        })}
      </svg>
    </Box>
  );
}
