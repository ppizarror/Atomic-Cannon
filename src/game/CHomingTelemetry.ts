/**
 * CHomingTelemetry — what a guided round (extType 19) paints while it is steering, split out of
 * CGameController: the reachable-landing fan, the ground it lights, and the lock reticle.
 *
 * Pure presentation. The guidance itself lives in core/weapons/WeaponBehavior, which leaves its
 * latest solve on the shot; this only reads it. It is a class rather than free functions for one
 * reason — it owns the per-colour cache of recoloured reticle sprites.
 */
import {EXT} from '../core/weapons/WeaponBehavior';
import {getWeapon} from '../core/CWeapon';
import type {CShot} from '../core/CShot';
import type {ISpriteSource} from '../core/rendering/sprites';
import {makeCanvas2d} from '../util/canvas';

// ==========================================================================
// INTERFACES & TYPES
// ==========================================================================

/** What `draw` reads from the world. */
export interface HomingDrawEnv {
  shots: readonly CShot[];
  land: {readonly width: number; getHeightAt(x: number): number};
  assets: ISpriteSource;
  /** Render interpolation (0..1) between the last two sim steps. */
  alpha: number;
}

// ==========================================================================
// TUNING
// ==========================================================================

/**
 * Homing-round telemetry (extType 19) — the reachable-landing beam, the ground it lights, and the
 * lock reticle. Purely how the guided family is DRAWN; the guidance itself lives in
 * core/weapons/WeaponBehavior, and its per-weapon limits are stats on the weapon row.
 *
 * The COLOUR is not here: it comes from the weapon's own `blast`/`trail` particle via
 * `CWeapon.getColor()`, so a new guided round tints its beam, its lit ground and its reticle just
 * by naming a different effect in the data — and they can never drift from its actual trail.
 */
const HOMING = {
  /** How far past the landing points the beam is carried, ALONG its own direction of travel, so
   *  its closing rim stays out of sight. It MUST follow the beam: dropping the edge straight down
   *  instead runs the polygon's sides through a point below the landing arc, so they cross the
   *  real surface short of where the round lands — beam and lit ground part company in X. */
  FAN_SKIRT: 60,
  /** The lit-ground wash: additive, so it brightens terrain rather than tinting it. Deliberately
   *  near-subliminal — stronger and it stops reading as light and starts reading as paint. */
  GLOW_ALPHA: 0.13,
  /** …and how deep into the surface that wash reaches (px). */
  GLOW_H: 7,
  /** How far BELOW the target's anchor the reticle centres. `CTank.getPosition()` is the hull's
   *  TOP edge (`terrainHeight - tankHeight`), not its middle, so centring on the raw anchor rides
   *  half a tank high. tankHeight is 1.5x the hit radius, so half of it is 0.75x. */
  LOCK_DROP: 0.75,
  /** Reticle span as a multiple of the target's hit radius. 2.9 lands on the hull's own width
   *  (SIZE.W 46 vs SIZE.R 16), so the brackets sit snugly around the vehicle. Both terms scale
   *  with Player Size, so the fit holds at any tank size. */
  LOCK_SPAN: 2.9,
  /** Points the bounding trajectories are resampled to when blending between solves. Enough to
   *  keep a long curve smooth; the paths themselves are already sparse samples. */
  PATH_POINTS: 28,
} as const;

/** A point on `path` at fraction `u` of its length, interpolated between neighbours. Paths from
 *  two different solves have different lengths (they are trajectory samples, and the flight gets
 *  shorter), so they can only be blended by fraction — index-wise would compare the middle of one
 *  arc against the end of another. */
function samplePath(path: {x: number; y: number}[], u: number): {x: number; y: number} {
  if (path.length === 1) return path[0];
  const f = u * (path.length - 1);
  const i = Math.min(path.length - 2, Math.floor(f));
  const k = f - i;
  const a = path[i],
    b = path[i + 1];
  return {x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k};
}

/** Blend two paths into `n` points, `t` of the way from `from` to `to`. An empty `from` (the very
 *  first solve) simply yields `to`. */
function blendPaths(
  from: {x: number; y: number}[],
  to: {x: number; y: number}[],
  t: number,
  n: number,
): {x: number; y: number}[] {
  if (!to.length) return [];
  if (!from.length || t >= 1) return to;
  const out: {x: number; y: number}[] = [];
  for (let i = 0; i < n; i++) {
    const u = n === 1 ? 0 : i / (n - 1);
    const a = samplePath(from, u),
      b = samplePath(to, u);
    out.push({x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t});
  }
  return out;
}

// ==========================================================================
// CHomingTelemetry CLASS
// ==========================================================================

export class CHomingTelemetry {
  /**
   * A guided round's telemetry, drawn only while one is in the air and only after it relights:
   *
   *  • the REACHABLE FAN — where the missile could still put itself across its whole authority
   *    band. Widest at the apex, closing as the descent runs out of time to turn, so it reads as
   *    "this much correction is left".
   *  • the SURFACE GLOW — the ground inside that spread lit faintly, as if the fan were falling on
   *    it. Almost subliminal, but it is what stops the wedge looking like a flat decal pasted over
   *    the scene.
   *  • the LOCK — `target player.bmp` boxing the tank being steered at. It moves if the round
   *    re-targets mid-fall, which is the point of showing it at all.
   *
   * The wedge is a GRADIENT that fades out below the landing line, and its far edge is carried
   * under the terrain: a flat-alpha polygon ends on a hard rim exactly where the eye is already
   * looking, and the outline reads as a drawn border rather than a volume of light.
   */
  draw(ctx: CanvasRenderingContext2D, env: HomingDrawEnv): void {
    const {land, alpha} = env;
    for (const shot of env.shots) {
      // Telemetry belongs to STEERING, not to the motor: past the apex the sustainer is always
      // lit, but with nobody being chased there is no band to draw and no lock to paint.
      if (shot.isDead() || !shot.homingTarget) continue;
      const weapon = getWeapon(shot.getWeaponIndex());
      if (weapon.getExtType() !== EXT.HOMING) continue;
      // Straight from the weapon's `blast`/`trail` effect, so the telemetry is the round's own
      // colour rather than a house cyan every guided weapon would be stuck with.
      const color = weapon.getColor();
      const lock = this.lockSprite(color, env.assets);
      // The RENDER position, not the sim one: the sprite is drawn interpolated, so anchoring the
      // shaft to the raw sim position leaves it lagging the missile by up to a full step.
      const p = shot.renderPosition(alpha);
      // Guidance re-solves ten times a second, so the raw arrays hold still for 100 ms and then
      // jump — the band alone reading as a 10 fps game. Sweep from the previous solve to the
      // current one across that window instead; the geometry is smooth without paying for more
      // solves, at the cost of the band trailing the truth by up to one interval.
      const blend = shot.homingFanT;
      const fan = blendPaths(shot.homingFanPrev, shot.homingFan, blend, shot.homingFan.length);
      const L = blendPaths(shot.homingFanLPrev, shot.homingFanL, blend, HOMING.PATH_POINTS);
      const R = blendPaths(shot.homingFanRPrev, shot.homingFanR, blend, HOMING.PATH_POINTS);

      if (fan.length > 1) {
        // The region is bounded by the two EXTREME trajectories and the landing arc between
        // them, walked along the real curves — not chords from the missile, which dive into any
        // ground that rises in between and get clipped short of the very landing points they span.
        // Carried ALONG the beam (missile -> landing point), never straight down.
        const skirt = (q: {x: number; y: number}) => {
          const dx = q.x - p.x,
            dy = q.y - p.y;
          const d = Math.hypot(dx, dy) || 1;
          return {x: q.x + (dx / d) * HOMING.FAN_SKIRT, y: q.y + (dy / d) * HOMING.FAN_SKIRT};
        };
        const far = fan.reduce((a, b) => a + b.y, 0) / fan.length;
        const fanX0 = Math.min(...fan.map(f => f.x));
        const fanX1 = Math.max(...fan.map(f => f.x));
        const grad = ctx.createLinearGradient(p.x, p.y, p.x, far);
        // Lit from the nozzle down. Starting at zero and fading in made the beam appear to begin
        // in mid-air, detached from the missile it belongs to.
        grad.addColorStop(0, `${color}30`);
        grad.addColorStop(0.55, `${color}34`);
        grad.addColorStop(0.9, `${color}2e`);
        grad.addColorStop(1, `${color}12`); // still lit AT the ground it lands on
        ctx.save();
        // Clip to what the missile can actually SEE.
        const allX = [p.x, ...fan.map(f => f.x), ...L.map(q => q.x), ...R.map(q => q.x)];
        const cx0 = Math.max(0, Math.floor(Math.min(...allX)) - 4);
        const cx1 = Math.min(land.width - 1, Math.ceil(Math.max(...allX)) + 4);
        const STEP = 2;
        const horizon: {x: number; y: number; lit: boolean}[] = [];
        const sweep = (from: number, to: number, dir: number) => {
          let runMin = Infinity;
          const out: {x: number; y: number; lit: boolean}[] = [];
          for (let x = from; dir > 0 ? x <= to : x >= to; x += dir * STEP) {
            const cx = Math.min(land.width - 1, Math.max(0, Math.round(x)));
            const d = Math.abs(x - p.x);
            const h = land.getHeightAt(cx);
            const slope = d < 1 ? Infinity : (h - p.y) / d;
            const lit = slope <= runMin;
            if (lit) runMin = slope;
            out.push({x, y: d < 1 ? h : p.y + runMin * d, lit});
          }
          return out;
        };
        // Left half is swept back toward the missile so the assembled path runs cx0 -> cx1.
        horizon.push(...sweep(Math.min(p.x, cx1), cx0, -1).reverse());
        horizon.push(...sweep(Math.max(p.x, cx0), cx1, 1));
        ctx.beginPath();
        ctx.moveTo(cx0, -4000);
        for (const q of horizon) ctx.lineTo(q.x, q.y);
        ctx.lineTo(cx1, -4000);
        ctx.closePath();
        ctx.clip();
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        for (const q of L) ctx.lineTo(q.x, q.y);
        ctx.lineTo(skirt(fan[0]).x, skirt(fan[0]).y);
        for (let i = 1; i < fan.length; i++) {
          const a = skirt(fan[i - 1]),
            b = skirt(fan[i]);
          ctx.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
        }
        ctx.lineTo(skirt(fan[fan.length - 1]).x, skirt(fan[fan.length - 1]).y);
        for (let i = R.length - 1; i >= 0; i--) ctx.lineTo(R[i].x, R[i].y);
        ctx.closePath();
        ctx.fill();
        ctx.restore();

        // The lit ground: a thin additive wash hugging the surface, so terrain under the shaft
        // brightens instead of merely being tinted through. Driven by the SAME horizon sweep as
        // the clip — a column the beam cannot see must not glow, or the shadow is contradicted by
        // a lit strip running straight through it.
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = HOMING.GLOW_ALPHA;
        ctx.fillStyle = color;
        const inSpan = (x: number) => x >= fanX0 && x <= fanX1;
        let run: {x: number; y: number}[] = [];
        const flush = () => {
          if (run.length > 1) {
            ctx.beginPath();
            ctx.moveTo(run[0].x, run[0].y);
            for (const q of run) ctx.lineTo(q.x, q.y);
            for (let i = run.length - 1; i >= 0; i--) ctx.lineTo(run[i].x, run[i].y + HOMING.GLOW_H);
            ctx.closePath();
            ctx.fill();
          }
          run = [];
        };
        for (const q of horizon) {
          if (q.lit && inSpan(q.x)) run.push({x: q.x, y: q.y});
          else flush();
        }
        flush();
        ctx.restore();
      }

      // The lock, sized to BOX the hull rather than sit on the turret, pulsing gently so it reads
      // as live tracking rather than a decal.
      const t = shot.homingTarget;
      if (t?.isAlive()) {
        const tp = t.getPosition();
        const r = t.getHitRadius();
        const s = r * HOMING.LOCK_SPAN + Math.sin(shot.getAge() * 9) * 1.5;
        const cy = tp.y + r * HOMING.LOCK_DROP; // anchor is the hull TOP — drop to its middle
        ctx.save();
        ctx.globalAlpha = 0.55;
        ctx.imageSmoothingEnabled = false;
        if (lock) {
          ctx.drawImage(lock, Math.round(tp.x - s / 2), Math.round(cy - s / 2), s, s);
        } else {
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(tp.x - s / 2, cy - s / 2, s, s);
        }
        ctx.restore();
      }
    }
  }

  /** The lock reticle, recoloured once per colour and cached. `target player.bmp` is dark grey on
   *  black — as shipped it reads as a smudge over terrain and vanishes against sky, so the
   *  brackets are repainted in the firing weapon's own colour (`source-in` over the keyed art
   *  keeps the shape and its alpha). Keyed by colour because that now comes from the weapon data,
   *  so two guided rounds in flight can legitimately want different ones. Built lazily: the sprite
   *  only exists once the asset has decoded. */
  private lockSprite(color: string, assets: ISpriteSource): CanvasImageSource | null {
    const hit = this.m_locks.get(color);
    if (hit) return hit;
    const src = assets.getSprite('gui/target-player');
    if (!src) return null;
    const w = (src.bitmap as {width: number}).width;
    const h = (src.bitmap as {height: number}).height;
    const {cv, ctx} = makeCanvas2d(w, h);
    ctx.drawImage(src.bitmap, 0, 0);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, w, h);
    this.m_locks.set(color, cv);
    return cv;
  }

  // ========================================================================
  // MEMBER VARIABLES
  // ========================================================================

  private readonly m_locks = new Map<string, CanvasImageSource>();
}
