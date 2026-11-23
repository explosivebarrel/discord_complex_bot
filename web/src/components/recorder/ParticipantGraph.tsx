import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar, Box, Tooltip } from "@mui/material";
import { useTheme } from "@mui/material/styles";
import type { RecordingActive } from "../../api";

const NODE_R = 30;
const SPRING_LEN = 220;
const DAMP = 0.82;
const EDGE_DECAY = 0.15;
function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

type P = { x: number; y: number; vx: number; vy: number };

/**
 * Physical interaction graph of the live call: draggable avatars, soft
 * center gravity, co-speech links acting as springs. Avatars are HTML
 * elements absolutely positioned over an SVG lines layer (foreignObject
 * inside a transformed <g> glitches drag painting), positions painted
 * straight from a rAF loop without React re-renders.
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
  const containerRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const lineRefs = useRef<Map<string, SVGLineElement | null>>(new Map());
  const nodeRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const posRef = useRef<Map<string, P>>(new Map());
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

  // All rendered pairs with their spring weight: base 1 for every pair,
  // plus the accumulated co-speech weight on top.
  const springWeights = () => {
    const map = new Map<string, number>();
    for (let i = 0; i < participants.length; i += 1) {
      for (let j = i + 1; j < participants.length; j += 1) {
        map.set(pairKey(participants[i].user_id, participants[j].user_id), 1);
      }
    }
    for (const [key, weight] of edgesRef.current) {
      map.set(key, 1 + weight);
    }
    return map;
  };

  // The physics + paint loop.
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let decay = 0;

    const paint = () => {
      // Paint every rendered line: base edges (all pairs, faint) and
      // co-speech springs (weight > 0, thicker and brighter).
      for (const [key, line] of lineRefs.current) {
        const [a, b] = key.split("|");
        const pa = posRef.current.get(a);
        const pb = posRef.current.get(b);
        if (!line || !pa || !pb) continue;
        line.setAttribute("x1", String(pa.x));
        line.setAttribute("y1", String(pa.y));
        line.setAttribute("x2", String(pb.x));
        line.setAttribute("y2", String(pb.y));
        const weight = edgesRef.current.get(key) ?? 0;
        line.setAttribute("stroke-width", String(Math.min(1.5 + weight * 0.6, 5)));
        line.setAttribute("opacity", String(Math.min(0.3 + weight * 0.07, 0.9)));
      }
      // Node positions + speaking glow.
      for (const [uid, node] of nodeRefs.current) {
        const p = posRef.current.get(uid);
        if (!node || !p) continue;
        node.style.transform = `translate(${p.x - NODE_R}px, ${p.y - NODE_R}px)`;
        const isSpeaking = speakingRef.current.has(uid);
        node.style.borderColor = isSpeaking ? theme.palette.primary.main : theme.palette.divider;
        node.style.boxShadow = isSpeaking ? `0 0 16px ${theme.palette.primary.main}` : "none";
        node.style.opacity = isSpeaking ? "1" : "0.85";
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

      // Spring forces along all pairs (base springs keep the graph
      // connected; co-speech weight makes them stiffer).
      for (const [key, weight] of springWeights()) {
        const [a, b] = key.split("|");
        const pa = pos.get(a);
        const pb = pos.get(b);
        if (!pa || !pb) continue;
        const dx = pb.x - pa.x;
        const dy = pb.y - pa.y;
        const dist = Math.max(Math.hypot(dx, dy), 1);
        const f = ((dist - SPRING_LEN) / dist) * (2.4 + weight * 0.9) * dt;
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
          p.vx += (cx - p.x) * 0.8 * dt;
          p.vy += (cy - p.y) * 0.8 * dt;
        }
        // Pairwise repulsion.
        for (const [otherUid, q] of arr) {
          if (otherUid === uid) continue;
          const dx = p.x - q.x;
          const dy = p.y - q.y;
          const d2 = Math.max(dx * dx + dy * dy, 900);
          const f = (9000 / d2) * dt;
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

  // Faint base edges between every pair of participants — the graph reads
  // as connected from the first frame; co-speech strengthens them.
  const baseEdges = useMemo(() => {
    const list: { key: string; a: string; b: string }[] = [];
    for (let i = 0; i < participants.length; i += 1) {
      for (let j = i + 1; j < participants.length; j += 1) {
        list.push({
          key: pairKey(participants[i].user_id, participants[j].user_id),
          a: participants[i].user_id,
          b: participants[j].user_id,
        });
      }
    }
    return list;
  }, [participants]);

  const onNodePointerDown = (uid: string) => (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = { uid };
    (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
  };
  const onNodePointerMove = (uid: string) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.uid !== uid) return;
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const scale = size / rect.width;
    const px = ((e.clientX - rect.left) * scale);
    const py = ((e.clientY - rect.top) * scale);
    const p = posRef.current.get(uid);
    if (p) {
      p.x = Math.min(Math.max(px, NODE_R + 6), size - NODE_R - 6);
      p.y = Math.min(Math.max(py, NODE_R + 6), size - NODE_R - 6);
    }
  };
  const onNodePointerUp = () => {
    dragRef.current = null;
  };

  return (
    <Box
      ref={containerRef}
      sx={{
        position: "relative",
        flex: 1,
        minHeight: 0,
        // Square container keeps the physics coordinate space undistorted.
        width: size,
        maxWidth: "100%",
        maxHeight: "100%",
        mx: "auto",
      }}
    >
      <svg ref={svgRef} width={size} height={size} style={{ position: "absolute", inset: 0 }}>
        {baseEdges.map((e) => (
          <line
            key={e.key}
            ref={(el) => {
              lineRefs.current.set(e.key, el);
            }}
            stroke={theme.palette.primary.main}
            strokeLinecap="round"
            opacity={0.12}
          />
        ))}
      </svg>
      {participants.map((p) => (
        <Box
          key={p.user_id}
          ref={(el: HTMLDivElement | null) => {
            nodeRefs.current.set(p.user_id, el);
          }}
          onPointerDown={onNodePointerDown(p.user_id)}
          onPointerMove={onNodePointerMove(p.user_id)}
          onPointerUp={onNodePointerUp}
          onPointerCancel={onNodePointerUp}
          sx={{
            position: "absolute",
            top: 0,
            left: 0,
            width: NODE_R * 2,
            height: NODE_R * 2,
            borderRadius: "50%",
            border: "2px solid",
            borderColor: "divider",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "grab",
            touchAction: "none",
            transition: "box-shadow .25s, opacity .25s",
            willChange: "transform",
            userSelect: "none",
            "&:active": { cursor: "grabbing" },
          }}
        >
          <Tooltip title={p.username} placement="top">
            <Avatar src={p.avatar_url ?? undefined} sx={{ width: 50, height: 50, pointerEvents: "none" }}>
              {p.username.slice(0, 1)}
            </Avatar>
          </Tooltip>
        </Box>
      ))}
    </Box>
  );
}
