import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar, Box, Tooltip } from "@mui/material";
import { useTheme } from "@mui/material/styles";
import type { RecordingActive } from "../../api";

const NODE_R = 30;
const SPRING_LEN = 210;
const DAMP = 0.82;
const EDGE_DECAY = 0.15;

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Physical interaction graph of the live call: draggable avatars, co-speech
 * links act as springs pulling people together, a soft center gravity keeps
 * everyone from flying away, the current speaker glows. Positions live in a
 * ref and are painted straight onto the SVG in a rAF loop — no React
 * re-render per frame.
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
  const theme = useTheme();
  const participants = active.participants;
  const svgRef = useRef<SVGSVGElement | null>(null);
  const groupRefs = useRef<Map<string, SVGGElement | null>>(new Map());
  const lineRefs = useRef<Map<string, SVGLineElement | null>>(new Map());
  const posRef = useRef<Map<string, { x: number; y: number; vx: number; vy: number }>>(new Map());
  const edgesRef = useRef<Map<string, number>>(new Map());
  const dragRef = useRef<{ uid: string } | null>(null);
  const speakingRef = useRef(speaking);
  speakingRef.current = speaking;
  const [, setTick] = useState(0);

  const idsKey = participants.map((p) => p.user_id).join(",");

  // Initialize positions for new nodes (around the center).
  useEffect(() => {
    const pos = posRef.current;
    const cx = size / 2;
    const cy = size / 2;
    for (const p of participants) {
      if (!pos.has(p.user_id)) {
        const angle = Math.random() * Math.PI * 2;
        pos.set(p.user_id, {
          x: cx + 130 * Math.cos(angle),
          y: cy + 130 * Math.sin(angle),
          vx: 0,
          vy: 0,
        });
      }
    }
    for (const uid of [...pos.keys()]) {
      if (!participants.some((p) => p.user_id === uid)) pos.delete(uid);
    }
    setTick((t) => t + 1);
  }, [idsKey, participants, size]);

  // Co-speech springs: an edge gains weight when two people speak together.
  useEffect(() => {
    const ids = [...speaking];
    if (ids.length >= 2) {
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i + 1; j < ids.length; j += 1) {
          const key = pairKey(ids[i], ids[j]);
          edgesRef.current.set(key, Math.min((edgesRef.current.get(key) ?? 0) + 1.2, 14));
        }
      }
    }
  }, [speaking]);

  // The physics loop.
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let decay = 0;

    const paint = () => {
      // Edges with weight.
      for (const [key, weight] of edgesRef.current) {
        const line = lineRefs.current.get(key);
        const [a, b] = key.split("|");
        const pa = posRef.current.get(a);
        const pb = posRef.current.get(b);
        if (!line || !pa || !pb) continue;
        line.setAttribute("x1", String(pa.x));
        line.setAttribute("y1", String(pa.y));
        line.setAttribute("x2", String(pb.x));
        line.setAttribute("y2", String(pb.y));
        line.setAttribute("stroke-width", String(Math.min(1 + weight * 0.6, 5)));
        line.setAttribute("opacity", String(Math.min(0.3 + weight * 0.07, 0.9)));
      }
      // Nodes: position + speaking glow.
      for (const [uid, g] of groupRefs.current) {
        const p = posRef.current.get(uid);
        if (!g || !p) continue;
        g.setAttribute("transform", `translate(${p.x} ${p.y})`);
        const circle = g.querySelector("[data-avatar-ring='1']");
        if (circle) {
          const isSpeaking = speakingRef.current.has(uid);
          circle.setAttribute("stroke", isSpeaking ? theme.palette.primary.main : theme.palette.divider);
          circle.setAttribute(
            "filter",
            isSpeaking ? `drop-shadow(0 0 10px ${theme.palette.primary.main})` : "none",
          );
        }
      }
    };

    const step = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      const pos = posRef.current;
      const cx = size / 2;
      const cy = size / 2;
      const arr = [...pos.entries()];
      const dragging = dragRef.current?.uid;

      // Spring forces along co-speech edges.
      for (const [key, weight] of edgesRef.current) {
        const [a, b] = key.split("|");
        const pa = pos.get(a);
        const pb = pos.get(b);
        if (!pa || !pb) continue;
        const dx = pb.x - pa.x;
        const dy = pb.y - pa.y;
        const dist = Math.max(Math.hypot(dx, dy), 1);
        const f = ((dist - SPRING_LEN) / dist) * (2.2 + weight * 0.9) * dt;
        if (dragging !== a) {
          pa.vx += dx * f;
          pa.vy += dy * f;
        }
        if (dragging !== b) {
          pb.vx -= dx * f;
          pb.vy -= dy * f;
        }
      }

      for (const [uid, p] of arr) {
        // Soft center gravity.
        if (dragging !== uid) {
          p.vx += (cx - p.x) * 0.7 * dt;
          p.vy += (cy - p.y) * 0.7 * dt;
        }
        // Pairwise repulsion, keeps avatars from stacking.
        for (const [otherUid, q] of arr) {
          if (otherUid === uid) continue;
          const dx = p.x - q.x;
          const dy = p.y - q.y;
          const d2 = Math.max(dx * dx + dy * dy, 900);
          const f = (6000 / d2) * dt;
          if (dragging !== uid) {
            p.vx += (dx / Math.sqrt(d2)) * f;
            p.vy += (dy / Math.sqrt(d2)) * f;
          }
        }
        if (dragging === uid) {
          p.vx = 0;
          p.vy = 0;
          continue;
        }
        p.vx *= DAMP;
        p.vy *= DAMP;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.x = Math.min(Math.max(p.x, NODE_R + 6), size - NODE_R - 6);
        p.y = Math.min(Math.max(p.y, NODE_R + 6), size - NODE_R - 6);
      }

      paint();

      // Edge decay so stale links fade.
      decay += dt;
      if (decay > 5) {
        decay = 0;
        for (const [key, weight] of edgesRef.current) {
          const next = weight - EDGE_DECAY;
          if (next <= 0.2) edgesRef.current.delete(key);
          else edgesRef.current.set(key, next);
        }
      }
      raf = requestAnimationFrame(step);
    };

    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [size, theme, idsKey]);

  // Drag: pointer events resolved by hit-testing node distance.
  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = svgRef.current!.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * size;
    const py = ((e.clientY - rect.top) / rect.height) * size;
    let best: { uid: string; dist: number } | null = null;
    for (const [uid, p] of posRef.current) {
      const d = Math.hypot(p.x - px, p.y - py);
      if (d <= NODE_R + 8 && (!best || d < best.dist)) best = { uid, dist: d };
    }
    if (best) {
      dragRef.current = { uid: best.uid };
      svgRef.current!.setPointerCapture(e.pointerId);
    }
  };
  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!dragRef.current) return;
    const rect = svgRef.current!.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * size;
    const py = ((e.clientY - rect.top) / rect.height) * size;
    const p = posRef.current.get(dragRef.current.uid);
    if (p) {
      p.x = Math.min(Math.max(px, NODE_R + 6), size - NODE_R - 6);
      p.y = Math.min(Math.max(py, NODE_R + 6), size - NODE_R - 6);
    }
  };
  const onPointerUp = () => {
    dragRef.current = null;
  };

  const visibleEdges = useMemo(() => {
    const list: string[] = [];
    for (let i = 0; i < participants.length; i += 1) {
      for (let j = i + 1; j < participants.length; j += 1) {
        list.push(pairKey(participants[i].user_id, participants[j].user_id));
      }
    }
    return list;
  }, [participants]);

  return (
    <Box sx={{ display: "flex", alignItems: "center", justifyContent: "center", flex: 1, minHeight: 0 }}>
      <svg
        ref={svgRef}
        width={size}
        height={size}
        style={{ maxWidth: "100%", maxHeight: "100%", touchAction: "none", cursor: "grab" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {visibleEdges.map((pair) => (
          <line
            key={pair}
            ref={(el) => {
              lineRefs.current.set(pair, el);
            }}
            stroke={theme.palette.primary.main}
            strokeLinecap="round"
            opacity={0}
          />
        ))}
        {participants.map((p) => (
          <g
            key={p.user_id}
            ref={(el) => {
              groupRefs.current.set(p.user_id, el);
            }}
          >
            <circle data-avatar-ring="1" r={NODE_R + 2} fill="none" strokeWidth={2} />
            <foreignObject x={-NODE_R} y={-NODE_R} width={NODE_R * 2} height={NODE_R * 2}>
              <Tooltip title={p.username} placement="top">
                <Avatar src={p.avatar_url ?? undefined} sx={{ width: 52, height: 52, cursor: "grab" }}>
                  {p.username.slice(0, 1)}
                </Avatar>
              </Tooltip>
            </foreignObject>
          </g>
        ))}
      </svg>
    </Box>
  );
}
