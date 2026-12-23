// The ONE grant-mint path (UI_AS_APPS_SPEC §8.15). `mintConsentedGrants` turns a
// consent choice into durable §8.7/§8.15 grants. It is shared by EVERY surface
// that records a grant so they cannot drift:
//   - site-main's before-boot gate + the post-boot fallback (SandboxListener) at
//     `interactive` (M3) provenance,
//   - the M1 pre-auth write path (`applyPreAuth`) at `policy` provenance, in both
//     the browser (settings UI) and the backend `POST /preauth` executor.
//
// `mintPath` only stamps the §8.7 grant's PROVENANCE (the §8.11 audit label +
// revoke-cascade key); it does not change WHAT is minted — the §8.9 target check
// that bounds M1 lives in its caller (`m1PreAuth.ts`).
//
// Pure orchestration over the narrow `MintStore` port (3 methods). No React, no
// Firebase, no environment-specific logging: a caller passes `onError` to observe
// per-item failures (site-main wraps it with its `[Main-iframe]` logger; the
// backend logs with its own prefix), so this module never masquerades as a
// particular runtime.

import type { GrantMode, MintPath, MintStore, NetFetchHost } from './port';
import { isProposed, isSessionOnly } from './capabilities';

/** A consent-screen selection (structurally `MountConsentSelection` from
 *  site-main's editor layer; redefined here so this layer stays UI-free). */
export type ConsentSelection =
  | { uri: string; mode: GrantMode; kind: 'pick'; spaceId: string; name?: string }
  | { uri: string; mode: GrantMode; kind: 'create'; name?: string };

export interface MintResult {
  /** False if ANY grant failed to mint — the caller treats the start as failed. */
  ok: boolean;
  /** Whether the net:fetch host grant succeeded (vacuously true when none was
   *  requested) — the post-boot caller lifts the frame cap on this alone, even
   *  if a mount selection failed (matching its historical behavior). */
  netFetchOk: boolean;
  /** Whether the plain app-scoped capability grant succeeded (vacuously true when
   *  none was requested), R3-233. False when caps were requested but the store has
   *  no `grantAppCapabilities` (fail-loud, never validate-then-drop) or the write
   *  threw — the caller lifts those frame caps only on `true`. */
  capabilitiesOk: boolean;
  /** Successfully minted per-selection space ids (for post-boot provisioning). */
  minted: { selection: ConsentSelection; spaceId: string }[];
}

/** Observe a per-item mint failure (logging only — authority is unaffected). The
 *  `ctx` is a stable English phrase; the host decides how/whether to log it. */
export type MintErrorSink = (ctx: string, err: unknown) => void;

/**
 * Turn an Allow choice into durable grants: net:fetch hosts (all-or-nothing —
 * the screen showed exactly these), then per mount selection create-or-bind the
 * space to its slot and record the §8.7 grant. Never throws; per-item failures
 * are surfaced through `ok`/`netFetchOk` (and `onError`, if provided).
 *
 * The durable §8.7 grant IS the binding now (no separate slot): `declaredUri`
 * records which §11.4 declared mount it satisfies, so a later boot re-provisions
 * it without re-consent.
 */
export async function mintConsentedGrants(
  store: MintStore,
  uid: string,
  appKey: string,
  selections: readonly ConsentSelection[],
  netFetchHosts: readonly NetFetchHost[],
  mintPath: MintPath = 'interactive',
  onError?: MintErrorSink,
  /** PLAIN app-scoped on/off capabilities to grant (R3-233) — `task:invoke`,
   *  `llm:chat`, `contribute:self`, `diagnostics:read`. NOT `net:fetch` (host-
   *  parameterized — granted via `netFetchHosts` above); the caller (`applyPreAuth`)
   *  filters host-parameterized caps out. Defaults to none, so existing callers that
   *  only mint mounts + hosts are unaffected. */
  capabilities: readonly string[] = [],
  /** R3-692 — the RAW principal of the frame the consent was given in (the space-
   *  grant principal: `stage`, `editor.tools`, …). Threaded into the net:fetch,
   *  capability AND space mints; each adapter qualifies it (stage / legacy ⇒ the
   *  bare record). Spread ONLY when defined, so a call without it hands the store
   *  exactly the 0.2.0 parameter objects (no `principal` key at all). M1
   *  `applyPreAuth` passes `STAGE_PRINCIPAL` (port.ts) to a principal-keyed store
   *  (R3-1019: a policy grant is the stage's, and is stamped so it is keyed,
   *  not LEGACY_UNKEYED) and nothing to an unmarked one. */
  principal?: string,
): Promise<MintResult> {
  if (capabilities.some(isSessionOnly)) {
    onError?.('session-only capability cannot be minted by durable consent', new Error('Session handshake required'));
    return { ok: false, netFetchOk: false, capabilitiesOk: false, minted: [] };
  }
  if (capabilities.some(isProposed)) {
    onError?.('proposed capability cannot be minted', new Error('No verb gates on this capability yet'));
    return { ok: false, netFetchOk: false, capabilitiesOk: false, minted: [] };
  }
  // `{}` when absent — never `{ principal: undefined }`, which would change the
  // params' key set (and a Firestore adapter that forwards fields would reject it).
  const p = principal === undefined ? {} : { principal };
  // The throw-never-write-bare contract, enforced here rather than trusted (R3-692): a
  // principal goes only to a store that declares it keys consent by principal. Any
  // other store would silently write this principal's consent where the stage reads it,
  // so each principal-carrying mint fails closed instead.
  const unkeyed = principal !== undefined && store.principalKeyedConsent !== true;
  const unkeyedError = () =>
    new Error('this store does not key consent by principal (MintStore.principalKeyedConsent)');
  let ok = true;
  let netFetchOk = true;
  if (netFetchHosts.length > 0 && unkeyed) {
    onError?.('net:fetch grant refused: principal-keyed consent unsupported by this store', unkeyedError());
    ok = false;
    netFetchOk = false;
  } else if (netFetchHosts.length > 0) {
    try {
      await store.grantNetFetchHosts({ uid, appKey, hosts: netFetchHosts, ...p });
    } catch (err) {
      onError?.('net:fetch grant failed', err);
      ok = false;
      netFetchOk = false;
    }
  }
  // Plain app-scoped capability grants (R3-233). Fail LOUD if asked to mint caps but
  // the adapter has no `grantAppCapabilities` — a silent skip would resurrect the
  // exact validate-then-drop bug this fixes.
  let capabilitiesOk = true;
  if (capabilities.length > 0) {
    if (unkeyed) {
      onError?.('capability grant refused: principal-keyed consent unsupported by this store', unkeyedError());
      ok = false;
      capabilitiesOk = false;
    } else if (!store.grantAppCapabilities) {
      onError?.('capability grant unsupported by this store', new Error('grantAppCapabilities not implemented'));
      ok = false;
      capabilitiesOk = false;
    } else {
      try {
        await store.grantAppCapabilities({ uid, appKey, capabilities, mintPath, ...p });
      } catch (err) {
        onError?.('capability grant failed', err);
        ok = false;
        capabilitiesOk = false;
      }
    }
  }
  const minted: MintResult['minted'] = [];
  for (const sel of selections) {
    if (unkeyed) {
      onError?.('space grant refused: principal-keyed consent unsupported by this store', unkeyedError());
      ok = false;
      continue;
    }
    try {
      const spaceId =
        sel.kind === 'create'
          ? await store.createSpace({ owner: uid, name: sel.name, appKey })
          : sel.spaceId;
      await store.grantSpaceToApp({
        uid,
        appKey,
        spaceId,
        name: sel.name,
        mode: sel.mode,
        declaredUri: sel.uri,
        mintPath,
        ...p,
      });
      minted.push({ selection: sel, spaceId });
    } catch (err) {
      onError?.('consent grant minting failed', err);
      ok = false;
    }
  }
  return { ok, netFetchOk, capabilitiesOk, minted };
}
