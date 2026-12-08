/**
 * Punches made without internet: kept on the phone with the time they were made, then sent in order
 * as soon as the connection returns. The server accepts the phone's time for up to 72 hours and flags
 * them "offline" for the manager.
 */
import * as SecureStore from "expo-secure-store";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { supabase } from "./supabase";

const KEY = "cw-punch-queue";

export type PunchKind = "in" | "out" | "break_start" | "break_end";

export interface QueuedPunch {
  id: string;
  locationId: string;
  locationName: string;
  kind: PunchKind;
  occurredAt: string;
  method: "location" | "qr";
  latitude?: number | null;
  longitude?: number | null;
  accuracy?: number | null;
  wifiBssid?: string | null;
  code?: string;
}

export interface FlushResult {
  sent: number;
  /** Punches the server refused (e.g. too old, wrong clinic), with the reason. */
  refused: { punch: QueuedPunch; reason: string }[];
  remaining: number;
}

const flushing = new Map<string, Promise<FlushResult>>();
let writes = Promise.resolve();
const keyFor = (user: string) => KEY + ":" + user;

// Legacy records contain no account identifier. Never infer ownership from the next login.
export async function hasLegacyPunches(): Promise<boolean> {
  const raw = await AsyncStorage.getItem(KEY);
  return !!raw && raw !== "[]";
}
const listeners = new Set<() => void>();

export function onQueueChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Only references and a pending cleanup list remain in ordinary storage.
// Each punch has its own protected entry so a long queue never becomes a single large secret.
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const indexKey = (user: string) => keyFor(user) + ":v3";
function secret(user: string, id: string) {
  if (![user,id].every(v => typeof v === "string" && /^[a-zA-Z0-9_-]+$/.test(v))) throw new Error("Invalid reference");
  return "cw.v3." + user + "." + id;
}
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = writes.then(work);
  writes = next.then(() => undefined, () => undefined);
  return next;
}
async function index(user: string): Promise<string[]> {
  const raw = await AsyncStorage.getItem(indexKey(user));
  if (raw !== null) {
    const { ids, discard } = JSON.parse(raw);
    if (!Array.isArray(ids) || !Array.isArray(discard)) throw new Error("Invalid punch index");
    for (const id of discard) {
      if (!ids.includes(id)) await SecureStore.deleteItemAsync(secret(user,id), options);
    }
    if (discard.length) await saveIndex(user, ids, []);
    return ids;
  }
  // Migrate only this user's V2 data. Commit the index before removing the old copy.
  const old = await AsyncStorage.getItem(keyFor(user));
  if (old === null) return [];
  const items: QueuedPunch[] = JSON.parse(old);
  if (!Array.isArray(items) || new Set(items.map(p => p.id)).size !== items.length) throw new Error("Invalid queue");
  for (const p of items) await SecureStore.setItemAsync(secret(user,p.id), JSON.stringify(p), options);
  const ids = items.map(p => p.id);
  await saveIndex(user, ids, []);
  return ids;
}
function saveIndex(user: string, ids: string[], discard: string[]) {
  return AsyncStorage.setItem(indexKey(user), JSON.stringify({ ids, discard }));
}
async function load(user: string): Promise<QueuedPunch[]> {
  const ids = await index(user);
  if (await AsyncStorage.getItem(keyFor(user)) !== null) await AsyncStorage.removeItem(keyFor(user));
  return Promise.all(ids.map(async id => {
    const value = await SecureStore.getItemAsync(secret(user,id), options);
    if (!value) throw new Error("Protected punch unavailable");
    const item: QueuedPunch = JSON.parse(value);
    if (item.id !== id) throw new Error("Mismatched punch");
    return item;
  }));
}
export function readQueue(user: string): Promise<QueuedPunch[]> {
  return user ? serialize(() => load(user)) : Promise.resolve([]);
}
function change(user: string, update: (items: QueuedPunch[]) => QueuedPunch[]) {
  return serialize(async () => {
    if (!user) throw new Error("Missing punch owner");
    const before = await load(user);
    const items = update(before);
    const ids = items.map(p => p.id);
    const prior = before.map(p => p.id);
    const added = items.filter(p => !prior.includes(p.id));
    if (new Set(ids).size !== ids.length) throw new Error("Duplicate punch");
    // Journal new keys before writing, and retired keys before deletion. Retry cleanup on next read.
    if (added.length) await saveIndex(user, prior, added.map(p => p.id));
    for (const p of added) await SecureStore.setItemAsync(secret(user,p.id), JSON.stringify(p), options);
    const retired = prior.filter(id => !ids.includes(id));
    await saveIndex(user,ids,retired);
    if (retired.length) await index(user);
    listeners.forEach(fn => fn());
  });
}

export function enqueuePunch(user: string, p: Omit<QueuedPunch, "id">): Promise<void> {
  const id = Date.now() + "-" + Math.random().toString(36).slice(2, 10);
  return change(user, list => [...list, { ...p, id }]);
}

/** A failure that means "no connection", as opposed to an answer from the server. */
export function isNetworkError(message: string | undefined | null): boolean {
  return !!message && /network|fetch|timed? ?out|internet|offline|connection/i.test(message);
}

/** Send the waiting punches, oldest first. Stops at the first network failure. One flush at a time. */
export function flushQueue(user: string): Promise<FlushResult> {
  const active = flushing.get(user);
  if (active) return active;
  const job = (async () => {
    const list = await readQueue(user);
    const result: FlushResult = { sent: 0, refused: [], remaining: list.length };
    while (list.length) {
      const p = list[0];
      const { data: { session } } = await supabase.auth.getSession();
      if (!session || session.user.id !== user) break;
      const request =
        p.method === "qr"
          ? supabase.rpc("punch_with_qr", { p_location_id: p.locationId, p_code: p.code, p_offline: true, p_occurred_at: p.occurredAt, p_kind: p.kind })
          : supabase.rpc("punch_with_location", {
              p_location_id: p.locationId,
              p_latitude: p.latitude ?? null,
              p_longitude: p.longitude ?? null,
              p_accuracy_m: p.accuracy ?? null,
              p_wifi_bssid: p.wifiBssid ?? null,
              p_mocked: false,
              p_offline: true,
              p_occurred_at: p.occurredAt,
              p_kind: p.kind,
            });
      // Pin the token to the verified user even if sign-out races the request.
      const { data, error } = await request.setHeader("Authorization", "Bearer " + session.access_token);
      if (error && (isNetworkError(error.message) || !data)) break; // still offline: try again later
      if (!data?.accepted) result.refused.push({ punch: p, reason: (data?.reason as string) ?? "error" });
      else result.sent++;
      list.shift();
      await change(user, current => current.filter(item => item.id !== p.id));
    }
    result.remaining = (await readQueue(user)).length;
    return result;
  })().finally(() => {
    flushing.delete(user);
  });
  flushing.set(user, job);
  return job;
}
