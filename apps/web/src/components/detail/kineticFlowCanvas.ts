import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ConduitTone, KineticCircuitModel } from "./kineticFlowModel";

export interface SvgWireTrack {
  id: string;
  d: string;
  state: "idle" | "done" | "active";
  tone: ConduitTone;
}

interface Point {
  x: number;
  y: number;
}

interface NodeBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
}

interface TrackGeom {
  id: string;
  pts: Point[];
  len: number;
  state: "idle" | "done" | "active";
  tone: ConduitTone;
}

interface SpotlightGeom {
  box: NodeBox;
  tone: "copper" | "amber" | "teal";
}

interface EnergyComet {
  track: TrackGeom;
  t: number;
  speedPx: number;
}

interface ImpactRipple {
  x: number;
  y: number;
  tone: ConduitTone;
  life: number;
}

interface AmbientHeartbeat {
  track: TrackGeom;
  t: number;
}

function cssVar(name: string): string {
  if (typeof window === "undefined" || typeof getComputedStyle !== "function") return "";
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function measureNodeBox(el: Element, stageRect: DOMRect): NodeBox {
  const r = el.getBoundingClientRect();
  const left = r.left - stageRect.left;
  const top = r.top - stageRect.top;
  return {
    left,
    right: left + r.width,
    top,
    bottom: top + r.height,
    cx: left + r.width / 2,
    cy: top + r.height / 2,
    w: r.width,
    h: r.height,
  };
}

function polyLength(pts: Point[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
  }
  return Math.max(1, total);
}

function samplePoly(pts: Point[], u: number): Point {
  const clamped = Math.max(0, Math.min(1, u));
  const total = polyLength(pts);
  let target = clamped * total;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (target <= seg || i === pts.length - 1) {
      const k = seg > 0 ? target / seg : 0;
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
    }
    target -= seg;
  }
  return pts[pts.length - 1]!;
}

export function buildRoundedSvgPath(pts: Point[], radius = 10): string {
  if (pts.length < 2) return "";
  const cmds = [`M ${pts[0]!.x} ${pts[0]!.y}`];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const prev = pts[i - 1]!;
    const cur = pts[i]!;
    const next = pts[i + 1]!;
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    if (d1 < 0.5 || d2 < 0.5) {
      cmds.push(`L ${cur.x} ${cur.y}`);
      continue;
    }
    const r = Math.min(radius, d1 * 0.45, d2 * 0.45);
    const ax = +(cur.x - ((cur.x - prev.x) / d1) * r).toFixed(2);
    const ay = +(cur.y - ((cur.y - prev.y) / d1) * r).toFixed(2);
    const bx = +(cur.x + ((next.x - cur.x) / d2) * r).toFixed(2);
    const by = +(cur.y + ((next.y - cur.y) / d2) * r).toFixed(2);
    cmds.push(`L ${ax} ${ay} Q ${cur.x} ${cur.y} ${bx} ${by}`);
  }
  const last = pts[pts.length - 1]!;
  cmds.push(`L ${last.x} ${last.y}`);
  return cmds.join(" ");
}

function buildRoutePoints(
  boxes: Record<string, NodeBox>,
  kind: KineticCircuitModel["conduits"][number]["kind"],
  fromId: string,
  toId: string,
  stageH: number,
): Point[] | null {
  const from = boxes[fromId];
  const to = boxes[toId];
  if (!from || !to) return null;

  if (kind === "linear") {
    return [
      { x: from.right, y: from.cy },
      { x: to.left, y: to.cy },
    ];
  }
  if (kind === "fork_up" || kind === "fork_down") {
    const a = { x: from.right, y: from.cy };
    const b = { x: to.left, y: to.cy };
    const mx = a.x + (b.x - a.x) * 0.46;
    return [a, { x: mx, y: a.y }, { x: mx, y: b.y }, b];
  }
  if (kind === "merge_up" || kind === "merge_down") {
    const a = { x: from.right, y: from.cy };
    const b = { x: to.left, y: to.cy };
    const mx = Math.max(a.x + 8, b.x - 7);
    return [a, { x: mx, y: a.y }, { x: mx, y: b.y }, b];
  }
  if (kind === "adv_up") {
    if (to.left >= from.cx + 8) {
      const a = { x: from.cx, y: from.top };
      const b = { x: to.left, y: to.cy };
      return [a, { x: a.x, y: b.y }, b];
    }
    const portX = Math.max(from.left + 16, Math.min(from.right - 16, from.cx - 18));
    const targetX = Math.max(to.left + 18, Math.min(to.right - 18, portX));
    const a = { x: portX, y: from.top };
    const b = { x: targetX, y: to.bottom };
    const my = a.y + (b.y - a.y) * 0.5;
    return [a, { x: a.x, y: my }, { x: b.x, y: my }, b];
  }
  if (kind === "adv_down") {
    const entryX = Math.max(to.left + 16, Math.min(to.right - 16, to.cx + 22));
    const a = { x: from.cx, y: from.bottom };
    const b = { x: entryX, y: to.top };
    const my = a.y + (b.y - a.y) * 0.52;
    return [a, { x: a.x, y: my }, { x: b.x, y: my }, b];
  }
  if (kind === "rework_bus_upper") {
    const rev = boxes.review;
    const sync = boxes.sync;
    const maxRight = Math.max(from.right, rev?.right ?? from.right);
    const alleyY = rev ? (from.bottom + rev.top) / 2 : from.bottom + 8;
    const gutterX = sync ? maxRight + (sync.left - maxRight) * 0.44 : maxRight + 12;
    const maxBottom = Math.max(from.bottom, to.bottom, rev?.bottom ?? 0);
    const busY = Math.min(stageH - 18, maxBottom + 24);
    return [
      { x: from.cx, y: from.bottom },
      { x: from.cx, y: alleyY },
      { x: gutterX, y: alleyY },
      { x: gutterX, y: busY },
      { x: to.cx, y: busY },
      { x: to.cx, y: to.bottom },
    ];
  }
  if (kind === "rework_bus") {
    const maxBottom = Math.max(from.bottom, to.bottom, boxes.review?.bottom ?? 0);
    const busY = Math.min(stageH - 18, maxBottom + 24);
    return [
      { x: from.cx, y: from.bottom },
      { x: from.cx, y: busY },
      { x: to.cx, y: busY },
      { x: to.cx, y: to.bottom },
    ];
  }
  return null;
}

export function useKineticFlowCanvas(params: {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  model: KineticCircuitModel;
  taskRate: number;
  reducedMotion: boolean;
}): SvgWireTrack[] {
  const { canvasRef, stageRef, model, taskRate, reducedMotion } = params;
  const [svgTracks, setSvgTracks] = useState<SvgWireTrack[]>([]);
  const lastSigRef = useRef("");
  const geomRef = useRef<{ tracks: TrackGeom[]; spotlights: SpotlightGeom[] }>({
    tracks: [],
    spotlights: [],
  });
  const animRef = useRef<{
    comets: EnergyComet[];
    ripples: ImpactRipple[];
    heartbeats: AmbientHeartbeat[];
    emitAcc: number;
    rate: number;
    reduced: boolean;
  }>({
    comets: [],
    ripples: [],
    heartbeats: [],
    emitAcc: 0.42,
    rate: taskRate,
    reduced: reducedMotion,
  });

  const redrawRef = useRef<() => void>(() => {});
  const syncGeomRef = useRef<() => void>(() => {});
  const themeCacheRef = useRef<{ key: string; vars: Record<string, string> }>({
    key: "",
    vars: {},
  });

  const getCachedVar = (name: string): string => {
    const root = typeof document !== "undefined" ? document.documentElement : null;
    const key = root
      ? `${root.getAttribute("data-theme") ?? ""}|${typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: light)").matches : ""}`
      : "";
    if (themeCacheRef.current.key !== key) {
      themeCacheRef.current = { key, vars: {} };
    }
    if (!(name in themeCacheRef.current.vars)) {
      themeCacheRef.current.vars[name] = cssVar(name);
    }
    return themeCacheRef.current.vars[name]!;
  };

  animRef.current.rate = taskRate;
  animRef.current.reduced = reducedMotion;

  useLayoutEffect(() => {
    const syncGeometry = () => {
      const stage = stageRef.current;
      if (!stage) return;
      const stageRect = stage.getBoundingClientRect();
      const stageH = Math.max(1, stage.clientHeight || stageRect.height || 1);
      const boxes: Record<string, NodeBox> = {};
      stage.querySelectorAll("[data-kinetic-id]").forEach((el) => {
        const id = el.getAttribute("data-kinetic-id");
        if (id) boxes[id] = measureNodeBox(el, stageRect);
      });

      const nextTracks: TrackGeom[] = [];
      const nextSvgTracks: SvgWireTrack[] = [];
      for (const spec of model.conduits) {
        const rawPts = buildRoutePoints(boxes, spec.kind, spec.from, spec.to, stageH);
        if (!rawPts) continue;
        const pts = rawPts.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
        nextTracks.push({
          id: spec.id,
          pts,
          len: polyLength(pts),
          state: spec.state,
          tone: spec.tone,
        });
        nextSvgTracks.push({
          id: spec.id,
          d: buildRoundedSvgPath(pts, 10),
          state: spec.state,
          tone: spec.tone,
        });
      }
      const sig = nextSvgTracks.map((t) => `${t.id}:${t.state}:${t.tone}:${t.d}`).join("|");
      if (sig !== lastSigRef.current) {
        lastSigRef.current = sig;
        setSvgTracks(nextSvgTracks);
      }

      const nextSpots: SpotlightGeom[] = [];
      for (const sp of model.spotlightNodeIds) {
        const box = boxes[sp.id];
        if (box) nextSpots.push({ box, tone: sp.tone });
      }

      geomRef.current = { tracks: nextTracks, spotlights: nextSpots };

      const trackById = new Map(nextTracks.map((t) => [t.id, t]));
      const keptComets: EnergyComet[] = [];
      const seenActive = new Set<string>();
      for (const c of animRef.current.comets) {
        const refreshed = trackById.get(c.track.id);
        if (refreshed && refreshed.state === "active") {
          keptComets.push({ ...c, track: refreshed });
          seenActive.add(refreshed.id);
        }
      }
      if (!animRef.current.reduced) {
        const seedSpeed =
          210 * Math.max(0.55, Math.min(2.2, Math.max(animRef.current.rate, 110) / 150));
        for (const tr of nextTracks) {
          if (tr.state === "active" && !seenActive.has(tr.id)) {
            keptComets.push({ track: tr, t: 0.24, speedPx: seedSpeed });
            keptComets.push({ track: tr, t: 0.72, speedPx: seedSpeed });
          }
        }
        const prevHeartbeatT = new Map(animRef.current.heartbeats.map((hb) => [hb.track.id, hb.t]));
        const doneTracks = nextTracks.filter((tr) => tr.state === "done").slice(0, 6);
        animRef.current.heartbeats = doneTracks.map((track, idx) => ({
          track,
          t: prevHeartbeatT.get(track.id) ?? (idx * 0.19) % 1,
        }));
      } else {
        animRef.current.heartbeats = [];
      }
      animRef.current.comets = keptComets;
      redrawRef.current();
    };

    syncGeomRef.current = syncGeometry;
    syncGeometry();
  }, [model, stageRef]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      syncGeomRef.current();
    });
    ro.observe(stage);
    return () => ro.disconnect();
  }, [stageRef]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    if (!canvas || !stage) return;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    let rafId = 0;
    let lastTs = 0;
    let cancelled = false;

    const paletteOf = (tone: ConduitTone) => {
      if (tone === "teal") {
        return {
          head: getCachedVar("--comet-teal-head") || "currentColor",
          tail: getCachedVar("--comet-teal-tail") || "transparent",
          glow: getCachedVar("--comet-teal-glow") || "transparent",
        };
      }
      if (tone === "amber") {
        return {
          head: getCachedVar("--comet-amber-head") || "currentColor",
          tail: getCachedVar("--comet-amber-tail") || "transparent",
          glow: getCachedVar("--comet-amber-glow") || "transparent",
        };
      }
      if (tone === "crimson") {
        return {
          head: getCachedVar("--comet-crimson-head") || "currentColor",
          tail: getCachedVar("--comet-crimson-tail") || "transparent",
          glow: getCachedVar("--comet-crimson-glow") || "transparent",
        };
      }
      return {
        head: getCachedVar("--comet-copper-head") || "currentColor",
        tail: getCachedVar("--comet-copper-tail") || "transparent",
        glow: getCachedVar("--comet-copper-glow") || "transparent",
      };
    };

    const drawFrame = (dt: number) => {
      const stageEl = stageRef.current;
      const canvasEl = canvasRef.current;
      if (!stageEl || !canvasEl || !ctx) return;

      const stageRect = stageEl.getBoundingClientRect();
      const dpr = Math.min(4, Math.max(1, window.devicePixelRatio || 1));
      const w = Math.max(1, stageRect.width || stageEl.clientWidth || 1);
      const h = Math.max(1, stageRect.height || stageEl.clientHeight || 1);
      const pxW = Math.max(1, Math.round(w * dpr));
      const pxH = Math.max(1, Math.round(h * dpr));
      if (canvasEl.width !== pxW || canvasEl.height !== pxH) {
        canvasEl.width = pxW;
        canvasEl.height = pxH;
      }

      const { tracks, spotlights } = geomRef.current;
      const anim = animRef.current;
      const effectiveRate = Math.max(anim.rate, 110);
      const rateMult = Math.max(0.55, Math.min(2.2, effectiveRate / 150));

      ctx.save();
      ctx.scale(pxW / w, pxH / h);
      ctx.clearRect(0, 0, w, h);

      const spotClear = getCachedVar("--spot-clear") || "transparent";
      for (const sp of spotlights) {
        const spotColor = getCachedVar(`--spot-${sp.tone}`);
        if (!spotColor) continue;
        const r = Math.max(sp.box.w, sp.box.h) * 0.95;
        const g = ctx.createRadialGradient(sp.box.cx, sp.box.cy, 8, sp.box.cx, sp.box.cy, r);
        g.addColorStop(0, spotColor);
        g.addColorStop(1, spotClear);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(sp.box.cx, sp.box.cy, r, 0, Math.PI * 2);
        ctx.fill();
      }

      if (anim.reduced) {
        anim.comets = [];
        anim.ripples = [];
        anim.heartbeats = [];
        ctx.restore();
        return;
      }

      const wireDoneCol = getCachedVar("--wire-done");
      if (wireDoneCol && anim.heartbeats.length > 0) {
        for (const hb of anim.heartbeats) {
          hb.t = (hb.t + dt * 0.24) % 1;
          const pt = samplePoly(hb.track.pts, hb.t);
          ctx.save();
          ctx.globalAlpha = 0.42;
          ctx.fillStyle = wireDoneCol;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 2.3, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }

      anim.emitAcc += dt * rateMult;
      if (anim.emitAcc >= 0.42) {
        anim.emitAcc = 0;
        for (const tr of tracks) {
          if (tr.state === "active") {
            anim.comets.push({ track: tr, t: 0, speedPx: 210 * rateMult });
          }
        }
      }

      const nextComets: EnergyComet[] = [];
      for (const c of anim.comets) {
        c.t += (c.speedPx * dt) / c.track.len;
        if (c.t >= 1) {
          const endPt = c.track.pts[c.track.pts.length - 1]!;
          anim.ripples.push({ x: endPt.x, y: endPt.y, tone: c.track.tone, life: 1 });
          continue;
        }
        const pal = paletteOf(c.track.tone);
        const tailSpan = 0.28;
        const segs = 12;
        ctx.save();
        ctx.lineCap = "round";
        for (let i = 0; i < segs; i += 1) {
          const u0 = Math.max(0, c.t - tailSpan * ((i + 1) / segs));
          const u1 = Math.max(0, c.t - tailSpan * (i / segs));
          const p0 = samplePoly(c.track.pts, u0);
          const p1 = samplePoly(c.track.pts, u1);
          ctx.globalAlpha = (1 - i / segs) * 0.92;
          ctx.strokeStyle = pal.head;
          ctx.lineWidth = 3.4 * (1 - (i / segs) * 0.65);
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.stroke();
        }
        const head = samplePoly(c.track.pts, c.t);
        const hg = ctx.createRadialGradient(head.x, head.y, 0, head.x, head.y, 9);
        hg.addColorStop(0, pal.head);
        hg.addColorStop(0.45, pal.glow);
        hg.addColorStop(1, pal.tail);
        ctx.globalAlpha = 1;
        ctx.fillStyle = hg;
        ctx.beginPath();
        ctx.arc(head.x, head.y, 9, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        nextComets.push(c);
      }
      anim.comets = nextComets;

      const nextRipples: ImpactRipple[] = [];
      for (const rp of anim.ripples) {
        rp.life -= dt * 1.9;
        if (rp.life <= 0) continue;
        const pal = paletteOf(rp.tone);
        const rad = 4 + (1 - rp.life) * 16;
        ctx.save();
        ctx.globalAlpha = rp.life * 0.78;
        ctx.strokeStyle = pal.head;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, rad, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
        nextRipples.push(rp);
      }
      anim.ripples = nextRipples;

      ctx.restore();
    };

    const hasMotionWork = () => {
      if (animRef.current.reduced) return false;
      const hasActiveTrack = geomRef.current.tracks.some((t) => t.state === "active");
      return (
        hasActiveTrack ||
        animRef.current.comets.length > 0 ||
        animRef.current.ripples.length > 0 ||
        animRef.current.heartbeats.length > 0
      );
    };

    const loop = (ts: number) => {
      if (cancelled) return;
      const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.016;
      lastTs = ts;
      drawFrame(dt);
      if (hasMotionWork()) {
        rafId = requestAnimationFrame(loop);
      } else {
        rafId = 0;
        lastTs = 0;
      }
    };

    const triggerDrawOrStart = () => {
      if (cancelled) return;
      drawFrame(rafId ? 0 : 0.016);
      if (!rafId && hasMotionWork()) {
        lastTs = 0;
        rafId = requestAnimationFrame(loop);
      }
    };

    redrawRef.current = triggerDrawOrStart;
    triggerDrawOrStart();

    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            themeCacheRef.current.key = "";
            triggerDrawOrStart();
          })
        : null;
    mo?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    return () => {
      cancelled = true;
      redrawRef.current = () => {};
      mo?.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [canvasRef, stageRef, reducedMotion]);

  return svgTracks;
}
