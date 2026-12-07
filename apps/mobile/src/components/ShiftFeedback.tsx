import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { useOpsText } from "../opsI18n";
import { supabase } from "../supabase";
import { colors, radius, space } from "../theme";
import { Button, Card, Label, Muted, Result } from "./ui";

const FACES = ["😣", "🙁", "😐", "🙂", "😄"];
const TAGS = ["busy", "understaffed", "late_patients", "equipment", "difficult_patient", "great_team", "learned", "calm"];

/** After punching out: "How was your shift?" — one tap, then optional reasons and a comment. */
export function ShiftFeedback({ refreshKey }: { refreshKey: number }) {
  const t = useOpsText();
  const [pending, setPending] = useState<{ punch_id: string } | null>(null);
  const [mood, setMood] = useState<number | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [comment, setComment] = useState("");
  const [anonymous, setAnonymous] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const load = useCallback(async () => {
    const { data } = await supabase.rpc("my_pending_feedback");
    setPending((data as { punch_id: string } | null) ?? null);
  }, []);
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );
  useEffect(() => {
    if (refreshKey) load();
  }, [refreshKey, load]);

  if (done) return <Result ok title={t.thanks} />;
  if (!pending) return null;

  async function send() {
    if (!pending || mood === null) return;
    setBusy(true);
    const { data } = await supabase.rpc("submit_shift_feedback", { p_punch_id: pending.punch_id, p_mood: mood, p_tags: tags, p_comment: comment, p_anonymous: anonymous });
    setBusy(false);
    if (data?.ok || data?.reason === "already") {
      setDone(true);
      setPending(null);
    }
  }

  return (
    <Card>
      <Label>{t.howWasShift}</Label>
      <View style={styles.faces} accessibilityRole="radiogroup">
        {FACES.map((f, i) => (
          <Pressable
            key={f}
            accessibilityRole="radio"
            accessibilityLabel={t.moods[i]}
            accessibilityState={{ selected: mood === i + 1 }}
            onPress={() => setMood(i + 1)}
            style={[styles.face, mood === i + 1 && styles.faceOn]}
          >
            <Text style={styles.faceText}>{f}</Text>
          </Pressable>
        ))}
      </View>
      {mood !== null && (
        <>
          <Muted small>{t.moods[mood - 1]}</Muted>
          <View style={styles.chips}>
            {TAGS.map((k) => {
              const on = tags.includes(k);
              return (
                <Pressable key={k} accessibilityRole="checkbox" accessibilityState={{ checked: on }} onPress={() => setTags(on ? tags.filter((x) => x !== k) : [...tags, k])} style={[styles.chip, on && styles.chipOn]}>
                  <Text style={[styles.chipText, on && styles.chipTextOn]}>{t.tags[k]}</Text>
                </Pressable>
              );
            })}
          </View>
          <TextInput style={styles.input} value={comment} onChangeText={setComment} placeholder={t.comment} accessibilityLabel={t.comment} multiline maxLength={1000} />
          <View style={styles.row}>
            <Switch value={anonymous} onValueChange={setAnonymous} accessibilityLabel={t.anonymous} />
            <Text style={styles.body}>{t.anonymous}</Text>
          </View>
          {anonymous && <Muted small>{t.anonymousHint}</Muted>}
          <Button variant="primary" title={t.send} busy={busy} onPress={send} />
        </>
      )}
      <Button variant="ghost" title={t.skip} onPress={() => setPending(null)} />
    </Card>
  );
}

const styles = StyleSheet.create({
  faces: { flexDirection: "row", justifyContent: "space-between", gap: space.xs },
  face: { flex: 1, alignItems: "center", paddingVertical: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface, minHeight: 52, justifyContent: "center" },
  faceOn: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  faceText: { fontSize: 28 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  chip: { borderWidth: 1, borderColor: colors.line, borderRadius: 20, paddingHorizontal: space.md, paddingVertical: 8, minHeight: 40, justifyContent: "center", backgroundColor: colors.surface },
  chipOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 14, color: colors.ink },
  chipTextOn: { color: colors.surface },
  input: { borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: space.md, minHeight: 44, fontSize: 15, color: colors.ink, backgroundColor: colors.surface },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm },
  body: { fontSize: 15, color: colors.ink, flexShrink: 1 },
});
