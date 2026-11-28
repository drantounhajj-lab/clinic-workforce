/**
 * Punches made without internet: kept on the phone with the time they were made, then sent in order
 * as soon as the connection returns. The server accepts the phone's time for up to 72 hours and flags
 * them "offline" for the manager.
 */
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

let flushing: Promise<FlushResult> | null = null;
const listeners = new Set<() => void>();

export function onQueueChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export async function readQueue(): Promise<QueuedPunch[]> {
  try {
    const raw = JSON.parse((await AsyncStorage.getItem(KEY)) ?? "[]") as unknown;
    return Array.isArray(raw) ? (raw as QueuedPunch[]) : [];
  } catch {
    return [];
  }
}

async function writeQueue(list: QueuedPunch[]) {
  await AsyncStorage.setItem(KEY, JSON.stringify(list));
  listeners.forEach((fn) => fn());
}

export async function enqueuePunch(p: Omit<QueuedPunch, "id">): Promise<void> {
  const list = await readQueue();
  list.push({ ...p, id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` });
  await writeQueue(list);
}

/** A failure that means "no connection", as opposed to an answer from the server. */
export function isNetworkError(message: string | undefined | null): boolean {
  return !!message && /network|fetch|timed? ?out|internet|offline|connection/i.test(message);
}

/** Send the waiting punches, oldest first. Stops at the first network failure. One flush at a time. */
export function flushQueue(): Promise<FlushResult> {
  if (flushing) return flushing;
  flushing = (async () => {
    const list = await readQueue();
    const result: FlushResult = { sent: 0, refused: [], remaining: list.length };
    while (list.length) {
      const p = list[0];
      const { data, error } =
        p.method === "qr"
          ? await supabase.rpc("punch_with_qr", { p_location_id: p.locationId, p_code: p.code, p_offline: true, p_occurred_at: p.occurredAt, p_kind: p.kind })
          : await supabase.rpc("punch_with_location", {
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
      if (error && (isNetworkError(error.message) || !data)) break; // still offline: try again later
      if (!data?.accepted) result.refused.push({ punch: p, reason: (data?.reason as string) ?? "error" });
      else result.sent++;
      list.shift();
      await writeQueue(list);
    }
    result.remaining = list.length;
    return result;
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}
