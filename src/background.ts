// Background script: the single control point. It reads the config and wires every protection on when
// enabled, off when disabled. The heavy lifting is delegated to Firefox itself: instead of the old
// custom fingerprint engine we flip the browser's own privacy.* BrowserSettings (Resist
// Fingerprinting, WebRTC IP policy, Tracking Protection, hyperlink auditing, network prediction). The
// only in-extension mechanism left is auto containers. The popup toggle writes the config and sends a
// "poison:apply" message, which re-runs applyConfig.

import { loadConfig, saveConfig, type PoisonConfig, type Protections } from "./config";
import { ContainerManager } from "./containers/manager";
import { AutoContainer } from "./containers/auto";
import { STATUS_CHANGED, type ProtectionStatus, type ProtectionStatuses, type StatusChangedMessage } from "./status";

const containers = new ContainerManager();
const autoContainer = new AutoContainer(containers);

// A container removed (by the user, or by the extension that created it): forget what we recorded
// about it, so a site handed to it gets its own container again.
browser.contextualIdentities.onRemoved.addListener(({ contextualIdentity }) => {
  void containers.onContainerRemoved(contextualIdentity.cookieStoreId);
});

// A single privacy.* BrowserSetting we drive. We describe each one declaratively (the setting object,
// the value to apply when on) so applyConfig can loop over them uniformly: set the value when the
// protection is active, otherwise CLEAR it so Firefox reverts to the USER's own preference rather than
// to some hardcoded default we pretend is neutral. Every op is wrapped so one failing setting (an API
// missing on an old/Android build, say) never aborts the others.
interface PrivacySwitch {
  /** The protection flag this switch belongs to, so its real status can be reported per protection. */
  key: keyof Protections;
  /** Human name for the log line. */
  name: string;
  /** The BrowserSetting object exposing .set()/.clear(). browser.types.Setting is the shared shape of
   *  every privacy.* setting; the several settings carry different value types, but each value below is
   *  paired with its own setting, so passing it through Setting.set() is sound. */
  setting: browser.types.Setting;
  /** The value to apply while the protection is on. */
  value: unknown;
  /** Whether this protection is currently active (extension enabled AND its own flag on). */
  active: boolean;
}

/** Apply one privacy switch: set its value when active, clear it (revert to the user's value) when not.
 *  Never throws — a failure is logged and swallowed so the surrounding loop keeps going. Returns true
 *  only when the value was set, so a later check knows the extension really applied it. */
async function applyPrivacySwitch(sw: PrivacySwitch): Promise<boolean> {
  try {
    if (sw.active) {
      await sw.setting.set({ value: sw.value });
      return true;
    }
    // clear() takes an (empty) details object; passing {} reverts control to the user's own setting.
    await sw.setting.clear({});
  } catch (err) {
    console.warn(`[poison] could not ${sw.active ? "set" : "clear"} ${sw.name}:`, err);
  }
  return false;
}

/**
 * Build the list of privacy switches for a config. Each is gated on `config.enabled` AND its own
 * protection flag: when the master switch is off every switch is inactive and therefore cleared, so
 * disabling the extension hands every setting back to the user. Firefox's browser.privacy surface:
 *   - websites.resistFingerprinting  → RFP, the replacement for the whole old fingerprint engine.
 *   - network.webRTCIPHandlingPolicy → "disable_non_proxied_udp" stops STUN from leaking the real IP.
 *   - websites.trackingProtectionMode → "always" forces Tracking Protection on everywhere.
 *   - websites.hyperlinkAuditingEnabled → false kills <a ping> click-tracking beacons.
 *   - network.networkPredictionEnabled → false stops speculative DNS/TCP/prefetch reaching out early.
 *
 * These settings are browser-wide: Firefox exposes no per-site switch for them, so each is either on
 * for every site or off for every site, following the master switch and its own flag.
 */
function privacySwitches(config: PoisonConfig): PrivacySwitch[] {
  const on = config.enabled;
  const p = config.protections;
  const websites = browser.privacy.websites;
  const network = browser.privacy.network;
  return [
    { key: "rfp", name: "resistFingerprinting", setting: websites.resistFingerprinting, value: true, active: on && p.rfp },
    { key: "webrtc", name: "webRTCIPHandlingPolicy", setting: network.webRTCIPHandlingPolicy, value: "disable_non_proxied_udp", active: on && p.webrtc },
    { key: "trackingProtection", name: "trackingProtectionMode", setting: websites.trackingProtectionMode, value: "always", active: on && p.trackingProtection },
    { key: "hyperlinkAuditing", name: "hyperlinkAuditingEnabled", setting: websites.hyperlinkAuditingEnabled, value: false, active: on && p.hyperlinkAuditing },
    { key: "networkPrediction", name: "networkPredictionEnabled", setting: network.networkPredictionEnabled, value: false, active: on && p.networkPrediction },
  ];
}

// Protections turned off outside the extension (e.g. by hand in about:config). When that is noticed the
// setting is NOT put back: the protection is turned off in the config too, so its tick box matches what
// Firefox really does, and its key is remembered here so the popup can say why it was turned off. Kept in
// storage so the note survives a background restart. The key is dropped when the user ticks the
// protection again, or when the setting goes back to the protective value by hand.
const DISABLED_OUTSIDE_KEY = "poisonyourtrace.disabledOutside";

async function loadDisabledOutside(): Promise<Set<keyof Protections>> {
  const stored = await browser.storage.local.get(DISABLED_OUTSIDE_KEY);
  const raw: unknown = stored[DISABLED_OUTSIDE_KEY];
  return new Set(Array.isArray(raw) ? (raw as (keyof Protections)[]) : []);
}

async function saveDisabledOutside(keys: Set<keyof Protections>): Promise<void> {
  await browser.storage.local.set({ [DISABLED_OUTSIDE_KEY]: [...keys] });
}

// Protections whose value the last apply really set. A differing value only means "changed outside the
// extension" for these. Otherwise the protection was never applied: its set() failed, or it was just
// ticked and the apply that sets it has not run yet (a check queued before that apply would otherwise
// see the old value and turn the protection straight back off). Those are reported as "mismatch".
const appliedByUs = new Set<keyof Protections>();

// Applies and checks run one after another, never at the same time. A check that overlaps an apply
// could read a setting the apply has not written yet and wrongly report (and record) it as changed
// outside the extension.
let queue: Promise<void> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  // Keep the queue alive if one task fails; the caller still sees the failure through `run`.
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Read back what Firefox actually applies for one active switch. Never throws, never re-applies. The
 * cases:
 *   - expected value → "applied", whoever holds it (us, another extension, a policy).
 *   - another extension holds a different value → "other_extension": the most recently installed
 *     extension takes precedence, so ours cannot win; report only.
 *   - not controllable (enterprise policy) with a different value → "locked": report only.
 *   - not set by the last apply (set() failed, or not applied yet) → "mismatch".
 *   - controllable but different (typically changed by hand in about:config) → "disabled_outside": the
 *     change is respected and the caller turns the protection off in the config.
 */
async function verifyPrivacySwitch(sw: PrivacySwitch): Promise<ProtectionStatus> {
  try {
    const current = await sw.setting.get({});
    // The expected value is what matters: if another extension or a policy holds the setting at the
    // same value (uBlock Origin also disables prefetching and pings, for instance), the user is
    // protected, so this is not reported as a problem.
    if (current.value === sw.value) return "applied";
    if (current.levelOfControl === "controlled_by_other_extensions") return "other_extension";
    if (current.levelOfControl === "not_controllable") return "locked";
    if (!appliedByUs.has(sw.key)) return "mismatch";
    return "disabled_outside";
  } catch (err) {
    console.warn(`[poison] could not read ${sw.name}:`, err);
    return "unavailable";
  }
}

/**
 * The real status of every protection. Privacy settings are read back from Firefox; containers are an
 * in-extension mechanism wired directly by applyConfig, so their state follows the config. A protection
 * found turned off outside the extension is turned off in the config as well (never put back).
 */
async function checkStatus(): Promise<ProtectionStatuses> {
  const config = await loadConfig();
  const disabledOutside = await loadDisabledOutside();
  const changed: Partial<Protections> = {};
  const statuses = {} as ProtectionStatuses;

  for (const sw of privacySwitches(config)) {
    if (!config.enabled) {
      statuses[sw.key] = "off";
    } else if (disabledOutside.has(sw.key)) {
      // Turned off outside the extension earlier. If the setting has since been put back to the
      // protective value by hand, the protection is on again; otherwise keep explaining why it is off.
      const status = await verifyPrivacySwitch(sw);
      if (status === "applied") {
        disabledOutside.delete(sw.key);
        changed[sw.key] = true;
        statuses[sw.key] = "applied";
      } else {
        statuses[sw.key] = "disabled_outside";
      }
    } else if (!sw.active) {
      statuses[sw.key] = "off";
    } else {
      const status = await verifyPrivacySwitch(sw);
      if (status === "disabled_outside") {
        console.warn(`[poison] ${sw.name} was changed outside the extension; turning the protection off.`);
        disabledOutside.add(sw.key);
        changed[sw.key] = false;
      }
      statuses[sw.key] = status;
    }
  }

  if (Object.keys(changed).length > 0) {
    await saveConfig({ protections: changed });
    await saveDisabledOutside(disabledOutside);
  }
  statuses.container = config.enabled && config.protections.container ? "applied" : "off";
  await updateBadge(statuses);
  await updateIcons(statuses);
  broadcastStatuses(statuses);
  return statuses;
}

/**
 * Tell any open extension page (the How it works page) the fresh statuses, so it follows changes made
 * in the popup or in about:config without a reload. Every check ends here, so this reuses the same
 * triggers: setting onChange, tab switches, and the check after each apply. A page never asks for a
 * check in reply to this message, so it cannot loop. Fire and forget: sendMessage rejects when no page
 * is open to receive it, which is the normal case.
 */
function broadcastStatuses(statuses: ProtectionStatuses): void {
  const message: StatusChangedMessage = { type: STATUS_CHANGED, statuses };
  browser.runtime.sendMessage(message).catch(() => undefined);
}

/**
 * Flag the toolbar icon with a red "!" while a protection is turned off outside the extension, so the
 * user notices without opening the popup. Every check ends here, so the badge clears as soon as the
 * protection is ticked again (or the setting is put back by hand). Never throws: the badge API may be
 * missing (Firefox for Android) and a badge failure must not break the check.
 */
async function updateBadge(statuses: ProtectionStatuses): Promise<void> {
  const action = browser.browserAction;
  if (!action?.setBadgeText) return;
  const flagged = Object.values(statuses).includes("disabled_outside");
  try {
    await action.setBadgeText({ text: flagged ? "!" : "" });
    await action.setTitle({
      title: flagged
        ? "Poison your Trace: a protection was turned off in Firefox's settings"
        : nothingActive(statuses)
          ? OFF_TITLE
          : "Poison your Trace",
    });
    if (flagged) {
      await action.setBadgeBackgroundColor({ color: "#b42318" });
      await action.setBadgeTextColor?.({ color: "#ffffff" });
    }
  } catch (err) {
    console.warn("[poison] could not update the toolbar badge:", err);
  }
}

const ICON_ON = { 16: "icons/firesnake-16.png", 32: "icons/firesnake-32.png" };
const ICON_OFF = { 16: "icons/firesnake-off-16.png", 32: "icons/firesnake-off-32.png" };
const OFF_TITLE = "Poison your Trace: protection is off";

/** True when no protection is on: the master switch is off, or every protection is unticked. */
function nothingActive(statuses: ProtectionStatuses): boolean {
  return Object.values(statuses).every((s) => s === "off" || s === "disabled_outside");
}

// The state the icons currently show, for tabs that navigate between two checks.
let iconsOff = false;

/**
 * Show the crossed snakes instead of the ring while no protection is on, in the toolbar and in the
 * address bar. Never throws: an icon failure must not break the check (Firefox for Android has no
 * browserAction.setIcon).
 */
async function updateIcons(statuses: ProtectionStatuses): Promise<void> {
  const changed = iconsOff !== nothingActive(statuses);
  iconsOff = nothingActive(statuses);
  try {
    await browser.browserAction?.setIcon?.({ path: iconsOff ? ICON_OFF : ICON_ON });
    if (!changed) return;
    const tabs = await browser.tabs.query({});
    await Promise.all(tabs.map((tab) => (tab.id === undefined ? undefined : updatePageIcon(tab.id))));
  } catch (err) {
    console.warn("[poison] could not update the icons:", err);
  }
}

/** The address bar icon can only be set per tab. Errors are ignored: the tab may already be closed. */
async function updatePageIcon(tabId: number): Promise<void> {
  try {
    await browser.pageAction?.setIcon?.({ tabId, path: iconsOff ? ICON_OFF : ICON_ON });
    browser.pageAction?.setTitle?.({
      tabId,
      title: iconsOff ? OFF_TITLE : "Poison your Trace, what this site sees",
    });
  } catch {
    // Nothing to update.
  }
}

// Firefox resets a tab's address bar icon to the manifest one on navigation, so set it again.
browser.tabs.onUpdated.addListener((tabId, change) => {
  if (iconsOff && change.status) void updatePageIcon(tabId);
});

// True while a background check is waiting in the queue: a burst of triggers (tab switches, our own
// writes firing onChange) then adds a single check instead of piling them up.
let checkPending = false;

/** Check in the background, queued after any apply. Errors are already handled per
 *  setting. */
function checkInBackground(): void {
  if (checkPending) return;
  checkPending = true;
  void enqueue(() => {
    checkPending = false;
    return checkStatus();
  });
}

/** Apply the current config: wire every protection on when enabled + its flag is on, off otherwise.
 *  Idempotent — safe to call from any trigger, any number of times. Queued, never overlaps a check. */
function applyConfig(): Promise<void> {
  return enqueue(applyConfigNow);
}

async function applyConfigNow(): Promise<void> {
  const config = await loadConfig();
  const disabledOutside = await loadDisabledOutside();
  const before = disabledOutside.size;
  // The browser-wide privacy settings, each gated on enabled AND its own flag. Every set/clear is
  // independent and self-guarding, so one failing setting does not abort the rest.
  for (const sw of privacySwitches(config)) {
    if (disabledOutside.has(sw.key)) {
      // Ticked again by the user: the protection is theirs to turn back on.
      if (config.protections[sw.key]) {
        disabledOutside.delete(sw.key);
      } else {
        // Still off because it was changed outside the extension: leave the user's value alone (no set,
        // and no clear either, which could restore the value from before the extension took over).
        appliedByUs.delete(sw.key);
        continue;
      }
    }
    if (await applyPrivacySwitch(sw)) appliedByUs.add(sw.key);
    else appliedByUs.delete(sw.key);
  }
  if (disabledOutside.size !== before) await saveDisabledOutside(disabledOutside);

  // Auto containers: gated on enabled AND the container flag. enable()/disable() are idempotent.
  if (config.enabled && config.protections.container) {
    autoContainer.enable();
  } else {
    autoContainer.disable();
  }

  console.info(
    config.enabled
      ? "[poison] enabled; privacy settings applied per protection flags, containers wired to their flag."
      : "[poison] disabled; all privacy settings reverted to the user's values, containers off.",
  );

  // Read back what Firefox actually applied, so a failed set() (other extension, policy) is noticed
  // right away rather than only logged.
  await checkStatus();
}

browser.runtime.onInstalled.addListener(() => void applyConfig());
browser.runtime.onStartup.addListener(() => void applyConfig());
// Also apply on every background load (e.g. web-ext hot reload during development), so the
// protections are armed without needing a manual toggle.
void applyConfig();

// Notice settings changed outside the extension (by hand in about:config, another extension, a
// policy). onChange is the direct signal; it is guarded because it may not fire for every kind of
// change on every Firefox build, which is why tab switches also trigger a check below. Our own writes
// fire onChange too, but a check then finds the expected value and does nothing, so there is no loop.
// A check never writes a privacy setting, so it cannot trigger itself either.
void loadConfig().then((config) => {
  // The setting objects are the same whatever the config; it is only needed to build the list. A
  // setting missing on this Firefox build is skipped, so the others still get their listener.
  for (const sw of privacySwitches(config)) sw.setting?.onChange?.addListener(() => checkInBackground());
});
browser.tabs.onActivated.addListener(() => checkInBackground());

browser.runtime.onMessage.addListener(
  (message: unknown, _sender: browser.runtime.MessageSender): Promise<unknown> | undefined => {
    const msg = message as { type?: string };
    // The popup writes the config then sends this so the background re-wires every setting immediately.
    if (msg?.type === "poison:apply") {
      return applyConfig().then(() => ({ ok: true }));
    }
    // The popup asks for the real state when it opens and after each toggle; the How it works page
    // asks once when it opens, then follows the STATUS_CHANGED broadcasts.
    if (msg?.type === "poison:status") {
      return enqueue(checkStatus).then((statuses) => ({ statuses }));
    }
    return undefined;
  },
);
