/**
 * DSH family "Works with" states: shared by DSH-Slate, DSH-Strata and DSH-Mem0.
 * 三边共用，改动要同步：this file is copied whole into each plugin (Slate `plugin/src/family.js`,
 * Strata / Mem0 `lib/family.js`); note the source commit when copying. Keep it free of imports.
 *
 * Each plugin reads only two things about a sibling: the Host `loader` entries and the
 * sibling's public contract services. Never a sibling's internal services. Everything here is
 * synchronous, does no I/O and never calls a sibling's business methods.
 *
 * Result: `{ state: 'linked', detail: 'v1' | 'v2' | … }`,
 *         `{ state: 'installed', detail: 'old' | 'new' | 'off' | 'error' }` or `{ state: 'absent' }`.
 *
 * Contract descriptors (each plugin fills its own table):
 *   consumer side (I read the sibling's service):
 *     { service, versions?: number[], shapeOk?(svc): boolean, available?(svc): boolean }
 *   provider side (I provide a service the sibling reads):
 *     { kind: 'provider-side', pkg, selfProvides(ctx): boolean, selfVersion(ctx): number }
 *
 * Versions move forward (user 2026-12-12): a service's `version` is how much it offers, not a
 * cut-off. A newer version only adds; whatever an older version had keeps working. A provider
 * that ever has to break older readers says so with `compat`: the oldest reader version it still
 * serves in full (missing = 1, i.e. everything since v1 still works). So a consumer that knows
 * `versions` up to N links with a newer service when `compat <= N` and the service still has
 * the shape it needs; otherwise the sibling is `new` (update this plugin). A breaking change
 * that cannot be told with `compat` gets a new service name instead.
 */

/** Reasons a contract does not hold, most telling first. */
const WHY_ORDER = Object.freeze(['error', 'off', 'new', 'old']);

function worse(a, b) {
  if (!a) return b;
  if (!b) return a;
  return WHY_ORDER.indexOf(a) <= WHY_ORDER.indexOf(b) ? a : b;
}

/**
 * Whether a sibling package is in this profile and on, from the Host `loader` service:
 * `options.name` equals the package name or ends with `/<pkg>` (scoped), and `disabled !== true`.
 * A missing, malformed or throwing loader counts as not installed.
 */
export function siblingInstalled(ctx, pkg) {
  try {
    const loader = ctx?.get?.('loader');
    if (!loader || typeof loader.entries !== 'function') return false;
    for (const entry of loader.entries()) {
      const name = entry?.options?.name;
      if (typeof name !== 'string' || (name !== pkg && !name.endsWith(`/${pkg}`))) continue;
      if (entry.disabled !== true) return true;
    }
  } catch {
    // Not readable: not installed.
  }
  return false;
}

/**
 * Check one contract: `{ ok: true, version }` or `{ ok: false, why: 'old' | 'new' | 'off' | 'error' }`.
 * On success `svc` carries the service (consumer side) so callers need not look it up again.
 * Consumer side with `versions`: a known version holds; a version above the known ones holds
 * when the service still serves readers of the highest known version (`compat`, see above);
 * anything lower, missing or not a whole number is `old`.
 */
export function checkContract(ctx, c) {
  if (c?.kind === 'provider-side') {
    let provides;
    try {
      provides = c.selfProvides(ctx) === true;
    } catch {
      return { ok: false, why: 'error' };
    }
    if (!provides) return { ok: false, why: 'off' };
    if (!siblingInstalled(ctx, c.pkg)) return { ok: false, why: 'old' };
    let version = 1;
    try {
      const v = c.selfVersion?.(ctx);
      if (Number.isInteger(v) && v > 0) version = v;
    } catch {
      // keep 1
    }
    return { ok: true, version };
  }
  let svc;
  try {
    svc = ctx?.get?.(c.service);
  } catch {
    return { ok: false, why: 'error' };
  }
  if (!svc || (typeof svc !== 'object' && typeof svc !== 'function')) return { ok: false, why: 'old' };
  let newer = false;
  if (Array.isArray(c.versions) && c.versions.length && !c.versions.includes(svc.version)) {
    const known = Math.max(...c.versions);
    if (!Number.isInteger(svc.version) || svc.version <= known) return { ok: false, why: 'old' };
    newer = true;
    if (!servesReader(svc, known)) return { ok: false, why: 'new' };
  }
  try {
    if (typeof c.shapeOk === 'function' && c.shapeOk(svc) !== true) return { ok: false, why: newer ? 'new' : 'old' };
  } catch {
    return { ok: false, why: 'error' };
  }
  if (typeof c.available === 'function') {
    try {
      if (c.available(svc) !== true) return { ok: false, why: 'off' };
    } catch {
      return { ok: false, why: 'error' };
    }
  }
  const version = Number.isInteger(svc.version) && svc.version > 0 ? svc.version : 1;
  return { ok: true, version, svc };
}

/**
 * Whether a newer service still serves a reader that knows versions up to `known`: its `compat`
 * (oldest reader version it serves in full) is missing (= 1) or a whole number from 1 to
 * `known`. Reading `compat` can throw (a getter): then it does not.
 */
function servesReader(svc, known) {
  let compat;
  try {
    compat = svc.compat;
  } catch {
    return false;
  }
  if (compat === undefined) return true;
  return Number.isInteger(compat) && compat >= 1 && compat <= known;
}

/**
 * The family state from contract results already computed (so a plugin that also needs the
 * services, e.g. for its board, checks each contract once). Contracts first: one holding
 * contract means linked even when the loader cannot be read.
 * @param {object} ctx
 * @param {string} pkg sibling package name (`dsh-slate`, `dsh-strata`, `dsh-mem0`)
 * @param {Array<{ ok: boolean, version?: number, why?: string }>} results
 */
export function familyFromChecks(ctx, pkg, results) {
  let best = null;
  for (const r of results) {
    if (r?.ok) return { state: 'linked', detail: `v${r.version}` };
    best = worse(best, r?.why ?? null);
  }
  if (!siblingInstalled(ctx, pkg)) return { state: 'absent' };
  return { state: 'installed', detail: best ?? 'old' };
}

/** One sibling's state: `sibling = { pkg, contracts: [descriptor, …] }`. */
export function familyState(ctx, sibling) {
  return familyFromChecks(ctx, sibling.pkg, (sibling.contracts || []).map((c) => checkContract(ctx, c)));
}
