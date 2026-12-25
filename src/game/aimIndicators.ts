/**
 * aimIndicators — the on-field cues for the tank whose turn it is, split out of CGameController: the
 * drag-aim arrow, the target cross, the Move utility's green band and hint, the bouncing turn
 * triangle, and the tracer's numbered ranging pins.
 *
 * Free functions rather than a class: none of them holds state. WHETHER a cue shows is a turn-state
 * question, so those checks stay in the controller; everything here just draws what it is handed.
 */
import {strings} from '../i18n';
import {TWO_PI} from '../math/num';
import type {Sprite} from '../core/rendering/sprites';
import type {CenteredTextFn} from './CHitMarkers';

// ==========================================================================
// INTERFACES & TYPES
// ==========================================================================

interface Pt {
  x: number;
  y: number;
}

/** A tracer round's pin: where it landed, and the aim it was fired on. */
export interface AimMarker extends Pt {
  label?: string;
}

/** The stretch of terrain a Move utility may drive to. */
export interface MoveBand {
  x0: number;
  x1: number;
  groundAt(x: number): number;
  /** FIRE has armed placement: brighter, and outlined, as the cue to click a spot inside. */
  placing: boolean;
}

// ==========================================================================
// AIMING
// ==========================================================================

/** The hollow green block-arrow from the muzzle `o` to the committed aim point `t`. */
export function drawAimArrow(ctx: CanvasRenderingContext2D, o: Pt, t: Pt): void {
  const dx = t.x - o.x,
    dy = t.y - o.y;
  const ang = Math.atan2(dy, dx);
  // The whole shape scales with length (thickness too).
  const L = Math.hypot(dx, dy);

  // Block-arrow shape: base half 1, shaft-junction half 1.5, head half 4,
  // junction at 10/15, tip at 15 — all in units of L/15.
  const sh0 = L * (1 / 15); // base half-width
  const sh1 = L * (1.5 / 15); // shaft-junction half-width
  const hw = L * (4 / 15); // head half-width
  const jn = L * (10 / 15); // shaft/head junction
  const pts: [number, number][] = [
    [0, -sh0],
    [jn, -sh1],
    [jn, -hw],
    [L, 0],
    [jn, hw],
    [jn, sh1],
    [0, sh0],
  ];

  ctx.save();
  ctx.globalAlpha = 0.6;
  ctx.translate(o.x, o.y);
  ctx.rotate(ang);
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
  ctx.lineJoin = 'round';
  // Pure-green line (0x00ff00) over a black backing, no fill.
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 3.5;
  ctx.stroke();
  ctx.strokeStyle = '#00ff00';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
}

/** One target cross centred on `p`: the "target turret" reticle, or a drawn "+" until it loads. */
export function drawAimCross(ctx: CanvasRenderingContext2D, sprite: Sprite | null, p: Pt, alpha: number): void {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.imageSmoothingEnabled = false;
  if (sprite) {
    const s = 13;
    ctx.drawImage(sprite.bitmap, Math.round(p.x - s / 2), Math.round(p.y - s / 2), s, s);
  } else {
    const arm = 6,
      gap = 2;
    const path = () => {
      ctx.beginPath();
      ctx.moveTo(p.x - arm, p.y);
      ctx.lineTo(p.x - gap, p.y);
      ctx.moveTo(p.x + gap, p.y);
      ctx.lineTo(p.x + arm, p.y);
      ctx.moveTo(p.x, p.y - arm);
      ctx.lineTo(p.x, p.y - gap);
      ctx.moveTo(p.x, p.y + gap);
      ctx.lineTo(p.x, p.y + arm);
    };
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2.5;
    path();
    ctx.stroke();
    ctx.strokeStyle = '#e6e6e6';
    ctx.lineWidth = 1;
    path();
    ctx.stroke();
  }
  ctx.restore();
}

/** Tracer ranging markers: a persistent white pin at the impact with a centred NUMBER
 *  above it — the aim that round was fired on (see weaponDetonate), matching the
 *  original's numbered ranging label. */
export function drawAimMarkers(
  ctx: CanvasRenderingContext2D,
  markers: readonly AimMarker[],
  drawText: CenteredTextFn,
): void {
  for (const mk of markers) {
    ctx.save();
    // white pin (stem + head) on a thin black backing so it reads over any terrain
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(mk.x, mk.y);
    ctx.lineTo(mk.x, mk.y - 14);
    ctx.stroke();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(mk.x, mk.y - 14, 2.4, 0, TWO_PI);
    ctx.fill();
    if (mk.label) {
      // Ranging number in the game's outlined bitmap font — its baked outline keeps
      // it legible over any terrain.
      drawText(mk.label, mk.x, mk.y - 22, 1);
    }
    ctx.restore();
  }
}

// ==========================================================================
// MOVING
// ==========================================================================

/** The translucent green band hugging the terrain between `x0` and `x1`. */
export function drawMoveBand(ctx: CanvasRenderingContext2D, {x0, x1, groundAt, placing}: MoveBand): void {
  ctx.save();
  ctx.globalAlpha = placing ? 0.42 : 0.2;
  ctx.fillStyle = '#00ff00';
  ctx.beginPath();
  ctx.moveTo(x0, groundAt(x0));
  for (let x = x0; x <= x1; x++) ctx.lineTo(x, groundAt(x)); // along the surface
  for (let x = x1; x >= x0; x--) ctx.lineTo(x, groundAt(x) - 26); // up 26px = the band
  ctx.closePath();
  ctx.fill();
  if (placing) {
    ctx.globalAlpha = 0.95;
    ctx.strokeStyle = '#b6ffb6';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  ctx.restore();
}

/** The "click to move here" chip above column `cx`, with a marker line down to the surface. */
export function drawMoveHint(ctx: CanvasRenderingContext2D, cx: number, surfY: number): void {
  const label = strings.value.game.moveHint;
  ctx.save();
  ctx.font = '11px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const w = ctx.measureText(label).width + 14;
  const boxY = surfY - 44;
  ctx.globalAlpha = 0.85;
  ctx.fillStyle = '#0a2a0a';
  ctx.strokeStyle = '#b6ffb6';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.rect(cx - w / 2, boxY - 9, w, 18);
  ctx.fill();
  ctx.stroke();
  // A downward marker line from the chip to the destination surface.
  ctx.beginPath();
  ctx.moveTo(cx, boxY + 9);
  ctx.lineTo(cx, surfY - 2);
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#e8ffe8';
  ctx.fillText(label, cx, boxY);
  ctx.restore();
}

// ==========================================================================
// TURN
// ==========================================================================

/** The green triangle bouncing over the tank whose turn it is. `time` is the sim clock (s). */
export function drawTurnIndicator(ctx: CanvasRenderingContext2D, sprite: Sprite | null, pos: Pt, time: number): void {
  // Draw the green triangle sprite so its bottom tip points at (x, y).
  const drawTri = (x: number, y: number, alpha: number) => {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.imageSmoothingEnabled = false;
    if (sprite) {
      const w = 16,
        h = 16;
      ctx.drawImage(sprite.bitmap, x - w / 2, y - h, w, h);
    } else {
      ctx.fillStyle = '#22e04a';
      ctx.strokeStyle = '#0a3a12';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x - 9, y - 12);
      ctx.lineTo(x + 9, y - 12);
      ctx.lineTo(x, y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  };

  // A single green triangle bouncing over the tank's current position.
  const bob = Math.abs(Math.sin(time * 4)) * 8;
  drawTri(pos.x, pos.y - 5 - bob, 1);
}
