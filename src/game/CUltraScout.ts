/**
 * CUltraScout — what an Ultra (level 11) bot knows, split out of CGameController: it reads the live
 * match into the {@link UltraCtx} the pure planner scores, and remembers what the planner can't see
 * in a single frame — where each bot's last shot landed, who has been shelling whom, and what the
 * other side has been firing.
 *
 * It decides nothing. core/CBotUltraAI picks the action and the controller executes it; this only
 * supplies the facts. Everything it reads is public in the game (the HUD shows an opponent's arsenal
 * and credits), so the bot plans from what a player could see, not from hidden state.
 */
import {Vec2} from '../math/Vec2';
import {GameConfig} from '../core/CGameConfig';
import {weaponEnabled} from '../core/CGameContent';
import {getDefaultWeaponIndex, getWeapon, WEAPON_DATABASE, type CWeapon, type WeaponDef} from '../core/CWeapon';
import {isBeamWeapon, isNukeWeapon, ultraFiniteOffense} from '../core/botEconomy';
import {moveWeaponIndices, simulateShot, type AimField} from '../core/CBotAI';
import {
  NO_THREAT,
  rangePowerCorrection,
  ULTRA_PERSONALITIES,
  ULTRA_PERSONALITY_NAMES,
  type UltraAlly,
  type UltraCtx,
  type UltraThreat,
  type UltraWeapon,
  type UltraWeights,
} from '../core/CBotUltraAI';
import {isBeamExt} from '../core/weapons/WeaponBehavior';
import {EXT_CODE, UTILITY_EXT} from '../core/weapons/ExtType';
import type {CEconomy} from '../core/CEconomy';
import type {CLand} from '../core/CLand';
import type {CTank} from '../core/CTank';
import type {Crate} from './CCrateField';
import type {Mine} from './CMineField';

// ==========================================================================
// INTERFACES & TYPES
// ==========================================================================

/** The live match, as the scout reads it. Built by the controller for each bot turn. */
export interface ScoutEnv {
  tanks: readonly CTank[];
  land: CLand;
  /** The terrain slice the aim solver walks. */
  field: AimField;
  wind: {x: number; y: number};
  /** Gust clock at the moment the round will leave the barrel. */
  gustT0: number;
  /** Seconds from committing to a shot until it launches (think delay + FIRE wind-up). */
  launchDelay: number;
  crates: readonly Crate[];
  mines: readonly Mine[];
  /** The SEEDED match stream: personalities must come out the same on every client. */
  rng: {int(n: number): number};
  netMode: boolean;
  /** A Rounds/Points match in its last quarter. */
  finalRounds: boolean;
  enemiesOf(tank: CTank): CTank[];
  economyFor(tank: CTank): CEconomy;
  /** A tank's arsenal in HUD order. */
  arsenalOf(tank: CTank): WeaponDef[];
  /** A weapon's true footprint: Explosion Size and resolution folded in. */
  blastRadius(w: CWeapon): number;
  moveRange(w: CWeapon): number;
  aimDegToward(pivot: Vec2, target: Vec2): number;
  /** A tank's standing in the race the match is scored on. */
  scoreOf(tank: CTank): number;
}

/** One bot's last shot, and — once that exact shot lands — where. */
export interface RangedShot {
  targetX: number;
  weapon: number;
  angle: number;
  power: number;
  landedX?: number;
}

// ==========================================================================
// TUNING
// ==========================================================================

// Ranging correction tuning. "Same target" if the aim point moved less than this (px) — wide enough
// that a near-miss's kickback nudge doesn't reset the ranging.
const RANGE_TARGET_TOL = 110;
const RANGE_HIT_TOL = 18; // a landing within this of the target counts as a hit
const RANGE_BLOCKED_TOL = 120; // locked arc falling >this SHORT of the target = wall in the way → re-solve
// Damped: the physics estimate (range ∝ power²) under-reads the true sensitivity at long range, so
// gain 0.9 over-corrected ~1.7× and the shots oscillated. Half-stepping converges instead of ringing.
const RANGE_GAIN = 0.5; // fraction of the physics-estimated correction to apply
// Seconds of exposure a tank should assume when weighing whether to stand on fallout: roughly one
// full lap of the turn order, since radiation DOT ticks in every in-battle state, not only on the
// victim's own turn. Scaled by how many tanks are still taking turns.
const ULTRA_SEC_PER_TURN = 5;
const ULTRA_MAX_EXPOSURE = 45;
// How many arsenal rows a player can actually SEE on the panel at once, and therefore the only
// weapons an Ultra bot is allowed to know an opponent holds. Matches the HUD list geometry: the
// strip is 70.8% of the 138px panel (≈97.7px) at 19.5px per `.wrow` — five rows, the rest scrolled
// out of sight. Anything past those five is a surprise for the bot exactly as it is for the player.
const ULTRA_VISIBLE_WEAPONS = 5;
// Seconds from an Ultra bot committing to its turn until the round actually lands: the think delay,
// the FIRE wind-up, and a middling flight. A target has to survive this long for the shot to be
// worth firing — anything the fallout will finish first is a wasted round.
const ULTRA_NOMINAL_FLIGHT = 1.6;
// Weapon cost (credits) at/above which Ultra treats a round as premium ordnance to reserve.
const ULTRA_PREMIUM_COST_VALUE = 1200; // only genuinely pricey ordnance is "premium"

// ==========================================================================
// HELPERS
// ==========================================================================

/** Living SQUADMATES of `tank` — its own team, itself excluded. */
function alliesOf(tank: CTank, tanks: readonly CTank[]): CTank[] {
  return tanks.filter(t => t !== tank && t.isAlive() && !t.isSentry() && t.getTeamId() === tank.getTeamId());
}

// ==========================================================================
// CUltraScout CLASS
// ==========================================================================

export class CUltraScout {
  // ========================================================================
  // MEMORY
  // ========================================================================

  /** Forget everything — a new match starts with no ranges, no grudges and fresh personalities. */
  reset(): void {
    this.m_shots.clear();
    this.m_personality.clear();
    this.m_lastLife.clear();
    this.m_friendlyDamage.clear();
    this.m_teamFire.clear();
  }

  /** Remember the aim `bot` just fired on. `landedX` starts unset, so the landing that fills it is
   *  this shot's own. */
  recordShot(bot: CTank, shot: RangedShot): void {
    this.m_shots.set(bot, shot);
  }

  /** Drop `bot`'s ranging — it moved, so its firing geometry changed. */
  forgetRange(bot: CTank): void {
    this.m_shots.delete(bot);
  }

  /** `shooter`'s own primary round came down at `x`. Only the FIRST landing after firing counts, so
   *  it always pairs with the power that was actually fired. */
  noteLanding(shooter: CTank, x: number): void {
    const rec = this.m_shots.get(shooter);
    if (rec && rec.landedX === undefined) rec.landedX = x;
  }

  /** `shooter` took `life` off a squadmate. */
  noteFriendlyFire(shooter: CTank, life: number): void {
    this.m_friendlyDamage.set(shooter, (this.m_friendlyDamage.get(shooter) ?? 0) + life);
  }

  /** Log a round a tank actually fired, so its OPPONENTS can read intent and not just inventory. */
  noteShot(shooter: CTank, weaponIndex: number): void {
    if (shooter.isSentry()) return;
    const team = shooter.getTeamId();
    let rec = this.m_teamFire.get(team);
    if (!rec) {
      rec = {nukes: 0, beams: 0, earth: 0, shots: 0};
      this.m_teamFire.set(team, rec);
    }
    rec.shots++;
    if (isNukeWeapon(weaponIndex)) rec.nukes++;
    if (isBeamWeapon(weaponIndex)) rec.beams++;
    if (getWeapon(weaponIndex).getEarth() > 0) rec.earth++;
  }

  // ========================================================================
  // RANGING
  // ========================================================================

  /**
   * Correct a shot's power from the LAST shot's observed landing (Ultra ranging). The solver is
   * drift-blind and returns the same power every turn, so a shot that overshoots would loop forever;
   * here the bot walks it in like a human — overshoot ⇒ less power, undershoot ⇒ more. The correction
   * is taken off the power ACTUALLY FIRED last turn (not the solver's fresh value), so it accumulates
   * and converges (Newton-style: range ∝ power², so dPower ≈ power/(2·range) · missAlongRange).
   */
  rangedAim(
    botTank: CTank,
    plan: {targetX: number; weaponIndex: number; angleDeg: number; power: number},
    env: ScoutEnv,
  ): {weaponIndex: number; angleDeg: number; power: number} {
    // Beams are hitscan STRAIGHT rays — never arced or ranged. Fire exactly as the planner aimed
    // (straight at the target, full power); reusing a ballistic record's angle would bend the ray.
    if (isBeamWeapon(plan.weaponIndex))
      return {weaponIndex: plan.weaponIndex, angleDeg: plan.angleDeg, power: plan.power};
    // A SELF-targeted round (the planner's clean-self / dig-blast: fired near-vertically at our OWN
    // column to clear the dirt burying us) isn't a ranged shot at an enemy. An enemy standing close by
    // would put a stale ranging record within RANGE_TARGET_TOL of our own x and bend the dig into a
    // sideways arc that never frees the tank — so fire it exactly as planned.
    if (Math.abs(plan.targetX - botTank.getPosition().x) < 1)
      return {weaponIndex: plan.weaponIndex, angleDeg: plan.angleDeg, power: plan.power};
    const rec = this.m_shots.get(botTank);
    const sameTarget = rec && Math.abs(rec.targetX - plan.targetX) <= RANGE_TARGET_TOL;

    // WALK IT IN: same target + a recorded landing → LOCK the angle we last fired and correct only the
    // POWER off the observed miss (overshoot ⇒ less, short ⇒ more). This is the empirical feedback the
    // solver can't do (it re-solves blind each turn and repeats its systematic error). We keep the angle
    // constant so the power↔range relation is consistent and converges — bestAim's own angle wobbles
    // turn to turn on rough terrain, which is why gating on it never corrected. BUT first VERIFY the
    // locked arc still reaches: if a wall has grown and it now falls way SHORT, drop to bestAim's fresh
    // pair (which arcs over it) instead of ploughing into the hill.
    if (rec && sameTarget && rec.landedX !== undefined) {
      const power = rangePowerCorrection({
        selfX: botTank.getPosition().x,
        targetX: plan.targetX,
        lastPower: rec.power,
        landedX: rec.landedX,
        hitTol: RANGE_HIT_TOL,
        gain: RANGE_GAIN,
      });
      const origin = botTank.muzzleForAngle(rec.angle);
      const field = env.field;
      const sim = simulateShot(origin, rec.angle, power, env.wind, field, {x: plan.targetX, y: origin.y}, env.gustT0);
      const dir = Math.sign(plan.targetX - botTank.getPosition().x) || 1;
      const shortfall = (plan.targetX - sim.hitX) * dir; // >0 = lands on the near side of the target
      if (shortfall < RANGE_BLOCKED_TOL)
        // reaches (or overshoots — the correction fixes that)
        return {weaponIndex: plan.weaponIndex, angleDeg: rec.angle, power};
      // else the locked arc is blocked short → fall through to bestAim's fresh terrain-aware pair.
    }

    // FRESH pair (new target, changed terrain, or first shot): throw the real weapon with bestAim's own
    // matched (angle, power) — terrain- and gust-aware. Only a CAUTIOUS bot spends ONE Shell to measure a
    // true nuke on a genuinely fresh target, and never when all-in (scarce ammo).
    const cautious = this.weightsFor(botTank, env).premiumWaste >= 5000;
    const allIn = ultraFiniteOffense(env.economyFor(botTank)) <= 2;
    const measureFirst = !sameTarget && cautious && !allIn && isNukeWeapon(plan.weaponIndex);
    const wi = measureFirst ? getDefaultWeaponIndex() : plan.weaponIndex;
    return {weaponIndex: wi, angleDeg: plan.angleDeg, power: plan.power};
  }

  /** This Ultra bot's personality weights — drawn once per match from the seeded RNG (so it's stable
   *  for the bot and deterministic for network play), making two Ultra bots play divergent games. */
  private weightsFor(tank: CTank, env: ScoutEnv): UltraWeights {
    let w = this.m_personality.get(tank);
    if (!w) {
      const name = ULTRA_PERSONALITY_NAMES[env.rng.int(ULTRA_PERSONALITY_NAMES.length)];
      w = ULTRA_PERSONALITIES[name];
      this.m_personality.set(tank, w);
    }
    return w;
  }

  /** True if this Ultra bot lost life since the START of its previous turn — an enemy shelled it, so
   *  it now has our range. Updates the remembered life for next time. */
  private tookDamageSinceLastTurn(tank: CTank): boolean {
    const life = tank.getHealth().nLife;
    const prev = this.m_lastLife.get(tank);
    this.m_lastLife.set(tank, life);
    return prev !== undefined && life < prev - 1;
  }

  /** Number of living enemy tanks within `radius` of a tank — the "am I surrounded?" gauge that gates
   *  buying a death (kamikaze) weapon. */
  enemiesWithin(tank: CTank, radius: number, env: ScoutEnv): number {
    const p = tank.getPosition();
    return env.enemiesOf(tank).filter(t => t.distanceTo(p.x, p.y) <= radius).length;
  }

  // ========================================================================
  // READING THE OPPOSITION
  // ========================================================================

  /** Life the fallout at column x would cost a tank parked there until it acts again. Mirrors the DOT
   *  updateTanks actually applies (strongest live zone × elapsed), so the estimate matches the bill. */
  private radiationCost(x: number, env: ScoutEnv): number {
    if (!GameConfig.radiationDamage || env.netMode) return 0; // fallout is cosmetic in both cases
    if (!env.land.radiationAt(Math.floor(x))) return 0;
    let dps = 0,
      remaining = 0;
    for (const z of env.land.getRadiationZones()) {
      if (z.damagePerSecond > dps) dps = z.damagePerSecond;
      if (z.timeRemaining > remaining) remaining = z.timeRemaining;
    }
    if (dps <= 0) return 0;
    const living = env.tanks.filter(t => t.isAlive()).length || 1;
    const exposure = Math.min(remaining, Math.min(ULTRA_MAX_EXPOSURE, living * ULTRA_SEC_PER_TURN));
    return dps * exposure;
  }

  /** Seconds from committing to a turn until the round lands — what a target has to outlive to be
   *  worth shooting at. */
  impactSeconds(env: ScoutEnv): number {
    return env.launchDelay + ULTRA_NOMINAL_FLIGHT;
  }

  /**
   * How long `tank` has left if nobody touches it — the fallout it's parked in versus its shield,
   * hazmat and armor, in the same order {@link CTank.applyRadiationDamage} soaks them. Infinity when
   * it isn't on contaminated ground (or fallout is cosmetic). This is what stops an Ultra bot firing
   * at a tank on 1% life that's about to expire on its own: the round arrives after the funeral.
   */
  secondsToDie(tank: CTank, env: ScoutEnv): number {
    if (!GameConfig.radiationDamage || env.netMode) return Infinity;
    if (!env.land.radiationAt(Math.floor(tank.getPosition().x))) return Infinity;
    let dps = 0;
    for (const z of env.land.getRadiationZones()) if (z.damagePerSecond > dps) dps = z.damagePerSecond;
    if (dps <= 0) return Infinity;
    const h = tank.getHealth();
    // Hazmat and armor are percentage soaks applied AFTER the shield is stripped; at 100% either one
    // makes the tank immune to fallout, so it never dies of it.
    const soak = (1 - h.nHazmat / 100) * (1 - h.nArmor / 100);
    if (soak <= 0) return Infinity;
    // The shield eats the raw ticks first, then the remainder chips life through the soak.
    return h.nShield / dps + h.nLife / (dps * soak);
  }

  /**
   * What the OTHER side is holding and what they've been throwing. Weapons are visible in this game,
   * so an Ultra bot reads the enemy arsenal straight off their economy the way a human reads the depot
   * — that's what lets it answer a nuke build with beams and a self-burial instead of finding out the
   * hard way. The `fired*` tallies come from {@link noteShot}: capability is what they COULD
   * do, those are what they actually DO.
   */
  threatAgainst(botTank: CTank, env: ScoutEnv): UltraThreat {
    const threat: UltraThreat = {...NO_THREAT};
    for (const foe of env.enemiesOf(botTank)) {
      if (foe.isSentry()) continue; // a turret carries no arsenal to read
      const econ = env.economyFor(foe);
      threat.credits = Math.max(threat.credits, econ.getCredits());
      // ONLY what the panel actually shows. The arsenal list is a scrolling strip and a human reading
      // an opponent's turn sees the first ULTRA_VISIBLE_WEAPONS rows of it — nothing further down.
      // Reading the whole inventory here would be the bot seeing through the UI, so the threat model
      // is built from exactly the same rows, in exactly the same order (staple first, then buy order).
      // A nuke bought sixth is genuinely a surprise, to the bot as much as to the player.
      for (const def of env.arsenalOf(foe).slice(0, ULTRA_VISIBLE_WEAPONS)) {
        const i = def.index;
        const w = getWeapon(i);
        if (isNukeWeapon(i)) threat.hasNuke = true;
        if (isBeamWeapon(i)) threat.hasBeam = true;
        if (w.getEarth() > 0) threat.hasEarth = true;
        if (w.isCleaner()) threat.hasCleaner = true;
        const dmg = w.getDamage();
        if (dmg > threat.bigBlastDamage && !UTILITY_EXT.has(def.extType ?? 0)) threat.bigBlastDamage = dmg;
      }
      // What they can bring NEXT turn, not just what's on the panel now: the credit readout is on the
      // same LCD as the arsenal, so a war chest deep enough for the cheapest nuke is public knowledge
      // and worth planning around. It raises the expected incoming blast (enough to make turtling a
      // candidate) but never sets `hasNuke` — that stays reserved for a round we can actually SEE,
      // because money is an intention and a bought nuke is a commitment.
      const affordable = this.cheapestNukeDamage(econ.getCredits());
      if (affordable > threat.bigBlastDamage) threat.bigBlastDamage = affordable;

      const seen = this.m_teamFire.get(foe.getTeamId());
      if (seen) {
        threat.firedNukes += seen.nukes;
        threat.firedBeams += seen.beams;
        threat.firedEarth += seen.earth;
        threat.shotsSeen += seen.shots;
      }
    }
    return threat;
  }

  /** Damage of the heaviest nuke-class round `credits` could buy right now, or 0 if none is in reach. */
  private cheapestNukeDamage(credits: number): number {
    let best = 0;
    for (let i = 0; i < WEAPON_DATABASE.length; i++) {
      const cost = WEAPON_DATABASE[i].cost ?? 0;
      if (cost <= 0 || cost > credits || !weaponEnabled(i) || !isNukeWeapon(i)) continue;
      best = Math.max(best, getWeapon(i).getDamage());
    }
    return best;
  }

  /** The squad's shared kill target: the WEAKEST living enemy. Every squadmate derives it from the
   *  same public state, so they converge on one tank without passing notes — three half-dead enemies
   *  still shoot back, one dead one doesn't. Ties break on x so the pick is stable across clients. */
  private focusX(enemies: CTank[], env: ScoutEnv): number | undefined {
    let best: CTank | null = null,
      bestHp = Infinity;
    const impact = this.impactSeconds(env);
    for (const e of enemies) {
      if (this.secondsToDie(e, env) <= impact) continue; // don't rally the squad onto a dead man
      const h = e.getHealth();
      const hp = h.nLife + h.nShield;
      if (hp < bestHp || (hp === bestHp && best && e.getPosition().x < best.getPosition().x)) {
        best = e;
        bestHp = hp;
      }
    }
    return best ? best.getPosition().x : undefined;
  }

  /** Is the battle effectively decided? Only then does a teammate who is beating us stop being a
   *  teammate (see the planner's `hostility`). Retaliation against one who shot US needs no endgame. */
  private isEndgame(botTank: CTank, env: ScoutEnv): boolean {
    if (env.enemiesOf(botTank).length <= 1) return true;
    return env.finalRounds;
  }

  /** Gather the acting bot's world into the pure planner's input. */
  buildCtx(botTank: CTank, enemies: CTank[], env: ScoutEnv): UltraCtx {
    const econ = env.economyFor(botTank);
    const pos = botTank.getPosition();
    const h = botTank.getHealth();

    // Owned weapons, pre-resolved to the fields the blast scorer needs (Explosion Size + resolution
    // folded into `radius`, so the planner compares true footprints).
    const weapons: UltraWeapon[] = [];
    for (let i = 0; i < WEAPON_DATABASE.length; i++) {
      if (econ.getOwned(i) <= 0) continue;
      const w = getWeapon(i);
      const extNum = WEAPON_DATABASE[i].extType ?? 0;
      const rad = w.getRadiation();
      // Area reach from submunitions: a cluster's bomblets / an airburst's rain spread the damage
      // wide, so give those a bigger effective footprint (why Ultra favours them vs a spread group).
      const cluster = w.getClusterCount();
      let spread = cluster > 1 ? Math.min(160, Math.max(40, cluster * 15)) : 0;
      if (extNum === EXT_CODE.AIRBURST) spread = Math.max(spread, 120);
      weapons.push({
        index: i,
        ext: extNum,
        cost: WEAPON_DATABASE[i].cost ?? 0,
        count: econ.isUnlimited(i) ? Infinity : econ.getOwned(i),
        damage: w.getDamage(),
        radius: env.blastRadius(w),
        innerR: 0.5 * w.getSize(),
        spread,
        dotValue: rad.dmg * rad.time, // total damage-over-time this round lays down (gas / radioactive)
        earth: w.getEarth(),
        piercing: w.isRadioactive(),
        isBeam: isBeamExt(w.getExtType()),
        isCleaner: w.isCleaner(), // earth-remover (no damage) — digs the tank out when buried
        isMine: extNum === EXT_CODE.MINE, // deploys a persistent mine on impact (area denial)
        // Reserve nukes and other pricey ordnance for high-value shots.
        isPremium: w.isNukeClass() || (WEAPON_DATABASE[i].cost ?? 0) >= ULTRA_PREMIUM_COST_VALUE,
        // Offensive = a damaging round the bot may fire AT a target (Shell + beams included; the
        // utility/self-buff/death/mine/move/tracer/jet types are not).
        // Airburst detonates at the ARC APEX, not on the ground — the planner aims ballistic,
        // so it can't place one correctly; keep it out of the firing pool rather than wasting it.
        offensive: w.getDamage() > 0 && !UTILITY_EXT.has(extNum) && extNum !== EXT_CODE.AIRBURST,
      });
    }

    // A buried tank can't drive (startDrive refuses), so it has NO move range this turn — it must dig
    // out (cleaner), beam, or heal instead.
    const buried = botTank.isBuried();
    let moveMaxDist = 0;
    if (!buried) for (const i of moveWeaponIndices()) moveMaxDist = Math.max(moveMaxDist, env.moveRange(getWeapon(i)));

    return {
      self: {
        x: pos.x,
        y: pos.y,
        life: h.nLife,
        maxLife: botTank.getMaxLife(),
        shield: h.nShield,
        armor: h.nArmor,
        hazmat: h.nHazmat,
        credits: econ.getCredits(),
        onRadiation: env.land.radiationAt(Math.floor(pos.x)),
        buried,
        threatened: this.tookDamageSinceLastTurn(botTank),
        score: env.scoreOf(botTank),
      },
      enemies: enemies.map(e => {
        const c = e.getBodyCenter(); // aim at the collision CENTRE, not the hull top (beams grazed high)
        const eh = e.getHealth();
        return {
          x: c.x,
          y: c.y,
          life: eh.nLife,
          maxLife: e.getMaxLife(),
          shield: eh.nShield,
          hitRadius: e.getHitRadius(),
          buried: e.isBuried(),
          secondsToDie: this.secondsToDie(e, env), // already dying? then it isn't a target
        };
      }),
      weapons,
      crates: env.crates.map(c => ({x: c.x, kind: c.kind, amount: c.amount, landed: c.landed})),
      field: env.field,
      wind: env.wind,
      gustT0: env.gustT0,
      muzzleFor: (deg: number) => botTank.muzzleForAngle(deg),
      aimDegToward: (t: {x: number; y: number}) => env.aimDegToward(botTank.getTurretPivot(), new Vec2(t.x, t.y)),
      moveMaxDist,
      radiationAt: (x: number) => env.land.radiationAt(Math.floor(x)),
      radiationCostAt: (x: number) => this.radiationCost(x, env),
      mines: env.mines.map(m => m.x), // known mines — the bot won't drive over one
      weights: this.weightsFor(botTank, env), // this bot's personality (ruthless / cautious / …)
      rnd: Math.random,
      // Our own squad: the planner prices splash on them as a cost, and tracks which of them have been
      // putting rounds into their own side (see m_friendlyDamage).
      allies: alliesOf(botTank, env.tanks).map((a): UltraAlly => {
        const c = a.getBodyCenter();
        const ah = a.getHealth();
        return {
          x: c.x,
          y: c.y,
          life: ah.nLife,
          maxLife: a.getMaxLife(),
          shield: ah.nShield,
          hitRadius: a.getHitRadius(),
          betrayal: this.m_friendlyDamage.get(a) ?? 0,
          score: env.scoreOf(a),
        };
      }),
      threat: this.threatAgainst(botTank, env), // what the other side is holding / has been throwing
      focusX: this.focusX(enemies, env), // the squad's shared kill target (weakest enemy)
      endgame: this.isEndgame(botTank, env),
      impactSeconds: this.impactSeconds(env), // how long a target must survive to be worth shooting
    };
  }

  // ========================================================================
  // MEMBER VARIABLES
  // ========================================================================

  // Ultra ranging memory — ONE atomic record per bot: the last shot's aim (target + fired ANGLE +
  // power) and, once that exact shot lands on the ground, where it landed. Kept together (not two
  // maps) so the landing always belongs to the shot that produced it. The angle is held constant while
  // walking a target so the power↔range relation stays monotonic (a fresh solver angle each turn would
  // jump basins and the landing wouldn't track power) — only the power is corrected.
  private readonly m_shots = new Map<CTank, RangedShot>();
  // Each Ultra bot's personality (weights), drawn once per match so two Ultra bots play differently.
  private readonly m_personality = new Map<CTank, UltraWeights>();
  // Each Ultra bot's life at the START of its previous turn — a drop means an enemy has its range
  // (it was shelled during the opponent's turn), so it should seek cover.
  private readonly m_lastLife = new Map<CTank, number>();
  // FRIENDLY-FIRE LEDGER: life each tank has taken off its OWN side. Nobody keeps covering for the one
  // who keeps hitting them — a squadmate's Ultra planner reads this and slides that tank from "protect
  // at all costs" toward "fair game" as it climbs. Per battle (cleared with the rest of the match state).
  private readonly m_friendlyDamage = new Map<CTank, number>();
  // What each TEAM has actually been firing (nukes / beams / dirt), so an opponent can read intent on
  // top of inventory: a side that has thrown two nukes is telling you what the third one is for.
  private readonly m_teamFire = new Map<number, {nukes: number; beams: number; earth: number; shots: number}>();
}
