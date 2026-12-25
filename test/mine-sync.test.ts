/**
 * Mines are authoritative net state: getNetSnapshot carries them (position, arm countdown, weapon,
 * owner-by-index), applyNetSnapshot reproduces them, and stateHash mixes them so a mine that drifted
 * / armed / detonated on one client but not another is DETECTED. Leaving mines out of the snapshot
 * makes such a divergence invisible to the drift detector and absent from reconnect bootstraps.
 */
import {describe, it, expect} from 'vitest';
import {makeCanvas} from './_dom';
import {CGameController} from '../src/game/CGameController';
import type {CTank} from '../src/core/CTank';

type Priv = {
  m_tanks: CTank[];
  m_mineField: {list(): readonly {x: number; owner: CTank | null; armed: number}[]};
  m_crateField: {list(): readonly {x: number; kind: string}[]; clear(): void};
  addCrate(x: number, forced?: string): void;
};
const priv = (gc: CGameController) => gc as unknown as Priv;

function game(): CGameController {
  const gc = new CGameController(makeCanvas());
  gc.setHumanCount(2);
  gc.startGame(2);
  return gc;
}

describe('mine net sync', () => {
  it('a snapshot round-trip reproduces mines and syncs the full hashed state', () => {
    const a = game();
    a.deployMine(123, 200, priv(a).m_tanks[0], 5);
    const snap = a.getNetSnapshot();
    expect(snap.mines).toHaveLength(1);
    expect(snap.mines?.[0]).toMatchObject({x: 123, weaponIndex: 5, ownerIdx: 0});

    const b = game(); // independent world (different random terrain, no mine)
    expect(b.stateHash()).not.toBe(a.stateHash());

    b.applyNetSnapshot(snap);

    // Everything the hash mixes — tanks, terrain, rng AND mines — is now identical.
    expect(b.stateHash()).toBe(a.stateHash());
    const m = priv(b).m_mineField.list()[0];
    expect(m.x).toBe(123);
    expect(m.owner).toBe(priv(b).m_tanks[0]); // owner re-linked from its index
  });

  it('stateHash reflects a mine and its arm state', () => {
    const a = game();
    const h0 = a.stateHash();

    a.deployMine(100, 200, null, 3);
    const h1 = a.stateHash();
    expect(h1).not.toBe(h0); // a new mine changes the hash

    priv(a).m_mineField.list()[0].armed = 0; // arming → armed transition
    expect(a.stateHash()).not.toBe(h1); // the armed state is part of the hash
  });
});

describe('crate net sync', () => {
  it('a snapshot round-trip reproduces crates and syncs the hashed state', () => {
    const a = game();
    priv(a).addCrate(321, 'health');
    const snap = a.getNetSnapshot();
    expect(snap.crates).toHaveLength(1);
    expect(snap.crates?.[0]).toMatchObject({x: 321, kind: 'health'});

    const b = game();
    expect(b.stateHash()).not.toBe(a.stateHash()); // b has no crate (+ different terrain)
    b.applyNetSnapshot(snap);

    expect(b.stateHash()).toBe(a.stateHash());
    expect(priv(b).m_crateField.list()).toHaveLength(1);
    expect(priv(b).m_crateField.list()[0]).toMatchObject({x: 321, kind: 'health'});
  });

  it('dropping a crate moves the hash through the rng cursor, not the crate itself', () => {
    // Crates are deliberately NOT hashed (their fall free-runs outside the lockstep window), but
    // rolling one draws from the seeded stream, and the cursor is.
    const a = game();
    const h0 = a.stateHash();
    priv(a).addCrate(200, 'weapon');
    const h1 = a.stateHash();
    expect(h1).not.toBe(h0);
    priv(a).m_crateField.clear();
    expect(a.stateHash()).toBe(h1); // the crate itself was never in it
  });
});
