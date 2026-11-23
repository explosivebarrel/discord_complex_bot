import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar, Box, Tooltip } from "@mui/material";
import { alpha, useTheme } from "@mui/material/styles";
import type { RecordingActive } from "../../api";

const NODE_R = 30;
const SPRING_LEN = 180;
const DAMP = 0.92;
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

/**
 * Physical interaction graph of the live call:
 * - Real Hooke's law springs with inertia and fling momentum
 * - Collision repulsion preventing avatars from sticking together
 * - High-contrast visible edges with active neon glow during speech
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
  const dragRef = useRef<DragState | null>(null);
  const speakingRef = useRef(speaking);
  speakingRef.current = speaking;
  const [, setTick] = useState(0);

  const idsKey = participants.map((p) => p.user_id).join(",");

  // Initialize positions for new nodes in a circular formation around center.
  useEffect(() => {
    const pos = posRef.current;
    const cx = size / 2;
    const cy = size / 2;
    const n = Math.max(participants.length, 1);
    participants.forEach((p, idx) => {
      if (!pos.has(p.user_id)) {
        const angle = (idx / n) * Math.PI * 2 - Math.PI / 2;
        const initR = n === 1 ? 0 : Math.min(130, size * 0.28);
        pos.set(p.user_id, {
          x: cx + initR * Math.cos(angle),
          y: cy + initR * Math.sin(angle),
          vx: 0,
          vy: 0,
        });
      }
    });
    for (const uid of [...pos.keys()]) {
      if (!participants.some((p) => p.user_id === uid)) pos.delete(uid);
    }
    setTick((t) => t + 1);
  }, [idsKey, participants, size]);

  // Co-speech springs: strengthen edges when speakers are active
  useEffect(() => {
    const ids = [...speaking];
    if (ids.length >= 1 && participants.length >= 2) {
      for (const speakerId of ids) {
        for (const p of participants) {
          if (p.user_id !== speakerId) {
            const key = pairKey(speakerId, p.user_id);
            edgesRef.current.set(key, Math.min((edgesRef.current.get(key) ?? 0) + 1.5, 12));
          }
        }
      }
    }
  }, [speaking, participants]);

  // All rendered pairs with their spring weight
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

  // The physics + paint loop with real Hooke springs and fling inertia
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
        node.style.opacity = isSpeaking ? "1" : "0.88";
      }
    };

    const step = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.04);
      last = now;
      const pos = posRef.current;
      const cx = size / 2;
      const cy = size / 2;
      const arr = [...pos.entries()];
      const draggingUid = dragRef.current?.uid;

      // 1. Hooke's Law Spring forces between connected pairs
      for (const [key, weight] of springWeights()) {
        const [a, b] = key.split("|");
        const pa = pos.get(a);
        const pb = pos.get(b);
        if (!pa || !pb) continue;
        const dx = pb.x - pa.x;
        const dy = pb.y - pa.y;
        const dist = Math.max(Math.hypot(dx, dy), 1);
        const delta = dist - SPRING_LEN;
        const springK = 3.6 + weight * 1.0;
        const f = (delta / dist) * springK * dt;

        if (draggingUid !== a) {
          pa.vx += dx * f;
          pa.vy += dy * f;
        }
        if (draggingUid !== b) {
          pb.vx -= dx * f;
          pb.vy -= dy * f;
        }
      }

      // 2. Pairwise collision repulsion and soft center gravity
      for (const [uid, p] of arr) {
        if (draggingUid !== uid) {
          // Soft Hooke gravity toward center
          const dxc = cx - p.x;
          const dyc = cy - p.y;
          const dc = Math.hypot(dxc, dyc);
          if (dc > 20) {
            p.vx += (dxc / dc) * Math.min(dc * 0.8, 35) * dt;
            p.vy += (dyc / dc) * Math.min(dc * 0.8, 35) * dt;
          }
        }

        // Anti-overlap repulsion (Hooke push when dist < 2 * NODE_R + 20 = 80px)
        const minDist = NODE_R * 2 + 25;
        for (const [otherUid, q] of arr) {
          if (otherUid === uid) continue;
          const dx = p.x - q.x;
          const dy = p.y - q.y;
          const dist = Math.max(Math.hypot(dx, dy), 1);
          if (dist < minDist) {
            const push = ((minDist - dist) / dist) * 120 * dt;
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
        const pad = NODE_R + 8;
        if (p.x < pad) {
          p.x = pad;
          p.vx = -p.vx * 0.5;
        } else if (p.x > size - pad) {
          p.x = size - pad;
          p.vx = -p.vx * 0.5;
        }
        if (p.y < pad) {
          p.y = pad;
          p.vy = -p.vy * 0.5;
        } else if (p.y > size - pad) {
          p.y = size - pad;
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
  }, [size, theme, idsKey]);

  // Base edges between all participants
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

  // Pointer drag with momentum and velocity tracking for throw inertia
  const onNodePointerDown = (uid: string) => (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const scale = size / rect.width;
    const px = (e.clientX - rect.left) * scale;
    const py = (e.clientY - rect.top) * scale;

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
    const scale = size / rect.width;
    const px = (e.clientX - rect.left) * scale;
    const py = (e.clientY - rect.top) * scale;
    const now = performance.now();
    const dt = Math.max((now - drag.lastT) / 1000, 0.005);

    // Compute instantaneous drag velocity (momentum)
    const instVx = (px - drag.lastX) / dt;
    const instVy = (py - drag.lastY) / dt;
    drag.vx = drag.vx * 0.4 + instVx * 0.6;
    drag.vy = drag.vy * 0.4 + instVy * 0.6;
    drag.lastX = px;
    drag.lastY = py;
    drag.lastT = now;

    const p = posRef.current.get(uid);
    if (p) {
      p.x = Math.min(Math.max(px, NODE_R + 8), size - NODE_R - 8);
      p.y = Math.min(Math.max(py, NODE_R + 8), size - NODE_R - 8);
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
        p.vx = Math.min(Math.max(drag.vx, -900), 900);
        p.vy = Math.min(Math.max(drag.vy, -900), 900);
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
        minHeight: 0,
        width: size,
        maxWidth: "100%",
        maxHeight: "100%",
        mx: "auto",
        userSelect: "none",
      }}
    >
      <svg
        ref={svgRef}
        width={size}
        height={size}
        style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
      >
        {baseEdges.map((e) => (
          <line
            key={e.key}
            ref={(el) => {
              lineRefs.current.set(e.key, el);
            }}
            stroke={alpha(theme.palette.text.primary, 0.45)}
            strokeWidth={2}
            strokeLinecap="round"
            opacity={0.45}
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
      ))}
    </Box>
  );
}

