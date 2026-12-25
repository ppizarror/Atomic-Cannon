/**
 * CMineField — the mines deployed on the field, split out of CGameController: where they lie, how
 * they fall when the ground under them is dug away, their arming delay, and who sets one off.
 *
 * Like {@link CCrateField}, it does NOT own the outcome. A mine going off carves terrain, damages
 * tanks and pays its owner, all of which are the controller's, so this detects the trigger and calls
 * back through {@link MineEnv.onTrigger}.
 *
 * Mines are lockstep state: their order, position and armed flag are mixed into the state hash and
 * ride the net snapshot, so `list`/`adopt` expose the array for that.
 */
import {TWO_PI} from '../math/num';
import {GameConfig} from '../core/CGameConfig';
import {getWeapon} from '../core/CWeapon';
import type {CTank} from '../core/CTank';
import type {ISpriteSource} from '../core/rendering/sprites';

// ==========================================================================
// INTERFACES & TYPES
// ==========================================================================

/** A deployed mine. */
export interface Mine {
  x: number;
  y: number;
  vy: number; // vertical fall speed — non-zero only while dropping into a fresh hole
  owner: CTank | null;
  weaponIndex: number;
  armed: number; // seconds until live (<= 0 = armed)
}

/** The world slice `update` reads. */
export interface MineEnv {
  groundAt(x: number): number;
  tanks: readonly CTank[];
  /** A live tank stepped on `mine`, which has already left the field — detonate it. */
  onTrigger(mine: Mine): void;
}

// ==========================================================================
// TUNING
// ==========================================================================

/** Seconds before a fresh mine goes live, so it doesn't trigger on the tank that laid it. */
const ARM_DELAY = 0.6;

/** A live tank whose centre comes this close (px) sets a mine off. */
const TRIGGER_RADIUS = 20;

/** Gravity (px/s²) a deployed mine falls under when the ground beneath it is carved away — so a
 *  mine left floating over a fresh hole drops onto the new surface instead of hanging in mid-air.
 *  Mirrors the tank fall in CTank.update(). */
const MINE_GRAVITY = 400;

// ==========================================================================
// CMineField CLASS
// ==========================================================================

export class CMineField {
  // ========================================================================
  // DEPLOYMENT
  // ========================================================================

  deploy(x: number, y: number, owner: CTank | null, weaponIndex: number): void {
    this.m_mines.push({x, y, vy: 0, owner, weaponIndex, armed: ARM_DELAY});
  }

  clear(): void {
    this.m_mines = [];
  }

  /** Replace the field wholesale from an authoritative snapshot. `vy` restarts at 0 — `settle`
   *  re-derives it from the terrain. */
  adopt(mines: readonly Omit<Mine, 'vy'>[]): void {
    this.m_mines = mines.map(m => ({...m, vy: 0}));
  }

  // ========================================================================
  // SIMULATION
  // ========================================================================

  /**
   * Keep deployed mines glued to the terrain: when the ground under a mine is carved away (an
   * explosion or cleaner digs a hole), the mine falls under gravity onto the new surface instead of
   * floating where it was laid — mirroring how a tank re-settles in CTank.update(). Called every
   * frame the mines are live, including during shot resolution so a mine drops in step with the
   * hole being dug (alongside the tank settling in updateShotInFlight). Returns whether any mine
   * moved, so the caller knows to repaint.
   */
  settle(dt: number, groundAt: (x: number) => number): boolean {
    let moved = false;
    for (const m of this.m_mines) {
      const surf = groundAt(Math.floor(m.x));
      if (m.y < surf - 0.5) {
        // Airborne over a fresh hole — fall onto the new surface.
        m.vy += MINE_GRAVITY * dt;
        m.y += m.vy * dt;
        if (m.vy >= 0 && m.y >= surf) {
          m.y = surf;
          m.vy = 0;
        }
        moved = true;
      } else {
        // Resting on the surface — stay glued to it as the terrain deforms.
        if (m.y !== surf) moved = true;
        m.y = surf;
        m.vy = 0;
      }
    }
    return moved;
  }

  /** Settle, count down the arming delays, and set off any armed mine a live tank is standing on.
   *  Returns whether any mine moved. */
  update(dt: number, env: MineEnv): boolean {
    const moved = this.settle(dt, env.groundAt);
    for (let i = this.m_mines.length - 1; i >= 0; i--) {
      const m = this.m_mines[i];
      if (m.armed > 0) {
        m.armed -= dt;
        continue;
      }
      if (!env.tanks.some(t => t.isAlive() && t.distanceTo(m.x, m.y) < TRIGGER_RADIUS)) continue;
      this.m_mines.splice(i, 1);
      env.onTrigger(m);
    }
    return moved;
  }

  // ========================================================================
  // RENDERING
  // ========================================================================

  draw(ctx: CanvasRenderingContext2D, assets: ISpriteSource): void {
    // Placed mines: the real spiked-mine sprite (weapons/mine.bmp), scaled to the
    // weapon's display `size` like its in-flight projectile and sat on the ground.
    for (const m of this.m_mines) {
      const weapon = getWeapon(m.weaponIndex);
      const sprite = assets.getSprite(`weapons/${weapon.getBitmap()}`);
      if (sprite) {
        const target = Math.max(6, weapon.getSize() * GameConfig.tankSizeScale);
        const k = target / Math.max(sprite.width, sprite.height);
        const dw = sprite.width * k,
          dh = sprite.height * k;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(sprite.bitmap, Math.round(m.x - dw / 2), Math.round(m.y - dh + 2), dw, dh);
      } else {
        // Fallback until the sprite loads: a small dot.
        ctx.fillStyle = '#b0b0b0';
        ctx.beginPath();
        ctx.arc(m.x, m.y - 4, 4, 0, TWO_PI);
        ctx.fill();
      }
    }
  }

  // ========================================================================
  // ACCESSORS & QUERIES
  // ========================================================================

  /** Live mines, in deploy order (the order the state hash mixes them in). */
  list(): readonly Mine[] {
    return this.m_mines;
  }

  /** Any mine still arming — its colour flips when it goes live, so the scene must keep repainting. */
  isArming(): boolean {
    return this.m_mines.some(m => m.armed > 0);
  }

  // ========================================================================
  // MEMBER VARIABLES
  // ========================================================================

  private m_mines: Mine[] = [];
}
