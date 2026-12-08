import { useFocusEffect } from "expo-router";
import NetInfo, { NetInfoStateType } from "@react-native-community/netinfo";
import { enqueuePunch, flushQueue, hasLegacyPunches, isNetworkError, onQueueChange, type PunchKind, type QueuedPunch, readQueue } from "../punchQueue";
import { parseQrPayload } from "@clinic-workforce/timeclock";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import * as Location from "expo-location";
import { useCallback, useEffect, useRef, useState } from "react";
import { Modal, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Checklists } from "../components/Checklists";
import { ShiftFeedback } from "../components/ShiftFeedback";
import { Button, Card, Label, Muted, Result, Segmented, Tag } from "../components/ui";
import { fmtDay, fmtDistance, fmtTime } from "../format";
import { reasonText } from "../i18n";
import { useMyClinics, useSession } from "../session";
import { type Punch, type PunchResult, type Shift, supabase } from "../supabase";
import { colors, space } from "../theme";

NetInfo.configure({ shouldFetchWiFiSSID: true });

export default function ClockScreen() {
  const { t, lang, me, employments, session } = useSession();
  const user = session?.user.id ?? "";
  const [legacy, setLegacy] = useState(false);
  const clinics = useMyClinics();
  const [clinicId, setClinicId] = useState<string | null>(null);
  const clinic = clinics.find((c) => c.id === clinicId) ?? clinics[0];
  const [punches, setPunches] = useState<Punch[]>([]);
  const [nextShift, setNextShift] = useState<Shift | null>(null);
  const [shiftStarted, setShiftStarted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; title: string; lines: string[] } | null>(null);
  const [scanning, setScanning] = useState(false);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const handled = useRef(false);
  const [queued, setQueued] = useState<QueuedPunch[]>([]);
  const [action, setAction] = useState<PunchKind | null>(null);
  const [loadedAt, setLoadedAt] = useState(0);
  const [punchCount, setPunchCount] = useState(0);

  const load = useCallback(async () => {
    if (!me) return;
    const empIds = employments.map((e) => e.id);
    const [p, s] = await Promise.all([
      supabase.from("punches").select("id, location_id, kind, method, occurred_at, flags").eq("person_id", me.id).order("occurred_at", { ascending: false }).limit(12),
      empIds.length
        ? supabase.from("shifts").select("*").in("employment_id", empIds).gt("ends_at", new Date().toISOString()).neq("response", "declined").order("starts_at").limit(1)
        : Promise.resolve({ data: [] }),
    ]);
    setPunches((p.data as Punch[]) ?? []);
    setLoadedAt(Date.now());
    const first = ((s.data as Shift[]) ?? [])[0] ?? null;
    setNextShift(first);
    setShiftStarted(!!first && Date.parse(first.starts_at) <= Date.now());
  }, [me, employments]);

  // Fresh data each time the tab is shown (tabs stay mounted).
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  // Punches kept on the phone while offline: shown, and sent as soon as the connection returns.
  const flush = useCallback(async () => {
    if (!user) return false;
    const r = await flushQueue(user).catch(() => null);
    if (!r) {
      setOutcome({ ok: false, title: t.queueError, lines: [] });
      return false;
    }
    if (r.sent || r.refused.length) {
      const lines = r.refused.map((x) => `${t.punchKinds[x.punch.kind]} ${fmtTime(x.punch.occurredAt)} · ${x.punch.locationName} : ${reasonText(t, x.reason, {})}`);
      setOutcome({ ok: r.refused.length === 0, title: t.queuedSent(r.sent), lines });
      load();
    }
    return r.remaining === 0;
  }, [load, t, user]);
  useEffect(() => {
    let active = true;
    setQueued([]);
    const refresh = () => {
      readQueue(user).then(items => { if (active) setQueued(items); })
        .catch(() => { if (active) setOutcome({ ok: false, title: t.queueError, lines: [] }); });
    };
    hasLegacyPunches().then(value => { if (active) setLegacy(value); }).catch(() => { if (active) setLegacy(true); });
    refresh();
    const offQueue = onQueueChange(refresh);
    const offNet = NetInfo.addEventListener((s) => {
      if (s.isConnected) flush();
    });
    flush();
    return () => {
      active = false;
      offQueue();
      offNet();
    };
  }, [flush, user, t]);

  // Where I stand, counting punches still waiting on the phone.
  const lastKind: string | undefined = queued.length ? queued[queued.length - 1].kind : punches[0]?.kind;
  const state: "off" | "working" | "on_break" = lastKind === "in" || lastKind === "break_end" ? "working" : lastKind === "break_start" ? "on_break" : "off";
  // Punched out automatically at the end of the shift (in the last 10 hours): a real punch-out can replace it.
  const last = punches[0];
  const autoOutAt =
    state === "off" && !queued.length && last?.kind === "out" && (last.flags ?? []).includes("auto_out") && loadedAt - Date.parse(last.occurred_at) < 10 * 3_600_000
      ? last.occurred_at
      : null;
  const options: PunchKind[] = state === "working" ? ["out", "break_start"] : state === "on_break" ? ["break_end", "out"] : autoOutAt ? ["in", "out"] : ["in"];
  const chosen: PunchKind = action && options.includes(action) ? action : options[0];
  const clockedIn = state !== "off";

  function report(r: PunchResult | null, error: string | null, punchClinicName: string, extra: string[] = []) {
    if (error || !r) {
      setOutcome({ ok: false, title: error ?? t.error, lines: [] });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
      return;
    }
    if (r.accepted) {
      const lines = [...extra];
      if (r.distance_m != null && !(r.flags ?? []).includes("outside_geofence_wifi_ok")) lines.unshift(t.distanceOk(r.distance_m, r.radius_m ?? 0));
      lines.push(...(r.flags ?? []).map((f) => t.flags[f]).filter(Boolean));
      setOutcome({ ok: true, title: t.accepted(r.kind ?? "in", fmtTime(r.occurred_at ?? new Date(), clinic?.timezone), punchClinicName), lines });
      setAction(null);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
      load();
      if (r.kind === "out") setPunchCount((n) => n + 1);
    } else {
      setOutcome({
        ok: false,
        title: reasonText(t, r.reason, { distance: r.distance_m != null ? fmtDistance(r.distance_m, lang) : undefined, radius: r.radius_m, opensIn: r.opens_in_min }),
        lines: extra,
      });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
    }
  }

  async function punchByLocation() {
    if (!clinic) return;
    setBusy(true);
    setOutcome(null);
    try {
      const net = await NetInfo.fetch();
      const permission = await Location.requestForegroundPermissionsAsync();
      if (permission.status !== "granted") {
        setOutcome({ ok: false, title: t.locationDenied, lines: [] });
        return;
      }
      const [position, net2] = await Promise.all([Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }), NetInfo.fetch()]);
      const wifi = net2.type === NetInfoStateType.wifi ? net2.details : null;
      if (position.mocked === true) {
        report({ accepted: false, reason: "mock_location" } as PunchResult, null, clinic.name);
        return;
      }
      const saveForLater = async () => {
        const saved = await enqueuePunch(user, {
          locationId: clinic.id,
          locationName: clinic.name,
          kind: chosen,
          occurredAt: new Date().toISOString(),
          method: "location",
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy: position.coords.accuracy ?? null,
          wifiBssid: wifi?.bssid ?? null,
        }).then(() => true, () => false);
        if (!saved) return setOutcome({ ok: false, title: t.queueError, lines: [] });
        setAction(null);
        setOutcome({ ok: true, title: t.queuedSaved, lines: [] });
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
      };
      if (net.isConnected === false || net2.isConnected === false) {
        await saveForLater();
        return;
      }
      if (!(await flush())) return await saveForLater();
      const { data, error } = await supabase.rpc("punch_with_location", {
        p_location_id: clinic.id,
        p_latitude: position.coords.latitude,
        p_longitude: position.coords.longitude,
        p_accuracy_m: position.coords.accuracy ?? null,
        p_wifi_bssid: wifi?.bssid ?? null,
        p_mocked: false,
        p_kind: chosen,
      });
      if (error && isNetworkError(error.message)) {
        await saveForLater();
        return;
      }
      report(data as PunchResult | null, error?.message ?? null, clinic.name, wifi?.ssid ? [`Wi-Fi : ${wifi.ssid}`] : []);
    } catch {
      setOutcome({ ok: false, title: t.reasons.no_position as string, lines: [] });
    } finally {
      setBusy(false);
    }
  }

  async function startScan() {
    setOutcome(null);
    if (!cameraPermission?.granted) {
      const res = await requestCameraPermission();
      if (!res.granted) {
        setOutcome({ ok: false, title: t.cameraDenied, lines: [] });
        return;
      }
    }
    handled.current = false;
    setScanning(true);
  }

  async function onScanned(text: string) {
    if (handled.current) return;
    handled.current = true;
    setScanning(false);
    const payload = parseQrPayload(text);
    if (!payload) {
      setOutcome({ ok: false, title: t.notClinicCode, lines: [] });
      return;
    }
    const target = clinics.find((c) => c.id === payload.locationId);
    if (!target) {
      setOutcome({ ok: false, title: t.notYourClinic, lines: [] });
      return;
    }
    setBusy(true);
    const net = await NetInfo.fetch();
    const keep = async () => {
      const saved = await enqueuePunch(user, { locationId: target.id, locationName: target.name, kind: chosen, occurredAt: new Date().toISOString(), method: "qr", code: payload.code }).then(() => true, () => false);
      setBusy(false);
      if (!saved) return setOutcome({ ok: false, title: t.queueError, lines: [] });
      setAction(null);
      setOutcome({ ok: true, title: t.queuedSaved, lines: [] });
    };
    if (net.isConnected === false) return keep();
    if (!(await flush())) return keep();
    const { data, error } = await supabase.rpc("punch_with_qr", { p_location_id: payload.locationId, p_code: payload.code, p_kind: chosen });
    if (error && isNetworkError(error.message)) return keep();
    setBusy(false);
    report(data as PunchResult | null, error?.message ?? null, target.name, (data as PunchResult | null)?.accepted ? [t.qrOk] : []);
  }

  const nameOf = (id: string) => clinics.find((c) => c.id === id)?.name ?? "";

  return (
    <ScrollView
      contentContainerStyle={styles.page}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} />}
    >
      {clinics.length > 1 && (
        <Card>
          <Label>{t.clinic}</Label>
          <Segmented options={clinics.map((c) => ({ value: c.id, label: c.name }))} value={clinic?.id ?? ""} onChange={setClinicId} />
        </Card>
      )}

      {legacy && <Card><Text style={styles.body}>{t.legacyQueue}</Text></Card>}
      <Card style={styles.shiftCard}>
        <Label>{shiftStarted ? t.currentShift : t.nextShift}</Label>
        {nextShift ? (
          <>
            <Text style={styles.big}>
              {fmtTime(nextShift.starts_at)}–{fmtTime(nextShift.ends_at)}
            </Text>
            <Text style={styles.body}>
              {fmtDay(nextShift.starts_at, lang)} · {nameOf(nextShift.location_id)}
            </Text>
          </>
        ) : (
          <Text style={styles.body}>{t.noShift}</Text>
        )}
      </Card>

      <Card>
        <Text style={styles.action}>
          {autoOutAt && chosen === "out" ? t.stillWorkingOut : t.punchActions[chosen]}
          {clinic ? ` · ${clinic.name}` : ""}
        </Text>
        {autoOutAt && <Muted small>{t.autoOutNotice(fmtTime(autoOutAt))}</Muted>}
        {state !== "off" && punches[0] && !queued.length && (
          <Muted small>{(state === "on_break" ? t.onBreakSince : t.workingSince)(fmtTime(punches[0].occurred_at))}</Muted>
        )}
        {options.length > 1 && (
          <Segmented options={options.map((k) => ({ value: k, label: t.punchKinds[k] }))} value={chosen} onChange={(v) => setAction(v as PunchKind)} />
        )}
        <Muted small>{lang === "fr"
          ? "En choisissant le pointage par localisation, vous activez la vérification de votre position et du Wi-Fi à cet instant. Ces données sont envoyées à votre employeur pour vérifier votre présence et conservées sur le téléphone en cas de panne réseau jusqu’à la transmission. Vous pouvez utiliser le code QR de la clinique."
          : "Choosing location punch activates a location and Wi-Fi check at that moment. These details go to your employer to verify attendance. Offline punches are stored on this phone until sent. You can use the clinic QR code instead."}</Muted>
        <Button big variant={clockedIn ? "dark" : "primary"} title={busy ? t.checking : t.byLocation} busy={busy} onPress={punchByLocation} />
        <Button title={t.byQr} onPress={startScan} />
        {outcome && <Result ok={outcome.ok} title={outcome.title} lines={outcome.lines} />}
      </Card>

      <ShiftFeedback refreshKey={punchCount} />

      <Checklists locationId={clinic?.id} />

      <Card>
        <Label>{t.punches}</Label>
        {queued.map((q) => (
          <View key={q.id} style={styles.punchRow}>
            <Tag text={t.punchKinds[q.kind]} tone="warn" />
            <Text style={styles.body}>{fmtTime(q.occurredAt)}</Text>
            <Text style={styles.small}>
              {q.locationName} · {t.waitingToSend}
            </Text>
          </View>
        ))}
        {punches.length === 0 && queued.length === 0 ? (
          <Muted>{t.noPunches}</Muted>
        ) : (
          punches.map((p) => (
            <View key={p.id} style={styles.punchRow}>
              <Tag text={t.punchKinds[p.kind] ?? p.kind} tone={p.kind === "in" ? "accent" : p.kind.startsWith("break") ? "warn" : "ink"} />
              <Text style={styles.body}>{fmtTime(p.occurred_at)}</Text>
              <Text style={styles.small}>
                {fmtDay(p.occurred_at, lang, undefined, false)} · {nameOf(p.location_id)} · {t.methodNames[p.method]}
              </Text>
            </View>
          ))
        )}
      </Card>

      <Modal visible={scanning} animationType="slide" onRequestClose={() => setScanning(false)}>
        <SafeAreaView style={styles.scanPage}>
          <Text style={styles.scanTitle}>{t.scanTitle}</Text>
          <View style={styles.cameraBox}>
            <CameraView style={StyleSheet.absoluteFill} facing="back" barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={(r) => onScanned(r.data)} />
          </View>
          <Button title={t.cancel} onPress={() => setScanning(false)} />
        </SafeAreaView>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.md, gap: space.md },
  shiftCard: { backgroundColor: colors.accentSoft },
  big: { fontSize: 30, fontWeight: "600", color: colors.ink, fontVariant: ["tabular-nums"] },
  body: { fontSize: 15, color: colors.ink, fontVariant: ["tabular-nums"] },
  small: { fontSize: 12, color: colors.muted, flexShrink: 1 },
  action: { fontSize: 18, fontWeight: "700", color: colors.ink },
  punchRow: { flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap", paddingVertical: 4 },
  scanPage: { flex: 1, backgroundColor: colors.ink, padding: space.lg, gap: space.lg },
  scanTitle: { color: colors.surface, fontSize: 18, fontWeight: "600", textAlign: "center" },
  cameraBox: { flex: 1, borderRadius: 20, overflow: "hidden", backgroundColor: "#000" },
});
