import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { fmtDay } from "../format";
import { useOpsText } from "../opsI18n";
import { useMyClinics, useSession } from "../session";
import { supabase } from "../supabase";
import { colors, radius, space } from "../theme";
import { Button, Card, Label, Muted, Result, Segmented, Tag } from "./ui";

interface HelpRequest {
  id: string;
  location_id: string;
  category: string;
  title: string;
  body: string | null;
  urgency: string;
  status: "open" | "in_progress" | "done" | "cancelled";
  created_at: string;
}
interface Comment {
  id: string;
  request_id: string;
  person_id: string | null;
  body: string;
  created_at: string;
}

const CATS = ["equipment", "supplies", "orthotics", "it", "facility", "hr", "other"];

/** Requests to the office: broken equipment, supplies, orthotic material, IT, building, HR. */
export function OfficeRequests() {
  const t = useOpsText();
  const { lang, me } = useSession();
  const clinics = useMyClinics();
  const [list, setList] = useState<HelpRequest[]>([]);
  const [comments, setComments] = useState<Comment[]>([]);
  const [form, setForm] = useState<{ clinicId: string; category: string; title: string; body: string; urgency: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    if (!me) return;
    const r = await supabase.from("help_requests").select("*").eq("person_id", me.id).order("created_at", { ascending: false }).limit(20);
    // open ones, and closed ones from the last 2 weeks
    const cutoff = Date.now() - 14 * 86_400_000;
    const rows = ((r.data as HelpRequest[]) ?? []).filter((x) => x.status === "open" || x.status === "in_progress" || Date.parse(x.created_at) > cutoff);
    setList(rows);
    if (rows.length) {
      const c = await supabase.from("help_comments").select("*").in("request_id", rows.map((x) => x.id)).order("created_at");
      setComments((c.data as Comment[]) ?? []);
    }
  }, [me]);
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  async function send() {
    if (!form || !form.title.trim()) return;
    setBusy(true);
    const { data, error } = await supabase.rpc("create_help_request", {
      p_location_id: form.clinicId,
      p_category: form.category,
      p_title: form.title,
      p_body: form.body,
      p_urgency: form.urgency,
    });
    setBusy(false);
    if (error || !data?.ok) return setResult({ ok: false, text: error?.message ?? String(data?.reason) });
    setForm(null);
    setResult({ ok: true, text: t.sent });
    load();
  }

  async function comment(id: string) {
    if (!reply.trim()) return;
    setBusy(true);
    await supabase.rpc("comment_help_request", { p_id: id, p_body: reply });
    setBusy(false);
    setReply("");
    load();
  }

  async function cancel(id: string) {
    await supabase.rpc("update_help_request", { p_id: id, p_status: "cancelled", p_assign_to_me: false });
    load();
  }

  const active = list;
  return (
    <Card>
      <Label>{t.office}</Label>
      {result && <Result ok={result.ok} title={result.text} />}
      {!form && (
        <Button
          title={t.newRequest}
          onPress={() => {
            setResult(null);
            setForm({ clinicId: clinics[0]?.id ?? "", category: "equipment", title: "", body: "", urgency: "normal" });
          }}
        />
      )}
      {form && (
        <View style={styles.form}>
          {clinics.length > 1 && <Segmented options={clinics.map((c) => ({ value: c.id, label: c.name }))} value={form.clinicId} onChange={(v) => setForm({ ...form, clinicId: v })} />}
          <Text style={styles.sub}>{t.category}</Text>
          <View style={styles.chips}>
            {CATS.map((k) => (
              <Pressable key={k} accessibilityRole="radio" accessibilityState={{ selected: form.category === k }} onPress={() => setForm({ ...form, category: k })} style={[styles.chip, form.category === k && styles.chipOn]}>
                <Text style={[styles.chipText, form.category === k && styles.chipTextOn]}>{t.categories[k]}</Text>
              </Pressable>
            ))}
          </View>
          {form.category === "hr" && <Muted small>{t.hrNote}</Muted>}
          <TextInput style={styles.input} value={form.title} onChangeText={(v) => setForm({ ...form, title: v })} placeholder={t.title} accessibilityLabel={t.title} maxLength={160} />
          <TextInput style={[styles.input, styles.multi]} value={form.body} onChangeText={(v) => setForm({ ...form, body: v })} placeholder={t.details} accessibilityLabel={t.details} multiline maxLength={4000} />
          <Text style={styles.sub}>{t.urgency}</Text>
          <Segmented options={["low", "normal", "high"].map((k) => ({ value: k, label: t.urgencies[k] }))} value={form.urgency} onChange={(v) => setForm({ ...form, urgency: v })} />
          <Button variant="primary" title={t.sendRequest} busy={busy} disabled={!form.title.trim()} onPress={send} />
          <Button variant="ghost" title={t.close} onPress={() => setForm(null)} />
        </View>
      )}
      {active.length === 0 && !form && <Muted>{t.noRequests}</Muted>}
      {active.map((r) => {
        const mine = comments.filter((c) => c.request_id === r.id);
        return (
          <View key={r.id} style={styles.item}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: open === r.id }} onPress={() => setOpen(open === r.id ? null : r.id)} style={styles.row}>
              <View style={styles.grow}>
                <Text style={styles.itemTitle}>{r.title}</Text>
                <Muted small>
                  {t.categories[r.category]} · {fmtDay(r.created_at, lang, undefined, false)}
                  {mine.length ? ` · 💬 ${mine.length}` : ""}
                </Muted>
              </View>
              <Tag text={t.statuses[r.status]} tone={r.status === "done" ? "ok" : r.status === "cancelled" ? "ink" : r.status === "in_progress" ? "accent" : "warn"} />
            </Pressable>
            {open === r.id && (
              <View style={styles.form}>
                {r.body ? <Text style={styles.body}>{r.body}</Text> : null}
                {mine.map((c) => (
                  <View key={c.id} style={[styles.bubble, c.person_id === me?.id && styles.bubbleMine]}>
                    <Text style={styles.body}>{c.body}</Text>
                    <Muted small>{fmtDay(c.created_at, lang, undefined, false)}</Muted>
                  </View>
                ))}
                {(r.status === "open" || r.status === "in_progress") && (
                  <>
                    <TextInput style={styles.input} value={reply} onChangeText={setReply} placeholder={t.addComment} accessibilityLabel={t.addComment} maxLength={2000} />
                    <Button title={t.addComment} busy={busy} disabled={!reply.trim()} onPress={() => comment(r.id)} />
                    <Button variant="ghost" title={t.cancelRequest} onPress={() => cancel(r.id)} />
                  </>
                )}
              </View>
            )}
          </View>
        );
      })}
    </Card>
  );
}

const styles = StyleSheet.create({
  form: { gap: space.sm },
  sub: { fontSize: 13, fontWeight: "700", color: colors.muted },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  chip: { borderWidth: 1, borderColor: colors.line, borderRadius: 20, paddingHorizontal: space.md, paddingVertical: 8, minHeight: 40, justifyContent: "center", backgroundColor: colors.surface },
  chipOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 14, color: colors.ink },
  chipTextOn: { color: colors.surface },
  input: { borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: space.md, minHeight: 44, fontSize: 15, color: colors.ink, backgroundColor: colors.surface },
  multi: { minHeight: 80, textAlignVertical: "top" },
  item: { borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: space.sm, gap: space.sm },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm },
  grow: { flex: 1 },
  itemTitle: { fontSize: 15, fontWeight: "600", color: colors.ink },
  body: { fontSize: 15, color: colors.ink, lineHeight: 21 },
  bubble: { backgroundColor: colors.bg, borderRadius: radius.md, padding: space.sm, gap: 2, marginRight: space.xl },
  bubbleMine: { backgroundColor: colors.accentSoft, marginRight: 0, marginLeft: space.xl },
});
