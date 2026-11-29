import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar, Box, Tooltip } from "@mui/material";
import { alpha, useTheme } from "@mui/material/styles";
import type { RecordingActive } from "../../api";

const NODE_R = 30;
const DAMP = 0.93;
const EDGE_DECAY = 0.2;

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

type P = { x: number; y: number; vx: number; vy: number };
type DragState = {
  uid: string;
  lastX: number;
  lastY: number;
  lastT: number;
  vx: number;
  vy: number;
};

interface PlanarEdge {
  key: string;
  a: string;
  b: string;
  restLen: number;
}

/**
 * Generates a planar graph topology on N vertices arranged in a circle:
 * 1. An outer ring cycle (i <-> (i+1)%n) with rest length = chord distance.
 * 2. Planar chord triangulation chords without edge crossings.
 */
function buildPlanarTopology(ids: string[], radius: number): PlanarEdge[] {
  const n = ids.length;
  if (n <= 1) return [];
  if (n === 2) {
    const rest = Math.max(radius * 1.5, NODE_R * 2 + 35);
    return [{ key: pairKey(ids[0], ids[1]), a: ids[0], b: ids[1], restLen: rest }];
  }

  const edges: PlanarEdge[] = [];
  const added = new Set<string>();

  const addEdge = (i: number, j: number) => {
    const key = pairKey(ids[i], ids[j]);
    if (added.has(key)) return;
    added.add(key);
    const angularDiff = Math.min(Math.abs(i - j), n - Math.abs(i - j));
    const chord = 2 * radius * Math.sin((angularDiff * Math.PI) / n);
    const restLen = Math.max(chord, NODE_R * 2 + 25);
    edges.push({ key, a: ids[i], b: ids[j], restLen });
  };

  // 1. Outer cycle C_n
  for (let i = 0; i < n; i += 1) {
    addEdge(i, (i + 1) % n);
  }

  // 2. Planar triangulation chords from node 0 (fan triangulation guarantees zero edge crossings)
  if (n >= 4) {
    for (let i = 2; i <= n - 2; i += 1) {
      addEdge(0, i);
    }
  }

  return edges;
}

/**
 * Physical interaction graph of the live call:
 * - Real Hooke's law springs with inertia and fling momentum
 * - Planar triangulation without crossing edges
 * - Dynamically expands to fill all available space above the dock
 * - Soft center gravitational anchor and anti-overlap collision repulsion
 */
export function ParticipantGraph({
  active,
  speaking,
}: {
  active: RecordingActive;
  /** Current speaking user ids (kept by the parent from WS events). */
  speaking: Set<string>;
  size?: number;
}) {
  const theme = useTheme();
  const participants = active.participants;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Map<string, SVGLineElement | null>>(new Map());
  const nodeRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const posRef = useRef<Map<string, P>>(new Map());
  const edgesRef = useRef<Map<string, number>>(new Map());
  const dragRef = useRef<DragState | null>(null);
  const speakingRef = useRef(speaking);
  speakingRef.current = speaking;
  const [bounds, setBounds] = useState({ width: 600, height: 400 });

  // Measure container size to dynamically fill full width and height
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 50 && height > 50) {
          setBounds({ width: Math.round(width), height: Math.round(height) });
        }
      }
    });
    ro.observe(el);
    if (el.clientWidth > 50 && el.clientHeight > 50) {
      setBounds({ width: el.clientWidth, height: el.clientHeight });
    }
    return () => ro.disconnect();
  }, []);

  const ids = useMemo(() => participants.map((p) => String(p.user_id)), [participants]);
  const idsKey = ids.join(",");

  const radius = useMemo(() => {
    const minDim = Math.min(bounds.width, bounds.height);
    return Math.max(100, Math.min(minDim * 0.28, 220));
  }, [bounds.width, bounds.height]);

  const planarEdges = useMemo(() => {
    return buildPlanarTopology(ids, radius);
  }, [ids, radius]);

  // Initialize or re-center positions for nodes in a circle around center
  useEffect(() => {
    const pos = posRef.current;
    const cx = bounds.width / 2;
    const cy = bounds.height / 2;
    const n = Math.max(participants.length, 1);

    participants.forEach((p, idx) => {
      const uid = String(p.user_id);
      const existing = pos.get(uid);
      if (!existing) {
        const angle = (idx / n) * Math.PI * 2 - Math.PI / 2;
        const initR = n === 1 ? 0 : radius;
        pos.set(uid, {
          x: cx + initR * Math.cos(angle),
          y: cy + initR * Math.sin(angle),
          vx: 0,
          vy: 0,
        });
      }
    });

    for (const uid of [...pos.keys()]) {
      if (!participants.some((p) => String(p.user_id) === uid)) pos.delete(uid);
    }
  }, [idsKey, participants, bounds.width, bounds.height, radius]);

  // Co-speech springs: strengthen edges when speakers are active
  useEffect(() => {
    const activeSpeakers = [...speaking].map(String);
    if (activeSpeakers.length >= 1 && participants.length >= 2) {
      for (const speakerId of activeSpeakers) {
        for (const p of participants) {
          const pid = String(p.user_id);
          if (pid !== speakerId) {
            const key = pairKey(speakerId, pid);
            edgesRef.current.set(key, Math.min((edgesRef.current.get(key) ?? 0) + 1.5, 12));
          }
        }
      }
    }
  }, [speaking, participants]);

  // The physics + paint loop with Hooke's Law springs and fling inertia
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let decayTimer = 0;

    const paint = () => {
      const activeSpeaking = speakingRef.current;
      // Paint edges with clear contrast and glow when connected to speaking nodes
      for (const [key, line] of lineRefs.current) {
        const [a, b] = key.split("|");
        const pa = posRef.current.get(a);
        const pb = posRef.current.get(b);
        if (!line || !pa || !pb) continue;
        line.setAttribute("x1", String(pa.x));
        line.setAttribute("y1", String(pa.y));
        line.setAttribute("x2", String(pb.x));
        line.setAttribute("y2", String(pb.y));

        const isASpeaking = activeSpeaking.has(a);
        const isBSpeaking = activeSpeaking.has(b);
        const isEdgeActive = isASpeaking || isBSpeaking;
        const weight = edgesRef.current.get(key) ?? 0;

        if (isEdgeActive) {
          line.setAttribute("stroke", theme.palette.primary.main);
          line.setAttribute("stroke-width", isASpeaking && isBSpeaking ? "4" : "3");
          line.setAttribute("opacity", "0.95");
          line.style.filter = `drop-shadow(0 0 6px ${theme.palette.primary.main})`;
        } else {
          line.setAttribute("stroke", alpha(theme.palette.text.primary, 0.45));
          line.setAttribute("stroke-width", String(Math.min(2 + weight * 0.4, 4)));
          line.setAttribute("opacity", String(Math.min(0.4 + weight * 0.08, 0.85)));
          line.style.filter = "none";
        }
      }

      // Paint node positions and speaking avatars
      for (const [uid, node] of nodeRefs.current) {
        const p = posRef.current.get(uid);
        if (!node || !p) continue;
        node.style.transform = `translate(${p.x - NODE_R}px, ${p.y - NODE_R}px)`;
        const isSpeaking = activeSpeaking.has(uid);
        node.style.borderColor = isSpeaking ? theme.palette.primary.main : alpha(theme.palette.divider, 0.8);
        node.style.boxShadow = isSpeaking
          ? `0 0 20px ${theme.palette.primary.main}, inset 0 0 10px ${alpha(theme.palette.primary.main, 0.5)}`
          : "0 4px 12px rgba(0,0,0,0.3)";
        node.style.opacity = isSpeaking ? "1" : "0.92";
      }
    };

    const step = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.04);
      last = now;
      const pos = posRef.current;
      const cx = bounds.width / 2;
      const cy = bounds.height / 2;
      const arr = [...pos.entries()];
      const draggingUid = dragRef.current?.uid;

      // 1. Hooke's Law Spring forces between connected planar edges: F = -k * (dist - L0)
      for (const edge of planarEdges) {
        const pa = pos.get(edge.a);
        const pb = pos.get(edge.b);
        if (!pa || !pb) continue;
        const dx = pb.x - pa.x;
        const dy = pb.y - pa.y;
        const dist = Math.max(Math.hypot(dx, dy), 1);
        const delta = dist - edge.restLen;
        const weight = edgesRef.current.get(edge.key) ?? 0;
        const springK = 4.2 + weight * 1.2;
        const f = (delta / dist) * springK * dt;

        if (draggingUid !== edge.a) {
          pa.vx += dx * f;
          pa.vy += dy * f;
        }
        if (draggingUid !== edge.b) {
          pb.vx -= dx * f;
          pb.vy -= dy * f;
        }
      }

      // 2. Center gravity anchor & anti-collision repulsion
      for (const [uid, p] of arr) {
        if (draggingUid !== uid) {
          // Soft Hooke anchor pulling back toward screen center
          const dxc = cx - p.x;
          const dyc = cy - p.y;
          const dc = Math.hypot(dxc, dyc);
          if (dc > 10) {
            const centerK = 0.75;
            p.vx += (dxc / dc) * Math.min(dc * centerK, 60) * dt;
            p.vy += (dyc / dc) * Math.min(dc * centerK, 60) * dt;
          }
        }

        // Anti-overlap repulsion (Hooke push when dist < 2 * NODE_R + 25 = 85px)
        const minDist = NODE_R * 2 + 25;
        for (const [otherUid, q] of arr) {
          if (otherUid === uid) continue;
          const dx = p.x - q.x;
          const dy = p.y - q.y;
          const dist = Math.max(Math.hypot(dx, dy), 1);
          if (dist < minDist) {
            const push = ((minDist - dist) / dist) * 140 * dt;
            if (draggingUid !== uid) {
              p.vx += dx * push;
              p.vy += dy * push;
            }
          }
        }

        // 3. Inertia damping & position integration
        if (draggingUid === uid) {
          continue;
        }

        p.vx *= DAMP;
        p.vy *= DAMP;
        p.x += p.vx * dt;
        p.y += p.vy * dt;

        // Soft canvas boundary reflection
        const pad = NODE_R + 10;
        if (p.x < pad) {
          p.x = pad;
          p.vx = -p.vx * 0.5;
        } else if (p.x > bounds.width - pad) {
          p.x = bounds.width - pad;
          p.vx = -p.vx * 0.5;
        }
        if (p.y < pad) {
          p.y = pad;
          p.vy = -p.vy * 0.5;
        } else if (p.y > bounds.height - pad) {
          p.y = bounds.height - pad;
          p.vy = -p.vy * 0.5;
        }
      }

      paint();

      // Gradual edge decay for speaking history
      decayTimer += dt;
      if (decayTimer > 3) {
        decayTimer = 0;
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
  }, [bounds, planarEdges, theme]);

  // Pointer drag with momentum and velocity tracking for throw inertia
  const onNodePointerDown = (uid: string) => (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;

    dragRef.current = {
      uid,
      lastX: px,
      lastY: py,
      lastT: performance.now(),
      vx: 0,
      vy: 0,
    };
    (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
  };

  const onNodePointerMove = (uid: string) => (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.uid !== uid) return;
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const now = performance.now();
    const dt = Math.max((now - drag.lastT) / 1000, 0.005);

    // Compute instantaneous drag velocity (momentum)
    const instVx = (px - drag.lastX) / dt;
    const instVy = (py - drag.lastY) / dt;
    drag.vx = drag.vx * 0.35 + instVx * 0.65;
    drag.vy = drag.vy * 0.35 + instVy * 0.65;
    drag.lastX = px;
    drag.lastY = py;
    drag.lastT = now;

    const p = posRef.current.get(uid);
    if (p) {
      p.x = Math.min(Math.max(px, NODE_R + 8), bounds.width - NODE_R - 8);
      p.y = Math.min(Math.max(py, NODE_R + 8), bounds.height - NODE_R - 8);
      p.vx = 0;
      p.vy = 0;
    }
  };

  const onNodePointerUp = () => {
    const drag = dragRef.current;
    if (drag) {
      const p = posRef.current.get(drag.uid);
      if (p) {
        // Transfer throw velocity to particle for physical inertia!
        p.vx = Math.min(Math.max(drag.vx, -1100), 1100);
        p.vy = Math.min(Math.max(drag.vy, -1100), 1100);
      }
      dragRef.current = null;
    }
  };

  return (
    <Box
      ref={containerRef}
      sx={{
        position: "relative",
        flex: 1,
        width: "100%",
        height: "100%",
        minHeight: 0,
        overflow: "hidden",
        userSelect: "none",
        WebkitUserSelect: "none",
      }}
    >
      <svg
        width="100%"
        height="100%"
        style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
      >
        {planarEdges.map((e) => (
          <line
            key={e.key}
            ref={(el) => {
              if (el) lineRefs.current.set(e.key, el);
              else lineRefs.current.delete(e.key);
            }}
            stroke={alpha(theme.palette.text.primary, 0.45)}
            strokeWidth={2}
            strokeLinecap="round"
            opacity={0.45}
          />
        ))}
      </svg>
      {participants.map((p) => {
        const uid = String(p.user_id);
        return (
          <Box
            key={uid}
            ref={(el: HTMLDivElement | null) => {
              if (el) nodeRefs.current.set(uid, el);
              else nodeRefs.current.delete(uid);
            }}
            onPointerDown={onNodePointerDown(uid)}
            onPointerMove={onNodePointerMove(uid)}
            onPointerUp={onNodePointerUp}
            onPointerCancel={onNodePointerUp}
            onDragStart={(e) => e.preventDefault()}
          sx={{
            position: "absolute",
            top: 0,
            left: 0,
            width: NODE_R * 2,
            height: NODE_R * 2,
            borderRadius: "50%",
            border: "2.5px solid",
            borderColor: alpha(theme.palette.divider, 0.8),
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "grab",
            touchAction: "none",
            transition: "box-shadow .2s, border-color .2s",
            willChange: "transform",
            userSelect: "none",
            WebkitUserSelect: "none",
            "&:active": { cursor: "grabbing" },
          }}
        >
          <Tooltip title={p.username} placement="top">
            <Avatar
              src={p.avatar_url ?? undefined}
              slotProps={{ img: { draggable: false, style: { userSelect: "none", pointerEvents: "none" } } as never }}
              sx={{
                width: NODE_R * 2 - 6,
                height: NODE_R * 2 - 6,
                pointerEvents: "none",
                userSelect: "none",
              }}
            >
              {p.username.slice(0, 1)}
            </Avatar>
          </Tooltip>
        </Box>
        );
      })}
    </Box>
  );
}
