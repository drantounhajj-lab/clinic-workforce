import * as ImagePicker from "expo-image-picker";
import { useCallback, useState } from "react";
import { Linking, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { useHrText } from "../hrI18n";
import { useSession } from "../session";
import { supabase } from "../supabase";
import { colors, radius, space } from "../theme";
import { Badges, fmtDate } from "./Badges";
import { MyBalances } from "./MyBalances";
import { MyInfo } from "./MyInfo";
import { DateTimeField } from "./DateTimeField";
import { SignaturePad } from "./SignaturePad";
import { Button, Card, Label, Muted, Result, Tag } from "./ui";

interface MyRecord {
  id: string;
  category: string;
  discipline_level: string | null;
  title: string;
  body: string | null;
  storage_path: string | null;
  file_name: string | null;
  expires_on: string | null;
  status: "active" | "pending_review" | "rejected" | "archived";
  review_note: string | null;
  requires_signature: boolean;
  signed_at: string | null;
  employee_comment: string | null;
  created_at: string;
}
type Scores = Record<string, { rating: number | null; comment?: string | null }>;
interface MyEvaluation {
  id: string;
  title: string;
  status: "self_review" | "shared" | "acknowledged";
  criteria: { id: string; label: string }[];
  scores: Scores | null;
  average: number | null;
  overall_comment: string | null;
  strengths: string | null;
  goals: { id: string; text: string }[] | null;
  previous_goals: { id: string; text: string; result: string | null; note: string | null }[] | null;
  self_scores: Scores | null;
  self_comment: string | null;
  self_submitted_at: string | null;
  evaluator: string | null;
  shared_at: string | null;
  acknowledged_at: string | null;
  employee_comment: string | null;
  addenda: { body: string; author: string; created_at: string }[];
}

const UPLOAD_CATEGORIES = ["licence", "cpr", "certificate", "tax_form", "id", "other"];

function Stars({ value, onChange, na, label }: { value: number | null | undefined; onChange?: (v: number | null) => void; na: string; label: string }) {
  return (
    <View style={styles.stars} accessibilityRole={onChange ? "radiogroup" : undefined} accessibilityLabel={label}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Pressable key={n} disabled={!onChange} accessibilityRole="radio" accessibilityState={{ selected: value === n }} accessibilityLabel={`${n}/5`} onPress={() => onChange?.(n)} hitSlop={4}>
          <Text style={[styles.star, value != null && n <= value && styles.starOn]}>★</Text>
        </Pressable>
      ))}
      {onChange && (
        <Pressable onPress={() => onChange(null)} accessibilityRole="radio" accessibilityState={{ selected: value == null }} style={[styles.na, value == null && styles.naOn]}>
          <Text style={[styles.naText, value == null && { color: colors.surface }]}>{na}</Text>
        </Pressable>
      )}
    </View>
  );
}

/** The employee's own file: what to sign, evaluations, documents, badges. */
export function MyFile({ onScrollLock, onChange }: { onScrollLock: (locked: boolean) => void; onChange: () => void }) {
  const { lang, me } = useSession();
  const h = useHrText();
  const [records, setRecords] = useState<MyRecord[]>([]);
  const [evals, setEvals] = useState<MyEvaluation[]>([]);
  const [signing, setSigning] = useState<{ r: MyRecord; name: string; signature: string; comment: string; pad: number } | null>(null);
  const [openEval, setOpenEval] = useState<{ e: MyEvaluation; scores: Scores; comment: string } | null>(null);
  const [upload, setUpload] = useState<{ category: string; title: string; expires: Date | null; uri: string | null; mime: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const [r, e] = await Promise.all([supabase.rpc("my_records"), supabase.rpc("my_evaluations")]);
    setRecords((r.data as MyRecord[]) ?? []);
    setEvals((e.data as MyEvaluation[]) ?? []);
  }, []);
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const done = async (text: string) => {
    setResult({ ok: true, text });
    await load();
    onChange();
  };

  async function openFile(path: string) {
    const signed = await supabase.storage.from("workforce").createSignedUrl(path, 600);
    if (signed.data) await Linking.openURL(signed.data.signedUrl);
    else setResult({ ok: false, text: signed.error?.message ?? "error" });
  }

  async function sign() {
    if (!signing) return;
    setBusy(true);
    const device = `${Platform.OS} ${String(Platform.Version)}`;
    const { data, error } = await supabase.rpc("sign_person_record", {
      p_id: signing.r.id,
      p_name: signing.name,
      p_signature: signing.signature,
      p_device: device,
      p_comment: signing.comment || null,
    });
    setBusy(false);
    if (error || !data?.ok) return setResult({ ok: false, text: error?.message ?? h.signErrors[data?.reason] ?? "error" });
    setSigning(null);
    await done(h.signedOk);
  }

  async function pickPhoto(camera: boolean) {
    if (!upload) return;
    const perm = camera ? await ImagePicker.requestCameraPermissionsAsync() : { granted: true };
    const pick = camera && perm.granted
      ? await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 0.7 })
      : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 0.7 });
    if (pick.canceled || !pick.assets?.[0]) return;
    setUpload({ ...upload, uri: pick.assets[0].uri, mime: pick.assets[0].mimeType ?? "image/jpeg" });
  }

  async function sendUpload() {
    if (!upload?.uri || !me) return;
    setBusy(true);
    setResult(null);
    try {
      const body = await (await fetch(upload.uri)).arrayBuffer();
      const path = `${me.account_id}/people/${me.id}/${Date.now()}-${upload.category}.jpg`;
      const up = await supabase.storage.from("workforce").upload(path, body, { contentType: upload.mime ?? "image/jpeg" });
      if (up.error) throw up.error;
      const ymd = upload.expires
        ? `${upload.expires.getFullYear()}-${String(upload.expires.getMonth() + 1).padStart(2, "0")}-${String(upload.expires.getDate()).padStart(2, "0")}`
        : null;
      const { data, error } = await supabase.rpc("submit_my_record", {
        p_category: upload.category,
        p_title: upload.title.trim() || h.categories[upload.category],
        p_storage_path: path,
        p_file_name: `${upload.category}.jpg`,
        p_mime_type: upload.mime,
        p_size_bytes: body.byteLength,
        p_expires_on: ymd,
      });
      if (error || !data?.ok) throw error ?? new Error(data?.reason ?? "error");
      setUpload(null);
      await done(h.sentForApproval);
    } catch (e) {
      setResult({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function sendSelf() {
    if (!openEval) return;
    setBusy(true);
    const { data, error } = await supabase.rpc("submit_self_evaluation", { p_id: openEval.e.id, p_scores: openEval.scores, p_comment: openEval.comment || null });
    setBusy(false);
    if (error || !data?.ok) return setResult({ ok: false, text: error?.message ?? data?.reason ?? "error" });
    setOpenEval(null);
    await done(h.selfSent);
  }
  async function acknowledge() {
    if (!openEval) return;
    setBusy(true);
    const { data, error } = await supabase.rpc("acknowledge_evaluation", { p_id: openEval.e.id, p_comment: openEval.comment || null });
    setBusy(false);
    if (error || !data?.ok) return setResult({ ok: false, text: error?.message ?? data?.reason ?? "error" });
    setOpenEval(null);
    await done(h.ackDone);
  }

  // ---------------------------------------------------------------- signing
  if (signing) {
    const discipline = signing.r.category === "discipline";
    return (
      <Card>
        <Label>{discipline ? h.acknowledge : h.signTitle}</Label>
        <Text style={styles.title}>{signing.r.title}</Text>
        {signing.r.body ? <Text style={styles.body}>{signing.r.body}</Text> : null}
        {signing.r.storage_path ? <Button title={h.openFile} onPress={() => openFile(signing.r.storage_path!)} /> : null}
        <Muted small>{discipline ? h.disciplineHint : h.signHint}</Muted>
        {result && !result.ok && <Result ok={false} title={result.text} />}
        <TextInput style={styles.input} value={signing.name} onChangeText={(v) => setSigning({ ...signing, name: v })} placeholder={h.yourName} accessibilityLabel={h.yourName} autoCapitalize="words" />
        <SignaturePad key={signing.pad} value={signing.signature} hint={h.drawHere} onActive={onScrollLock} onChange={(d) => setSigning((s) => (s ? { ...s, signature: d } : s))} />
        <Button variant="ghost" title={h.clear} onPress={() => setSigning({ ...signing, signature: "", pad: signing.pad + 1 })} />
        {discipline && (
          <TextInput style={[styles.input, { minHeight: 80 }]} value={signing.comment} onChangeText={(v) => setSigning({ ...signing, comment: v })} placeholder={h.commentOptional} accessibilityLabel={h.commentOptional} multiline maxLength={2000} />
        )}
        <Button variant="primary" title={h.sign} busy={busy} disabled={signing.name.trim().length < 2 || signing.signature.length < 10} onPress={sign} />
        <Button variant="ghost" title={h.cancel} onPress={() => setSigning(null)} />
      </Card>
    );
  }

  // ---------------------------------------------------------------- one evaluation
  if (openEval) {
    const e = openEval.e;
    const self = e.status === "self_review" && !e.self_submitted_at;
    return (
      <Card>
        <Label>{self ? h.selfTitle : e.title}</Label>
        {self ? (
          <>
            <Text style={styles.title}>{e.title}</Text>
            <Muted small>{h.selfHint}</Muted>
            {e.criteria.map((c) => (
              <View key={c.id} style={styles.criterion}>
                <Text style={styles.criterionLabel}>{c.label}</Text>
                <Stars
                  value={openEval.scores[c.id]?.rating}
                  label={c.label}
                  na={h.notApplicable}
                  onChange={(v) => setOpenEval({ ...openEval, scores: { ...openEval.scores, [c.id]: { ...openEval.scores[c.id], rating: v } } })}
                />
              </View>
            ))}
            <TextInput style={[styles.input, { minHeight: 80 }]} value={openEval.comment} onChangeText={(v) => setOpenEval({ ...openEval, comment: v })} placeholder={h.myComment} accessibilityLabel={h.myComment} multiline maxLength={3000} />
            <Button variant="primary" title={h.sendSelf} busy={busy} onPress={sendSelf} />
          </>
        ) : (
          <>
            {e.evaluator ? <Muted small>{h.evaluator(e.evaluator)}</Muted> : null}
            {e.average != null && <Text style={styles.average}>{h.average(Number(e.average).toFixed(1))}</Text>}
            {(e.previous_goals ?? []).length > 0 && (
              <View style={{ gap: 4 }}>
                <Text style={styles.sub}>{h.previousGoals}</Text>
                {e.previous_goals!.map((g) => (
                  <Text key={g.id} style={styles.body}>
                    • {g.text}
                    {g.result ? ` · ${h.results[g.result]}` : ""}
                    {g.note ? ` · ${g.note}` : ""}
                  </Text>
                ))}
              </View>
            )}
            {e.criteria.map((c) => (
              <View key={c.id} style={styles.criterion}>
                <Text style={styles.criterionLabel}>{c.label}</Text>
                <Stars value={e.scores?.[c.id]?.rating} label={c.label} na={h.notApplicable} />
                {e.scores?.[c.id]?.comment ? <Text style={styles.body}>{e.scores[c.id].comment}</Text> : null}
              </View>
            ))}
            {e.strengths ? (
              <Text style={styles.body}>
                <Text style={styles.sub}>{h.strengths} : </Text>
                {e.strengths}
              </Text>
            ) : null}
            {e.overall_comment ? (
              <Text style={styles.body}>
                <Text style={styles.sub}>{h.overall} : </Text>
                {e.overall_comment}
              </Text>
            ) : null}
            {(e.goals ?? []).length > 0 && (
              <View style={{ gap: 4 }}>
                <Text style={styles.sub}>{h.goals}</Text>
                {e.goals!.map((g) => (
                  <Text key={g.id} style={styles.body}>
                    • {g.text}
                  </Text>
                ))}
              </View>
            )}
            {e.addenda.length > 0 && (
              <View style={{ gap: 4 }}>
                <Text style={styles.sub}>{h.addenda}</Text>
                {e.addenda.map((a, i) => (
                  <Text key={i} style={styles.body}>
                    {fmtDate(a.created_at, lang)} · {a.author} — {a.body}
                  </Text>
                ))}
              </View>
            )}
            {e.status === "shared" ? (
              <>
                <Muted small>{h.ackHint}</Muted>
                <TextInput style={[styles.input, { minHeight: 80 }]} value={openEval.comment} onChangeText={(v) => setOpenEval({ ...openEval, comment: v })} placeholder={h.myComment} accessibilityLabel={h.myComment} multiline maxLength={3000} />
                <Button variant="primary" title={h.ackButton} busy={busy} onPress={acknowledge} />
              </>
            ) : e.acknowledged_at ? (
              <>
                <Tag text={h.read(fmtDate(e.acknowledged_at, lang))} tone="ok" />
                {e.employee_comment ? <Text style={styles.body}>{e.employee_comment}</Text> : null}
              </>
            ) : null}
          </>
        )}
        <Button variant="ghost" title={h.back} onPress={() => setOpenEval(null)} />
      </Card>
    );
  }

  // ---------------------------------------------------------------- adding a document
  if (upload) {
    return (
      <Card>
        <Label>{h.addDocument}</Label>
        <Muted small>{h.addDocumentHint}</Muted>
        {result && !result.ok && <Result ok={false} title={result.text} />}
        <View style={styles.chips}>
          {UPLOAD_CATEGORIES.map((c) => (
            <Pressable key={c} accessibilityRole="radio" accessibilityState={{ selected: upload.category === c }} onPress={() => setUpload({ ...upload, category: c })} style={[styles.chip, upload.category === c && styles.chipOn]}>
              <Text style={[styles.chipText, upload.category === c && { color: colors.surface }]}>{h.categories[c]}</Text>
            </Pressable>
          ))}
        </View>
        <TextInput style={styles.input} value={upload.title} onChangeText={(v) => setUpload({ ...upload, title: v })} placeholder={h.title} accessibilityLabel={h.title} maxLength={150} />
        {upload.expires ? (
          <DateTimeField label={h.expiresOn} mode="date" value={upload.expires} onChange={(d) => setUpload({ ...upload, expires: d })} lang={lang} minimumDate={new Date()} />
        ) : (
          <Button variant="ghost" title={h.expiresOn} onPress={() => setUpload({ ...upload, expires: new Date(Date.now() + 365 * 86_400_000) })} />
        )}
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Button title={h.takePhoto} onPress={() => pickPhoto(true)} />
          </View>
          <View style={{ flex: 1 }}>
            <Button title={h.choosePhoto} onPress={() => pickPhoto(false)} />
          </View>
        </View>
        {upload.uri ? <Tag text={h.photoReady} tone="ok" /> : null}
        <Button variant="primary" title={h.send} busy={busy} disabled={!upload.uri} onPress={sendUpload} />
        <Button variant="ghost" title={h.cancel} onPress={() => setUpload(null)} />
      </Card>
    );
  }

  // ---------------------------------------------------------------- overview
  const toSign = records.filter((r) => r.requires_signature && !r.signed_at && r.status === "active");
  const evalTodo = evals.filter((e) => (e.status === "self_review" && !e.self_submitted_at) || e.status === "shared");
  const today = new Date().toLocaleDateString("en-CA");
  return (
    <>
      {result && <Result ok={result.ok} title={result.text} />}
      <Card>
        <Label>{h.toDo}</Label>
        {toSign.length + evalTodo.length === 0 && <Muted>{h.nothingToDo}</Muted>}
        {toSign.map((r) => (
          <View key={r.id} style={styles.item}>
            <Text style={styles.itemTitle}>{r.title}</Text>
            <Tag text={r.category === "discipline" ? h.levels[r.discipline_level ?? ""] ?? h.categories.discipline : h.toSign} tone="warn" />
            <Button
              variant="primary"
              title={r.category === "discipline" ? h.acknowledge : h.readAndSign}
              onPress={() => {
                setResult(null);
                setSigning({ r, name: me ? `${me.first_name} ${me.last_name}` : "", signature: "", comment: "", pad: 0 });
              }}
            />
          </View>
        ))}
        {evalTodo.map((e) => (
          <View key={e.id} style={styles.item}>
            <Text style={styles.itemTitle}>{e.title}</Text>
            <Tag text={e.status === "shared" ? h.toRead : h.selfToFill} tone="warn" />
            <Button variant="primary" title={e.status === "shared" ? h.toRead : h.selfTitle} onPress={() => { setResult(null); setOpenEval({ e, scores: e.self_scores ?? {}, comment: "" }); }} />
          </View>
        ))}
      </Card>

      <MyBalances />

      <Badges />

      <MyInfo />

      <Card>
        <Label>{h.evaluations}</Label>
        {evals.length === 0 && <Muted>{h.noEvaluations}</Muted>}
        {evals
          .filter((e) => !evalTodo.includes(e))
          .map((e) => (
            <Pressable key={e.id} style={styles.item} accessibilityRole="button" onPress={() => setOpenEval({ e, scores: e.self_scores ?? {}, comment: "" })}>
              <Text style={styles.itemTitle}>{e.title}</Text>
              <Muted small>
                {e.status === "self_review" ? h.selfSent : e.acknowledged_at ? h.read(fmtDate(e.acknowledged_at, lang)) : ""}
                {e.average != null ? ` · ${h.average(Number(e.average).toFixed(1))}` : ""}
              </Muted>
            </Pressable>
          ))}
      </Card>

      <Card>
        <Label>{h.myDocuments}</Label>
        {records.filter((r) => !toSign.includes(r)).length === 0 && <Muted>{h.noDocuments}</Muted>}
        {records
          .filter((r) => !toSign.includes(r))
          .map((r) => {
            const expired = r.expires_on && r.expires_on < today;
            return (
              <View key={r.id} style={styles.item}>
                <Text style={styles.itemTitle}>{r.title}</Text>
                <View style={styles.row}>
                  <Muted small>{r.category === "discipline" ? (h.levels[r.discipline_level ?? ""] ?? "") : h.categories[r.category]}</Muted>
                  {r.status === "pending_review" && <Tag text={h.pending} tone="accent" />}
                  {r.status === "rejected" && <Tag text={h.refused} tone="error" />}
                  {r.signed_at && <Tag text={h.signed(fmtDate(r.signed_at, lang))} tone="ok" />}
                  {r.expires_on && <Tag text={expired ? h.expired(fmtDate(r.expires_on, lang)) : h.expires(fmtDate(r.expires_on, lang))} tone={expired ? "error" : "ink"} />}
                </View>
                {r.review_note ? <Muted small>{r.review_note}</Muted> : null}
                {r.storage_path ? <Button variant="ghost" title={h.openFile} onPress={() => openFile(r.storage_path!)} /> : null}
              </View>
            );
          })}
        <Button title={h.addDocument} onPress={() => { setResult(null); setUpload({ category: "licence", title: "", expires: null, uri: null, mime: null }); }} />
      </Card>
    </>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 17, fontWeight: "700", color: colors.ink },
  body: { fontSize: 15, color: colors.ink, lineHeight: 21 },
  sub: { fontSize: 13, fontWeight: "700", color: colors.muted },
  average: { fontSize: 20, fontWeight: "700", color: colors.ink },
  input: { borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: space.md, minHeight: 44, fontSize: 15, color: colors.ink, backgroundColor: colors.surface },
  item: { borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: space.sm, gap: 6 },
  itemTitle: { fontSize: 15, fontWeight: "600", color: colors.ink },
  row: { flexDirection: "row", gap: space.sm, alignItems: "center", flexWrap: "wrap" },
  criterion: { borderTopWidth: 1, borderTopColor: colors.line, paddingTop: space.sm, gap: 4 },
  criterionLabel: { fontSize: 15, color: colors.ink },
  stars: { flexDirection: "row", alignItems: "center", gap: 6 },
  star: { fontSize: 30, color: colors.line },
  starOn: { color: "#D99A1E" },
  na: { marginLeft: space.sm, borderWidth: 1, borderColor: colors.line, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 4 },
  naOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  naText: { fontSize: 12, fontWeight: "600", color: colors.ink },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  chip: { borderWidth: 1, borderColor: colors.line, borderRadius: 20, paddingHorizontal: space.md, paddingVertical: 8, minHeight: 40, justifyContent: "center", backgroundColor: colors.surface },
  chipOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 14, color: colors.ink },
});
