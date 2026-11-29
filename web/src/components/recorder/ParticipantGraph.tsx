import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  audioLevel = 0,
  audioBands,
}: {
  active: RecordingActive;
  /** Current speaking user ids (kept by the parent from WS events). */
  speaking: Set<string>;
  /** Real-time voice RMS level 0..1 from the active call. */
  audioLevel?: number;
  /** 4-band FFT spectrum [low, lowMid, highMid, high] in 0..1. */
  audioBands?: [number, number, number, number];
  size?: number;
}) {
  const theme = useTheme();
  const participants = active.participants;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lineRefs = useRef<Map<string, SVGLineElement | null>>(new Map());
  const nodeRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const posRef = useRef<Map<string, P>>(new Map());
  const edgesRef = useRef<Map<string, number>>(new Map());
  const dragRef = useRef<DragState | null>(null);
  const speakingRef = useRef(speaking);
  speakingRef.current = speaking;
  const audioLevelRef = useRef(audioLevel);
  audioLevelRef.current = audioLevel;
  const audioBandsRef = useRef<[number, number, number, number]>(
    audioBands ?? [audioLevel, audioLevel, audioLevel, audioLevel],
  );
  audioBandsRef.current = audioBands ?? [audioLevel, audioLevel, audioLevel, audioLevel];
  const [bounds, setBounds] = useState<{ width: number; height: number } | null>(null);
  const prevBoundsRef = useRef<{ width: number; height: number } | null>(null);
  const waveBandsRef = useRef<[number, number, number, number]>([0.16, 0.16, 0.16, 0.16]);

  // Measure container size synchronously before first paint so nodes spawn centered
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = (w: number, h: number) => {
      if (w > 50 && h > 50) {
        setBounds((prev) => (prev && prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    };
    updateSize(Math.round(el.clientWidth), Math.round(el.clientHeight));
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        updateSize(Math.round(entry.contentRect.width), Math.round(entry.contentRect.height));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const ids = useMemo(() => participants.map((p) => String(p.user_id)), [participants]);
  const idsKey = ids.join(",");

  const radius = useMemo(() => {
    const w = bounds?.width ?? 600;
    const h = bounds?.height ?? 400;
    const minDim = Math.min(w, h);
    return Math.max(90, Math.min(minDim * 0.28, 220));
  }, [bounds]);

  const planarEdges = useMemo(() => {
    return buildPlanarTopology(ids, radius);
  }, [ids, radius]);

  // Initialize or re-center positions for nodes in a circle around center
  useEffect(() => {
    if (!bounds) return;
    const pos = posRef.current;
    const cx = bounds.width / 2;
    const cy = bounds.height / 2;
    const n = Math.max(participants.length, 1);

    // Shift existing nodes if the container resized
    const prevB = prevBoundsRef.current;
    if (prevB && (prevB.width !== bounds.width || prevB.height !== bounds.height)) {
      const dx = cx - prevB.width / 2;
      const dy = cy - prevB.height / 2;
      for (const p of pos.values()) {
        p.x += dx;
        p.y += dy;
      }
    }
    prevBoundsRef.current = bounds;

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
  }, [idsKey, participants, bounds, radius]);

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

  // The physics + paint loop with Hooke's Law springs, fling inertia and layered waveform backdrop
  useEffect(() => {
    if (!bounds) return;
    let raf = 0;
    let last = performance.now();
    let decayTimer = 0;

    const paintBackdropWave = (nowMs: number, dt: number) => {
      const canvas = waveCanvasRef.current;
      if (!canvas) return;
      const dpr = window.devicePixelRatio || 1;
      const w = bounds.width;
      const h = bounds.height;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const isAnySpeaking = speakingRef.current.size > 0;
      const lvl = audioLevelRef.current;
      const rawBands = audioBandsRef.current;
      const smoothRate = Math.min(1, dt * 11);
      for (let i = 0; i < 4; i++) {
        const b = rawBands[i] > 0.01 ? rawBands[i] : lvl;
        const target = b > 0.01 ? 0.20 + b * 1.25 : isAnySpeaking ? 0.45 : 0.14;
        waveBandsRef.current[i] += (target - waveBandsRef.current[i]) * smoothRate;
      }

      const t = nowMs * 0.0012;
      const midY = h * 0.52;
      const maxH = Math.min(h * 0.28, 120);
      const primary = theme.palette.primary.main;
      const secondary = theme.palette.secondary.main;

      // Layers ordered low -> high frequency: bass (60-250Hz) to air/treble (3.5-12kHz)
      const layers = [
        { freq: 0.0032, speed: -0.6, phase: 4.5, scale: 1.15, color: secondary, topA: 0.14, botA: 0.0 },
        { freq: 0.0048, speed: 0.85, phase: 0.0, scale: 1.0, color: primary, topA: 0.22, botA: 0.0 },
        { freq: 0.0072, speed: -1.1, phase: 1.7, scale: 0.84, color: secondary, topA: 0.18, botA: 0.0 },
        { freq: 0.0105, speed: 1.45, phase: 3.1, scale: 0.68, color: primary, topA: 0.16, botA: 0.0 },
      ];

      for (let idx = 0; idx < layers.length; idx++) {
        const l = layers[idx];
        const baseH = maxH * waveBandsRef.current[idx];
        ctx.beginPath();
        const stepX = Math.max(8, Math.floor(w / 90));
        ctx.moveTo(0, h);
        for (let x = 0; x <= w + stepX; x += stepX) {
          const env = Math.sin((Math.min(x, w) / w) * Math.PI);
          const y =
            midY +
            Math.sin(x * l.freq + t * l.speed + l.phase) *
              Math.cos(x * l.freq * 0.45 - t * 0.5) *
              baseH *
              l.scale *
              (0.35 + 0.65 * env);
          ctx.lineTo(x, y);
        }
        ctx.lineTo(w, h);
        ctx.closePath();

        const grad = ctx.createLinearGradient(0, midY - baseH, 0, h);
        grad.addColorStop(0, alpha(l.color, l.topA));
        grad.addColorStop(0.65, alpha(l.color, l.topA * 0.35));
        grad.addColorStop(1, alpha(l.color, l.botA));
        ctx.fillStyle = grad;
        ctx.fill();

        // Subtle glowing crest line along the wave top
        ctx.beginPath();
        for (let x = 0; x <= w + stepX; x += stepX) {
          const env = Math.sin((Math.min(x, w) / w) * Math.PI);
          const y =
            midY +
            Math.sin(x * l.freq + t * l.speed + l.phase) *
              Math.cos(x * l.freq * 0.45 - t * 0.5) *
              baseH *
              l.scale *
              (0.35 + 0.65 * env);
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = alpha(l.color, l.topA * 1.4);
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }
    };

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
      paintBackdropWave(now, dt);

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
    if (p && bounds) {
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
      <canvas
        ref={waveCanvasRef}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          pointerEvents: "none",
          opacity: 0.75,
          maskImage: "linear-gradient(to right, transparent, black 10%, black 90%, transparent)",
          WebkitMaskImage: "linear-gradient(to right, transparent, black 10%, black 90%, transparent)",
        }}
      />
      <svg
        width="100%"
        height="100%"
        style={{ position: "absolute", inset: 0, pointerEvents: "none", zIndex: 1 }}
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
            zIndex: 2,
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
