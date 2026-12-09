import React, { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { GradKey, lineKey } from '../data/data';
import { computeTotals } from '../data/totals';
import {
  signOutUser, fetchAccountState, submitPrepperApplication, updateDisplayName,
  fetchNotifications, markNotificationRead, markAllNotificationsRead, setKitchenGeo,
  ackApprovalNotice as ackApprovalNoticeApi, deleteAccountServerSide, resumeAutoRefreshOnSignIn,
  type ApplicationFields, type AppNotification,
} from '../lib/supabase';
import { supabase } from '../lib/supabase';
import { clearIntent, dismissSignIn } from '../lib/authRequest';
import { threadUnreadCount, subscribeMyNotifications } from '../lib/messages';
import { fetchCustomerOrders, fetchOrderStatus, fetchReorderMeals, timeAgo } from '../lib/orders';
import { getMyKitchen, getKitchenAvailability, setKitchenAvailability } from '../lib/connect';
import { registerForPushNotifications, removePushTokenForSignOut } from '../lib/push';
import {
  identityAfterAccountFetch, identityGenerationAfterReset, loadForCurrentIdentity, namesFromAccount, nextUidAfterReconcileError, reconcileIsCurrent, resetIdentityState,
  shouldWipeUserScopedData, type IdentityResetReason,
} from '../lib/identityReset';
import { setViewerCoords } from '../data/supabaseRepository';
import { geocodeAddress, type LatLng } from '../lib/geo';
import { createSavedAddress, deleteSavedAddress, fetchSavedAddresses, updateSavedAddress } from '../lib/addresses';
import { MAX_ORDER_ITEM_QUANTITY, normalizeOrderQuantity } from '../config/limits';
import { NO_AREA } from '../lib/area';
export type { ApplicationFields };

export type PrepperStatus = 'none' | 'pending' | 'approved';

const LS = 'preppa.v1';

/** If the first account reconcile has not finished this long after it started (stalled fetch,
 * auth lock held), stop making the route guards wait and let them decide on the last known state. */
export const ACCOUNT_READY_TIMEOUT_MS = 8000;

export interface CartLine {
  key: string;
  name: string;
  /** Real kitchen UUID for server-backed catalog items. */
  cook: string;
  price: number;
  grad: GradKey;
  qty: number;
  img?: string; // public meal photo; GradBox falls back to `grad` when absent/errored
  mealUuid?: string; // real DB meals.id when the item came from the Supabase catalog
  kitchenUuid?: string; // real DB kitchens.id
  /** Real kitchen display name, set for non-seed kitchens (see rowToMeal). */
  kitchenName?: string;
  supportsDelivery?: boolean;
  supportsPickup?: boolean;
}
export interface CustomerOrder {
  id: string;
  dbId?: string; // real Supabase orders.id when the card charge succeeded (enables Report an issue)
  /** The grouping key (see `lineKey`), which is the real kitchen UUID. */
  cook: string;
  /** Real kitchen display name, carried through for non-seed kitchens (see CartLine). */
  kitchenName?: string;
  lines: CartLine[];
  subtotal: number;
  service: number;
  tax: number;
  delivery: number;
  tip: number;
  total: number;
  mode: 'delivery' | 'pickup';
  status: 'confirming' | 'confirmed' | 'preparing' | 'ready' | 'completed' | 'cancelled';
  when: string;
  ownerUid?: string; // session owner for a just-paid order awaiting server reconciliation
  reviewed?: boolean;
}
export interface Address {
  id: string;
  label: string;
  line1: string;
  line2: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
}
export interface Toast {
  id: number;
  msg: string;
  icon: string;
  green: boolean;
}

interface Store {
  ready: boolean;
  /** True once the first server account reconcile has finished (signed-out result included).
   *  prepperStatus, isAdmin and signedIn are only trustworthy after this; route guards wait on it. */
  accountReady: boolean;
  signedIn: boolean; // a live Supabase session exists (set by reconcileAccount)
  onboarded: boolean;
  setOnboarded: (v: boolean) => void;
  resetOnboarding: () => void;

  darkMode: boolean;
  setDarkMode: (v: boolean) => void;
  logout: () => void;
  /** Throws (with a user-facing reason) if the server blocks deletion — see src/lib/supabase.ts. */
  deleteAccount: () => Promise<void>;

  cart: CartLine[];
  cartCount: number;
  addToCart: (line: Omit<CartLine, 'qty'>, qty?: number) => void;
  setQty: (key: string, q: number) => void;
  removeLine: (key: string) => void;

  tip: number;
  setTip: (n: number) => void;
  mode: 'delivery' | 'pickup';
  setMode: (m: 'delivery' | 'pickup') => void;
  location: string;
  setLocation: (l: string) => void;
  coords: LatLng | null;
  setCoords: (c: LatLng | null) => void;
  /** ISO-2 country code for the buyer's confirmed area — the tax jurisdiction passed to
   *  Stripe Tax at checkout. Null until a real location fix (GPS or search) resolves one. */
  country: string | null;
  setCountry: (cc: string | null) => void;

  // signed-in user identity (Supabase profile; empty when signed out / before load)
  name: string; // profiles.display_name
  firstName: string; // profiles.first_name
  avatarUrl: string | null; // profiles.avatar_url — shown on the profile hero; null → initials fallback
  saveName: (fullName: string) => Promise<void>; // edit own name (RLS: profiles_update_self)
  setAvatarUrl: (url: string | null) => void; // reflect a just-saved photo without a full re-sync

  addresses: Address[];
  address: Address | null; // currently selected
  addressId: string;
  addressesLoading: boolean;
  addressesError: string;
  refreshAddresses: () => Promise<void>;
  addAddress: (a: Omit<Address, 'id'>) => Promise<string>;
  updateAddress: (id: string, patch: Omit<Address, 'id'>) => Promise<void>;
  selectAddress: (id: string) => void;
  removeAddress: (id: string) => Promise<void>;

  // role / prepper lifecycle. Reconciled from the server for signed-in users;
  // approval is admin-driven (no client-side auto-approve).
  prepperStatus: PrepperStatus;
  role: 'customer' | 'prepper';
  isAdmin: boolean; // server-derived (profiles.role='admin'); cosmetic gating only
  isPrepPlus: boolean; // PrepPlus member — cosmetic; fee waivers enforced server-side. Never cached.
  prepplusUntil: string | null; // current membership period end (ISO), for display
  payoutsEnabled: boolean; // real Stripe Connect readiness; publish/paid-orders are server-gated on this
  approvalNoticePending: boolean; // one-time "you're approved" welcome not yet acknowledged
  ackApprovalNotice: () => Promise<void>;
  submitApplication: (f: ApplicationFields) => Promise<string>;
  isMine: (cook: string, kitchenUuid?: string) => boolean; // server-derived kitchen UUID comparison

  fav: Set<string>;
  toggleFav: (id: string) => void;

  placeOrder: (cook?: string, dbId?: string, taxCents?: number) => void;
  orders: CustomerOrder[];
  ordersLoading: boolean;
  ordersError: string;
  refreshOrders: (userId?: string) => Promise<void>;
  reorder: (id: string) => Promise<boolean>;
  refreshOrderStatus: (id: string) => Promise<boolean>;

  // prepper "My Hub"
  avail: boolean;
  availLoading: boolean;
  availError: string;
  refreshAvail: () => Promise<void>;
  toggleAvail: () => void;
  toasts: Toast[];
  toast: (msg: string, icon?: string, green?: boolean) => void;

  flash: { name: string; grad: GradKey } | null; // "added to cart" overlay
  showFlash: (item: { name: string; grad: GradKey }) => void;
  dismissFlash: () => void;

  notifs: AppNotification[];
  notificationsLoading: boolean;
  notificationsError: string;
  refreshNotifications: () => Promise<void>;
  markNotifRead: (id: string) => void;
  markAllRead: () => void;
  notifCount: number;

  // real 1:1 messaging: unread-thread count (drives the Messages badge, separate from alerts)
  threadUnread: number;
  refreshMessaging: () => void;
  // re-pull server account state (role/prepper/PrepPlus) — e.g. after a membership change
  reconcileAccount: () => Promise<void>;
}

const StoreContext = createContext<Store>(null as any);
export const useStore = () => useContext(StoreContext);

// Narrow contexts for hot components (meal cards) so they don't wake on unrelated store
// churn (toasts, the flash overlay, cart edits). `useStore()` stays the full compat API.
type Actions = Pick<Store, 'addToCart' | 'toggleFav' | 'showFlash' | 'isMine' | 'toast'>;
const ActionsContext = createContext<Actions>(null as any);
const FavContext = createContext<{ fav: Set<string>; toggleFav: (id: string) => void }>(null as any);
/** Stable action handlers only — identity changes rarely (≈ role change), never on toast/flash/cart. */
export const useActions = () => useContext(ActionsContext);
/** The favorites set + toggler. Re-renders on favorite changes only. */
export const useFav = () => useContext(FavContext);

let toastSeq = 1;

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [accountReady, setAccountReady] = useState(false);
  const [onboarded, setOnboardedState] = useState(false);
  const [darkMode, setDarkModeState] = useState(false);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [tip, setTip] = useState(2);
  const [mode, setMode] = useState<'delivery' | 'pickup'>('delivery');
  const [location, setLocation] = useState(NO_AREA);
  const [coords, setCoordsState] = useState<LatLng | null>(null);
  const [country, setCountry] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [firstName, setFirstName] = useState('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [fav, setFav] = useState<Set<string>>(new Set());
  const [prepperStatus, setPrepperStatus] = useState<PrepperStatus>('none');
  const [ownKitchenId, setOwnKitchenId] = useState<string | null>(null);
  const [payoutsEnabled, setPayoutsEnabled] = useState(false);
  const [approvalNoticePending, setApprovalNoticePending] = useState(false);
  const [isPrepPlus, setIsPrepPlus] = useState(false);
  const [prepplusUntil, setPrepplusUntil] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [addresses, setAddresses] = useState<Address[]>([]);
  const [addressId, setAddressId] = useState('');
  const [addressesLoading, setAddressesLoading] = useState(false);
  const [addressesError, setAddressesError] = useState('');
  const [orders, setOrders] = useState<CustomerOrder[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersError, setOrdersError] = useState('');
  const ordersRequestSequence = useRef(0);
  const [avail, setAvail] = useState(true);
  const [availLoading, setAvailLoading] = useState(true);
  const [availError, setAvailError] = useState('');
  const [notifs, setNotifs] = useState<AppNotification[]>([]); // real notifications from the DB
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  const [notificationsError, setNotificationsError] = useState('');
  const [threadUnread, setThreadUnread] = useState(0); // unread DM threads (real messaging)
  const [uid, setUid] = useState<string | null>(null); // signed-in user id (drives Realtime subscriptions)
  const [flash, setFlash] = useState<{ name: string; grad: GradKey } | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const hydrated = useRef(false);
  // The uid whose data the store (and the persisted blob, as `owner`) holds; null for a guest.
  // Decides when cart, favourites and tip belong to someone else (see identityReset.ts).
  const lastUidRef = useRef<string | null>(null);
  // Bumped by every identity reset except a reconcile's that keeps the uid (identityGenerationAfterReset),
  // so a reconcile that started before a logout, deleteAccount or a uid change drops its stale answer.
  const identityGenRef = useRef(0);

  // hydrate
  useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem(LS);
        if (raw) {
          const s = JSON.parse(raw);
          if (s.onboarded) setOnboardedState(true);
          if (s.darkMode) setDarkModeState(true);
          if (Array.isArray(s.cart)) {
            setCart(s.cart
              .filter((line: CartLine) => !!line?.mealUuid && !!line?.kitchenUuid && Number.isFinite(line?.qty) && line.qty > 0)
              .map((line: CartLine) => ({ ...line, qty: normalizeOrderQuantity(line.qty) })));
          }
          if (typeof s.tip === 'number') setTip(s.tip);
          if (s.mode) setMode(s.mode);
          if (typeof s.location === 'string') setLocation(s.location);
          if (s.coords && typeof s.coords.lat === 'number' && typeof s.coords.lng === 'number') { setCoordsState(s.coords); setViewerCoords(s.coords); }
          if (typeof s.country === 'string') setCountry(s.country);
          if (typeof s.name === 'string') setName(s.name);
          if (typeof s.firstName === 'string') setFirstName(s.firstName);
          if (Array.isArray(s.fav)) setFav(new Set(s.fav));
          // Whose cart/favourites these are, so a cold start on an expired session still wipes them.
          if (typeof s.owner === 'string') lastUidRef.current = s.owner;
          // prepperStatus is deliberately NOT hydrated from storage — it's an access
          // gate (My Hub) and must reflect the live session, not a stale cached role.
          // reconcileAccount() sets it authoritatively from the server (see below).
          if (typeof s.avail === 'boolean') setAvail(s.avail);
        }
      } catch {}
      hydrated.current = true;
      setReady(true);
    })();
  }, []);

  // persist
  useEffect(() => {
    if (!hydrated.current) return;
    AsyncStorage.setItem(
      LS,
      JSON.stringify({ onboarded, darkMode, cart, tip, mode, location, coords, country, name, firstName, fav: [...fav], avail, owner: lastUidRef.current }),
    ).catch(() => {});
  }, [onboarded, darkMode, cart, tip, mode, location, coords, country, name, firstName, fav, avail, uid]);

  const toast = useCallback((msg: string, icon = 'check', green = false) => {
    const id = toastSeq++;
    setToasts((t) => [...t, { id, msg, icon, green }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 2600);
  }, []);

  const refreshOrders = useCallback(async (userId?: string) => {
    const sequence = ++ordersRequestSequence.current;
    const owner = userId ?? uid;
    setOrdersLoading(true);
    setOrdersError('');
    try {
      const rows = await fetchCustomerOrders();
      if (ordersRequestSequence.current !== sequence) return;
      const mapped: CustomerOrder[] = rows.map((r) => ({
        id: `PR-${r.id.slice(0, 6).toUpperCase()}`,
        dbId: r.id,
        cook: r.kitchenId,
        kitchenName: r.kitchenName,
        reviewed: r.reviewed,
        lines: r.items.map((i) => ({
          key: i.mealId, mealUuid: i.mealId, kitchenUuid: r.kitchenId, kitchenName: r.kitchenName,
          name: i.name, cook: r.kitchenId, price: i.unitPriceCents / 100, grad: 'g1', qty: i.qty,
        })),
        subtotal: r.subtotalCents / 100,
        service: r.serviceFeeCents / 100,
        tax: r.taxCents / 100,
        delivery: 0,
        tip: r.tipCents / 100,
        total: r.totalCents / 100,
        mode: r.fulfillment === 'pickup' ? 'pickup' : 'delivery',
        status: r.status === 'ready' ? 'ready'
          : r.status === 'completed' ? 'completed'
          : r.status === 'cancelled' ? 'cancelled'
          : r.status === 'preparing' ? 'preparing'
          : 'confirmed',
        when: timeAgo(r.createdAt),
      }));
      setOrders((current) => {
        // Keep a just-confirmed local order while its payment webhook is still reconciling.
        const pending = current.filter((o) => o.dbId && o.ownerUid === owner && !mapped.some((m) => m.dbId === o.dbId));
        return [...pending, ...mapped];
      });
    } catch {
      if (ordersRequestSequence.current === sequence) setOrdersError('Check your connection and try loading your meal orders again.');
    } finally {
      if (ordersRequestSequence.current === sequence) setOrdersLoading(false);
    }
  }, [uid]);

  const refreshAddresses = useCallback(async () => {
    setAddressesLoading(true);
    setAddressesError('');
    // A logout or deleteAccount while this loads makes the rows the old person's: drop them.
    const result = await loadForCurrentIdentity(() => identityGenRef.current, fetchSavedAddresses);
    if (result.status === 'stale') return; // the reset already cleared addresses and their flags
    if (result.status === 'failed') {
      setAddressesError('Check your connection and try loading your delivery addresses again.');
    } else {
      const rows = result.value;
      setAddresses(rows);
      setAddressId((current) => rows.some((a) => a.id === current) ? current : rows[0]?.id ?? '');
    }
    setAddressesLoading(false);
  }, []);

  // ONE reset for logout(), deleteAccount() and reconcile (src/lib/identityReset.ts), so what each
  // clears cannot drift. Identity and account data always go; cart, favourites and tip go only
  // when a signed-in person leaves or a different person arrives (a guest's cart survives).
  const resetIdentity = useCallback((reason: IdentityResetReason, nextUid: string | null) => {
    const prevUid = lastUidRef.current;
    const wipeUserScoped = shouldWipeUserScopedData({ reason, prevUid, nextUid });
    lastUidRef.current = nextUid;
    identityGenRef.current = identityGenerationAfterReset(identityGenRef.current, { reason, prevUid, nextUid });
    ordersRequestSequence.current += 1;
    resetIdentityState({
      setUid, setName, setFirstName, setAvatarUrl, setNotifs, setNotificationsLoading, setNotificationsError,
      setThreadUnread, setPayoutsEnabled, setApprovalNoticePending, setPrepperStatus, setOwnKitchenId,
      setIsAdmin, setIsPrepPlus, setPrepplusUntil, setOrders, setOrdersError, setOrdersLoading,
      setAddresses, setAddressId, setAddressesError, setAddressesLoading, setCart, setFav, setTip,
    }, { wipeUserScoped });
  }, []);

  // --- role / prepper lifecycle -------------------------------------------
  // Reconcile the user's real role/status from the backend so admin gating and
  // prepper approval reflect server truth (not a local flag). Runs after hydrate
  // and on every auth change. Signed out ⇒ 'none' (no elevated access retained).
  const reconcileAccount = useCallback(async () => {
    // A logout or deleteAccount while this runs makes its answer stale (it is about the old person):
    // every write after an await checks current() first.
    let startedAt = identityGenRef.current;
    const current = () => reconcileIsCurrent(startedAt, identityGenRef.current);
    try {
      const s = await fetchAccountState();
      const sessionRead = await supabase.auth.getSession();
      if (!current()) return;
      // Throws when either session read reported an error (fetchAccountState's or this one), so the
      // failure path below keeps the last uid instead of signing out and wiping the cart.
      const { uid: nextUid, reset } = identityAfterAccountFetch({ signedIn: s.signedIn, sessionRead, lastUid: lastUidRef.current });
      if (reset) resetIdentity('reconcile', nextUid);
      // A uid change starts a new generation; this reconcile caused it, so it stays current.
      if (reset) startedAt = identityGenRef.current;
      lastUidRef.current = nextUid;
      setIsAdmin(s.isAdmin);
      // Authoritative: prepperStatus always follows the live session. When signed
      // out, fetchAccountState returns 'none', so a stale cached role can never keep
      // My Hub visible to a guest/customer on a browser a prepper once used.
      setPrepperStatus(s.prepperStatus);
      setOwnKitchenId(s.ownKitchenId);
      setPayoutsEnabled(s.payoutsEnabled);
      setApprovalNoticePending(s.approvalNoticePending);
      // PrepPlus entitlement, same never-cached discipline as prepperStatus.
      setIsPrepPlus(s.isPrepPlus);
      setPrepplusUntil(s.prepplusUntil);
      setUid(nextUid);
      // Account state is now known (signed out included), so route guards may decide.
      setAccountReady(true);
      if (nextUid) {
        // Unconditional: a new person with no display name must not keep the previous name.
        const names = namesFromAccount(s);
        setName(names.name);
        setFirstName(names.firstName);
        setAvatarUrl(s.avatarUrl); // authoritative — set even when null so a removed photo clears
        setNotificationsLoading(true);
        setNotificationsError('');
        try { const rows = await fetchNotifications(); if (current()) setNotifs(rows); }
        catch (e: any) { if (current()) setNotificationsError(e?.message || 'Could not load notifications.'); }
        finally { if (current()) setNotificationsLoading(false); }
        try { const unread = await threadUnreadCount(); if (current()) setThreadUnread(unread); } catch { /* keep last */ }
        if (current()) await refreshOrders(nextUid);
        if (current()) await refreshAddresses();
        // Fire-and-forget: no-ops on web / before an EAS project is linked, and never
        // throws (see src/lib/push.ts) — safe to leave unawaited here. Never for a person who left.
        if (current()) registerForPushNotifications();
      }
      // Signed out: resetIdentity above already cleared identity and account data.
    } catch {
      // transient network/permission issue: keep the last known state. The reconcile has
      // still finished, so guards stop waiting and decide on that state, as they did before.
      // A session can still exist, so read it (own try/catch) or a signed-in cook looks signed out.
      // Only a clean "no session" answer signs the store out (nextUidAfterReconcileError).
      const lastUid = lastUidRef.current;
      try {
        const { data: sess, error } = await supabase.auth.getSession();
        const next = nextUidAfterReconcileError({ getSessionResult: { error, session: sess.session }, lastUid });
        if (current()) { // a logout since this reconcile started already decided the uid
          if (next.reset) resetIdentity('reconcile', next.uid);
          lastUidRef.current = next.uid;
          setUid(next.uid);
        }
      } catch { // getSession threw (e.g. a locked SecureStore): the rule keeps the last known uid
        if (current()) setUid(nextUidAfterReconcileError({ getSessionResult: 'threw', lastUid }).uid);
      }
      setAccountReady(true);
    }
  }, [refreshAddresses, refreshOrders, resetIdentity]);

  // Refresh just the messaging unread count (called after opening/reading a thread).
  const refreshMessaging = useCallback(async () => {
    try { setThreadUnread(await threadUnreadCount()); } catch { /* keep last */ }
  }, []);
  const refreshNotifications = useCallback(async () => {
    setNotificationsLoading(true);
    setNotificationsError('');
    try { setNotifs(await fetchNotifications()); }
    catch (e: any) { setNotificationsError(e?.message || 'Could not load notifications.'); }
    finally { setNotificationsLoading(false); }
  }, []);

  const saveName = useCallback(async (fullName: string) => {
    const { displayName, firstName: fn } = await updateDisplayName(fullName);
    setName(displayName);
    setFirstName(fn);
  }, []);
  useEffect(() => {
    if (!ready) return;
    reconcileAccount();
    const { data: sub } = supabase.auth.onAuthStateChange((event) => {
      // Skip hourly TOKEN_REFRESHED and the INITIAL_SESSION echo — the reconcile on mount
      // (above) already covers boot. Reconciling on those re-ran 3 serial round trips + a
      // notifications refetch for the whole session. Only real sign-in/out/user changes matter.
      if (event === 'TOKEN_REFRESHED' || event === 'INITIAL_SESSION') return;
      // Defer out of the callback: supabase-js v2 holds the auth lock while this runs, so
      // calling auth methods (getSession, inside reconcileAccount) synchronously can deadlock.
      // A sign-out stopped background token refresh; the next SIGNED_IN restarts it.
      setTimeout(() => { resumeAutoRefreshOnSignIn(event); reconcileAccount(); }, 0);
    });
    return () => sub.subscription.unsubscribe();
  }, [ready, reconcileAccount]);

  // Fallback: a reconcile that hangs must not leave the route guards rendering nothing forever.
  // Armed once storage is ready; cleared on unmount and as soon as accountReady flips.
  useEffect(() => {
    if (!ready || accountReady) return;
    const t = setTimeout(() => setAccountReady(true), ACCOUNT_READY_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [ready, accountReady]);

  // Re-check approval/payout status when the app returns to the foreground — otherwise an
  // approval that happened while the app was merely backgrounded (not a fresh sign-in) would
  // never surface the welcome overlay until the next cold start.
  useEffect(() => {
    if (!ready) return;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') reconcileAccount();
    });
    return () => sub.remove();
  }, [ready, reconcileAccount]);

  const ackApprovalNotice = useCallback(async () => {
    setApprovalNoticePending(false); // optimistic — never re-shown even if the RPC is slow/offline
    try { await ackApprovalNoticeApi(); } catch { /* best-effort; harmless if it re-appears once */ }
  }, []);

  // Live in-app updates over Supabase Realtime, keyed on the signed-in user. New rows on the
  // per-user notifications channel light the bell AND refresh the messaging badge without a
  // poll (postgres_changes can't filter "my threads", so the notifications channel is the
  // list/badge signal — see src/lib/messages.ts). Re-subscribes when the user changes.
  useEffect(() => {
    if (!uid) return;
    const off = subscribeMyNotifications(uid, () => {
      fetchNotifications().then((rows) => { setNotifs(rows); setNotificationsError(''); }).catch((e: any) => setNotificationsError(e?.message || 'Could not refresh notifications.'));
      threadUnreadCount().then(setThreadUnread).catch(() => {});
    });
    return off;
  }, [uid]);

  const role: 'customer' | 'prepper' = prepperStatus === 'approved' ? 'prepper' : 'customer';
  const isMine = useCallback((cook: string, kitchenUuid?: string) => {
    if (prepperStatus !== 'approved' || !ownKitchenId) return false;
    return (kitchenUuid ?? cook) === ownKitchenId;
  }, [prepperStatus, ownKitchenId]);
  // Full cook application (identity + kitchen + food-safety + agreement). Admin-driven
  // approval — no client-side auto-approve. Throws on failure so the form can show it.
  const submitApplication = useCallback(async (f: ApplicationFields) => {
    const kitchenId = await submitPrepperApplication(f);
    if (f.legalName && f.legalName !== name) { try { await saveName(f.legalName); } catch {} }
    setPrepperStatus('pending');
    setOwnKitchenId(kitchenId);
    // Best-effort: geocode the kitchen's location so buyers can sort it by proximity.
    try {
      const geo = await geocodeAddress([f.addressLine1, f.addressCity, f.addressRegion, f.addressPostalCode, f.addressCountry].filter(Boolean).join(', ') || f.neighborhood);
      if (geo && kitchenId) await setKitchenGeo(kitchenId, geo.lat, geo.lng);
    } catch { /* non-blocking — proximity is a nice-to-have, not a gate */ }
    return kitchenId; // caller uses it to start Stripe Connect onboarding
  }, [name, saveName]);

  const addToCart = useCallback((line: Omit<CartLine, 'qty'>, qty = 1) => {
    if (isMine(line.cook, line.kitchenUuid)) { toast('You can’t order from your own kitchen', 'info'); return; }
    const safeQty = normalizeOrderQuantity(qty);
    if (qty > MAX_ORDER_ITEM_QUANTITY) toast(`Maximum ${MAX_ORDER_ITEM_QUANTITY} of one meal per order`, 'info');
    setCart((c) => {
      const i = c.findIndex((l) => l.key === line.key);
      if (i >= 0) {
        const n = [...c];
        n[i] = { ...n[i], qty: Math.min(MAX_ORDER_ITEM_QUANTITY, n[i].qty + safeQty) };
        return n;
      }
      return [...c, { ...line, qty: safeQty }];
    });
  }, [isMine, toast]);
  const setQtyFn = useCallback((key: string, q: number) => {
    setCart((c) => (q <= 0 ? c.filter((l) => l.key !== key) : c.map((l) => (l.key === key ? { ...l, qty: normalizeOrderQuantity(q) } : l))));
  }, []);
  const removeLine = useCallback((key: string) => setCart((c) => c.filter((l) => l.key !== key)), []);
  const cartCount = cart.reduce((s, l) => s + l.qty, 0);

  const toggleFav = useCallback((id: string) => {
    setFav((f) => {
      const n = new Set(f);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  }, []);

  // --- addresses ---
  const norm = (a: Omit<Address, 'id'>) => `${a.label.trim().toLowerCase()}|${a.line1.trim().toLowerCase()}|${a.line2.trim().toLowerCase()}|${a.city.trim().toLowerCase()}|${a.region.trim().toLowerCase()}|${a.postalCode.trim().toLowerCase()}|${a.country.trim().toUpperCase()}`;
  const addAddress = useCallback(async (a: Omit<Address, 'id'>): Promise<string> => {
    const dup = addresses.find((x) => norm(x) === norm(a));
    if (dup) {
      setAddressId(dup.id);
      return dup.id;
    }
    const created = await createSavedAddress(a);
    setAddresses((xs) => [...xs, created]);
    setAddressId(created.id);
    return created.id;
  }, [addresses]);
  const updateAddress = useCallback(async (id: string, patch: Omit<Address, 'id'>) => {
    const updated = await updateSavedAddress(id, patch);
    setAddresses((xs) => xs.map((a) => (a.id === id ? updated : a)));
  }, []);
  const selectAddress = useCallback((id: string) => setAddressId(id), []);
  const removeAddress = useCallback(async (id: string) => {
    await deleteSavedAddress(id);
    setAddresses((xs) => {
      const n = xs.filter((a) => a.id !== id);
      setAddressId((cur) => (cur === id ? n[0]?.id ?? '' : cur));
      return n;
    });
  }, []);
  // Keep `addressId` pointing at a real row so the picker highlight and the address
  // checkout actually uses can never diverge (fixes the "default didn't stick" drift).
  useEffect(() => {
    if (addresses.length && !addresses.some((a) => a.id === addressId)) {
      setAddressId(addresses[0].id);
    }
  }, [addresses, addressId]);
  const address = addresses.find((a) => a.id === addressId) ?? addresses[0] ?? null;
  // Multi-cart: one order PER cook. `cook` scopes checkout to a single cook's lines
  // (and removes only those from the cart); without it, every cook in the cart becomes
  // its own order. Fixes the old bug where a mixed-cook cart collapsed into one order.
  const placeOrder = useCallback((cook?: string, dbId?: string, taxCents?: number) => {
    const targetKeys = cook ? [cook] : Array.from(new Set(cart.map(lineKey)));
    const stamp = Date.now().toString(36) + Math.floor(Math.random() * 46656).toString(36);
    const newOrders = targetKeys
      .map((key, idx): CustomerOrder | null => {
        const lines = cart.filter((l) => lineKey(l) === key);
        if (!lines.length) return null;
        const t = computeTotals(lines, tip, mode); // per-cook totals
        // The real per-order tax (Stripe Tax, computed server-side in create-order) only
        // applies to the single-cook card path, which is the only one carrying a dbId.
        const tax = targetKeys.length === 1 && typeof taxCents === 'number' ? taxCents / 100 : t.tax;
        const total = t.subtotal + t.service + t.delivery + tax + t.tip;
        return {
          id: 'PR-' + (stamp + idx).slice(-6).toUpperCase(),
          // dbId only applies to the single-cook card path (checkout passes one key).
          dbId: targetKeys.length === 1 ? dbId : undefined,
          ownerUid: uid ?? undefined,
          cook: key, kitchenName: lines[0]?.kitchenName, lines,
          subtotal: t.subtotal, service: t.service, tax, delivery: t.delivery, tip: t.tip, total,
          mode,
          status: 'confirming',
          when: 'Just now',
        };
      })
      .filter((o): o is CustomerOrder => o !== null);
    if (newOrders.length) setOrders((os) => [...newOrders, ...os]);
    setCart((cs) => (cook ? cs.filter((l) => lineKey(l) !== cook) : []));
    setTip(2);
  }, [cart, tip, mode, uid]);
  const reorder = useCallback(async (id: string): Promise<boolean> => {
    const o = orders.find((x) => x.id === id);
    if (!o?.dbId || !o.cook) { toast('That order can’t be reordered.', 'info'); return false; }
    try {
      const requestedIds = [...new Set(o.lines.map((l) => l.mealUuid).filter((id): id is string => !!id))];
      const liveMeals = await fetchReorderMeals(requestedIds, o.cook);
      if (liveMeals.length === 0) { toast('Those meals are no longer available.', 'info'); return false; }
      if (!liveMeals[0].kitchenOpen) { toast('This kitchen isn’t taking orders right now.', 'info'); return false; }
      if (o.mode === 'delivery' && !liveMeals[0].supportsDelivery) { toast('This kitchen no longer offers delivery.', 'info'); return false; }
      if (o.mode === 'pickup' && !liveMeals[0].supportsPickup) { toast('This kitchen no longer offers pickup.', 'info'); return false; }

      const qtyByMeal = new Map<string, number>();
      for (const line of o.lines) {
        if (line.mealUuid) qtyByMeal.set(line.mealUuid, (qtyByMeal.get(line.mealUuid) ?? 0) + line.qty);
      }
      for (const meal of liveMeals) {
        addToCart({
          key: meal.slug,
          name: meal.name,
          cook: meal.kitchenId,
          price: meal.priceCents / 100,
          grad: meal.grad as GradKey,
          img: meal.imageUrl ?? undefined,
          mealUuid: meal.id,
          kitchenUuid: meal.kitchenId,
          kitchenName: meal.kitchenName,
          supportsDelivery: meal.supportsDelivery,
          supportsPickup: meal.supportsPickup,
        }, qtyByMeal.get(meal.id) ?? 1);
      }
      setMode(o.mode);
      const unavailable = requestedIds.length - liveMeals.length;
      toast(unavailable > 0 ? `Added ${liveMeals.length} available item${liveMeals.length === 1 ? '' : 's'} · ${unavailable} unavailable` : `Added to cart · ${liveMeals.length} item${liveMeals.length === 1 ? '' : 's'}`, 'cart', true);
      return true;
    } catch {
      toast('Couldn’t check current availability. Please try again.', 'info');
      return false;
    }
  }, [orders, addToCart, toast]);
  // Pulls the real fulfillment status for a real (dbId-backed) order and patches it into local state.
  const refreshOrderStatus = useCallback(async (id: string) => {
    const o = orders.find((x) => x.id === id);
    if (!o?.dbId || o.status === 'completed' || o.status === 'cancelled') return true;
    try {
      const row = await fetchOrderStatus(o.dbId);
      if (!row) return true;
      const next: CustomerOrder['status'] | null = row.status === 'cancelled' ? 'cancelled'
        : row.payStatus !== 'paid' ? 'confirming'
        : row.status === 'ready' ? 'ready' : row.status === 'completed' ? 'completed'
        : row.status === 'preparing' ? 'preparing'
        : row.status === 'confirmed' || row.status === 'pending' ? 'confirmed'
        : null;
      if (next && next !== o.status) setOrders((os) => os.map((x) => (x.id === id ? { ...x, status: next } : x)));
      return true;
    } catch {
      return false;
    }
  }, [orders]);

  const resetOnboarding = useCallback(() => setOnboardedState(false), []);
  // Shared-phone privacy: logout clears identity, account data, cart, favourites and tip; it keeps
  // device preferences (dark mode, area). accountReady stays true so guards do not wait.
  const clearSignedInState = useCallback(() => {
    clearIntent();
    dismissSignIn();
    resetIdentity('logout', null);
    setOnboardedState(false);
  }, [resetIdentity]);
  // signOutUser runs clearLocal synchronously before its first await, so the UI clears at once;
  // the server sign-out is not awaited. This device's push token is removed first, best-effort,
  // while the session can still authorise the delete.
  const logout = useCallback(() => {
    void signOutUser({ clearLocal: clearSignedInState, beforeServerSignOut: removePushTokenForSignOut, reconcile: () => { void reconcileAccount(); } });
  }, [clearSignedInState, reconcileAccount]);
  const deleteAccount = useCallback(async () => {
    // Apple 5.1.1(v) / Google Play: account-deletion path. Calls the real delete-account edge
    // function FIRST (anonymizes the profile, soft-deletes the auth user so sign-in is
    // actually disabled) — local state is only cleared once that has genuinely succeeded.
    // Throws (with a specific, user-facing reason) if a cook's kitchen has in-flight orders,
    // an uncashed balance, or active subscribers — the caller must surface that, not swallow it.
    await deleteAccountServerSide();
    clearIntent();
    dismissSignIn();
    resetIdentity('deleteAccount', null);
    void signOutUser();
    AsyncStorage.removeItem(LS).catch(() => {});
    setMode('delivery');
    setLocation(NO_AREA);
    setCoordsState(null); setViewerCoords(null);
    setCountry(null);
    setDarkModeState(false);
    setAvail(true);
    setAvailLoading(false);
    setAvailError('');
    setOnboardedState(false);
  }, [resetIdentity]);

  // Persists to kitchens.availability (audit Critical: this used to be local-device-only
  // state, so a prepper's "paused" toggle never actually blocked orders server-side).
  // Optimistic update with rollback on failure.
  const toggleAvail = useCallback(() => {
    setAvail((prevAvail) => {
      const next = !prevAvail;
      (async () => {
        try {
          const kitchen = await getMyKitchen();
          if (!kitchen) throw new Error('No kitchen found for this account.');
          await setKitchenAvailability(kitchen.id, next);
          setAvailError('');
          toast(next ? 'You’re open for orders' : 'Kitchen paused', next ? 'check' : 'pause', next);
        } catch (e: any) {
          setAvail(prevAvail); // rollback — the DB write failed, don't show a state that isn't real
          setAvailError(e?.message || 'Could not update availability.');
          toast(e?.message || 'Could not update availability. Please try again.', 'info');
        }
      })();
      return next;
    });
  }, [toast]);

  // Sync `avail` from the real DB column on load — the AsyncStorage-persisted value above
  // is only a display cache now, never the source of truth for whether orders are blocked.
  const refreshAvail = useCallback(async () => {
    setAvailLoading(true);
    setAvailError('');
    try {
      const kitchen = await getMyKitchen();
      if (kitchen) setAvail(await getKitchenAvailability(kitchen.id));
    } catch (e: any) {
      setAvailError(e?.message || 'Could not load kitchen availability.');
    } finally { setAvailLoading(false); }
  }, []);
  useEffect(() => {
    if (prepperStatus === 'approved') void refreshAvail();
    else { setAvailLoading(false); setAvailError(''); }
  }, [prepperStatus, refreshAvail]);
  const showFlash = useCallback((item: { name: string; grad: GradKey }) => {
    setFlash(item);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), 3500);
  }, []);
  const dismissFlash = useCallback(() => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
    setFlash(null);
  }, []);

  const markNotifRead = useCallback((id: string) => {
    setNotifs((ns) => ns.map((n) => (n.id === id ? { ...n, unread: false } : n))); // optimistic
    markNotificationRead(id).catch((e: any) => setNotificationsError(e?.message || 'Could not save notification status. Refresh to try again.'));
  }, []);
  const markAllRead = useCallback(() => {
    setNotifs((ns) => ns.map((n) => ({ ...n, unread: false }))); // optimistic
    markAllNotificationsRead().catch((e: any) => setNotificationsError(e?.message || 'Could not save notification status. Refresh to try again.'));
  }, []);
  // Keep the repository's viewer coords in sync so the catalog can sort nearest-first.
  const setCoords = useCallback((cc: LatLng | null) => { setCoordsState(cc); setViewerCoords(cc); }, []);
  // Bell/badge counts real unread notifications only (buyer↔cook DMs are deferred).
  const notifCount = notifs.filter((n) => n.unread).length;

  const value: Store = {
    ready,
    accountReady,
    signedIn: !!uid,
    onboarded,
    setOnboarded: setOnboardedState,
    resetOnboarding,
    darkMode,
    setDarkMode: setDarkModeState,
    logout,
    deleteAccount,
    cart,
    cartCount,
    addToCart,
    setQty: setQtyFn,
    removeLine,
    tip,
    setTip,
    mode,
    setMode,
    location,
    setLocation,
    coords,
    setCoords,
    country,
    setCountry,
    name,
    firstName,
    avatarUrl,
    saveName,
    setAvatarUrl,
    addresses,
    address,
    addressId,
    addressesLoading,
    addressesError,
    refreshAddresses,
    addAddress,
    updateAddress,
    selectAddress,
    removeAddress,
    prepperStatus,
    payoutsEnabled,
    approvalNoticePending,
    ackApprovalNotice,
    role,
    submitApplication,
    isAdmin,
    isPrepPlus,
    prepplusUntil,
    isMine,
    fav,
    toggleFav,
    placeOrder,
    orders,
    ordersLoading,
    ordersError,
    refreshOrders,
    reorder,
    refreshOrderStatus,
    avail,
    availLoading,
    availError,
    refreshAvail,
    toggleAvail,
    toasts,
    toast,
    flash,
    showFlash,
    dismissFlash,
    notifs,
    notificationsLoading,
    notificationsError,
    refreshNotifications,
    markNotifRead,
    markAllRead,
    notifCount,
    threadUnread,
    refreshMessaging,
    reconcileAccount,
  };

  // Memoized narrow slices: `actions` changes only when a handler identity changes (≈ role);
  // `favValue` only when the favorites set changes — so meal cards ignore toast/flash/cart churn.
  const actions = useMemo<Actions>(() => ({ addToCart, toggleFav, showFlash, isMine, toast }), [addToCart, toggleFav, showFlash, isMine, toast]);
  const favValue = useMemo(() => ({ fav, toggleFav }), [fav, toggleFav]);

  return (
    <StoreContext.Provider value={value}>
      <ActionsContext.Provider value={actions}>
        <FavContext.Provider value={favValue}>{children}</FavContext.Provider>
      </ActionsContext.Provider>
    </StoreContext.Provider>
  );
}
