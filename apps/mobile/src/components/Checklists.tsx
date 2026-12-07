import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { fmtTime } from "../format";
import { useSession } from "../session";
import { supabase } from "../supabase";
import { colors, radius, space } from "../theme";
import { Button, Card, Label, Muted, Result, Tag } from "./ui";

const en = {
  title: "Today's checklists",
  done: (who: string, time: string) => `Done by ${who} at ${time}`,
  due: (time: string) => `By ${time}`,
  entries: (n: number) => (n === 0 ? "No entry yet" : `${n} entr${n === 1 ? "y" : "ies"} today`),
  open: "Open",
  newEntry: "New entry",
  close: "Close",
  save: "Save for later",
  finish: "Done",
  yes: "Yes",
  no: "No",
  range: (min?: number | null, max?: number | null) => (min != null && max != null ? `between ${min} and ${max}` : min != null ? `at least ${min}` : `at most ${max}`),
  saved: "Saved.",
  finished: "Checklist done. Thank you!",
  missing: (items: string) => `Still to answer: ${items}`,
  problems: (items: string) => `Your managers were alerted: ${items}`,
  invalid: "Check the numbers.",
  optional: "optional",
};
const fr: typeof en = {
  title: "Listes du jour",
  done: (who, time) => `Faite par ${who} à ${time}`,
  due: (time) => `Avant ${time}`,
  entries: (n) => (n === 0 ? "Aucune entrée" : `${n} entrée${n > 1 ? "s" : ""} aujourd'hui`),
  open: "Ouvrir",
  newEntry: "Nouvelle entrée",
  close: "Fermer",
  save: "Enregistrer pour plus tard",
  finish: "Terminé",
  yes: "Oui",
  no: "Non",
  range: (min, max) => (min != null && max != null ? `entre ${min} et ${max}` : min != null ? `au moins ${min}` : `au plus ${max}`),
  saved: "Enregistré.",
  finished: "Liste terminée. Merci!",
  missing: (items) => `Reste à répondre : ${items}`,
  problems: (items) => `Vos gestionnaires ont été avertis : ${items}`,
  invalid: "Vérifiez les nombres.",
  optional: "facultatif",
};

interface Item {
  id: string;
  label: string;
  type: "check" | "yesno" | "number" | "text";
  unit?: string;
  min?: number | null;
  max?: number | null;
  required?: boolean;
}
interface Run {
  id: string;
  seq: number;
  answers: Record<string, { v: string; by: string; at: string }>;
  flagged: boolean;
  completed_at: string | null;
  completed_by: string | null;
}
interface List {
  id: string;
  name: string;
  kind: string;
  due_time: string | null;
  repeatable: boolean;
  items: Item[];
  runs: Run[];
}

/** Checklists of the day at a clinic: open one, answer item by item, finish. */
export function Checklists({ locationId }: { locationId: string | undefined }) {
  const { lang } = useSession();
  const t = lang === "fr" ? fr : en;
  const [lists, setLists] = useState<List[]>([]);
  const [open, setOpen] = useState<{ list: List; runId: string | null; values: Record<string, string> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    if (!locationId) return;
    const { data } = await supabase.rpc("my_task_lists", { p_location_id: locationId });
    setLists((data as List[]) ?? []);
  }, [locationId]);
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  if (!lists.length) return null;

  function start(list: List, run: Run | null) {
    setResult(null);
    const values: Record<string, string> = {};
    for (const [k, a] of Object.entries(run?.answers ?? {})) values[k] = a.v;
    setOpen({ list, runId: run?.id ?? null, values });
  }

  async function save(complete: boolean) {
    if (!open) return;
    setBusy(true);
    const answers: Record<string, string> = {};
    for (const it of open.list.items) answers[it.id] = open.values[it.id] ?? (it.type === "check" ? "false" : "");
    const { data, error } = await supabase.rpc("save_task_run", { p_list_id: open.list.id, p_run_id: open.runId, p_answers: answers, p_complete: complete });
    setBusy(false);
    if (error || !data?.ok) {
      const reason = data?.reason;
      setResult({ ok: false, text: reason === "missing" ? t.missing((data.items as string[]).join(", ")) : reason === "invalid" ? t.invalid : (error?.message ?? String(reason)) });
      return;
    }
    const problems = (data.problems as string[]) ?? [];
    setResult({ ok: problems.length === 0, text: problems.length ? t.problems(problems.join(", ")) : complete ? t.finished : t.saved });
    if (complete) setOpen(null);
    else setOpen({ ...open, runId: data.run.id });
    load();
  }

  const set = (id: string, v: string) => open && setOpen({ ...open, values: { ...open.values, [id]: v } });

  return (
    <Card>
      <Label>{t.title}</Label>
      {result && <Result ok={result.ok} title={result.text} />}
      {lists.map((l) => {
        const done = l.runs.find((r) => r.completed_at);
        const draft = l.runs.find((r) => !r.completed_at);
        const isOpen = open?.list.id === l.id;
        return (
          <View key={l.id} style={styles.list}>
            <View style={styles.row}>
              <View style={styles.grow}>
                <Text style={styles.name}>{l.name}</Text>
                <Muted small>
                  {l.repeatable ? t.entries(l.runs.length) : done ? t.done(done.completed_by ?? "", fmtTime(done.completed_at!)) : l.due_time ? t.due(l.due_time.slice(0, 5)) : ""}
                </Muted>
              </View>
              {done && !l.repeatable && <Tag text="✓" tone="ok" />}
              {l.runs.some((r) => r.flagged) && <Tag text="!" tone="error" />}
            </View>
            {!isOpen && (l.repeatable || !done) && (
              <Button title={l.repeatable ? t.newEntry : t.open} variant={l.repeatable || draft ? "secondary" : "primary"} onPress={() => start(l, l.repeatable ? null : (draft ?? null))} />
            )}
            {isOpen && open && (
              <View style={styles.form}>
                {l.items.map((it) => {
                  const v = open.values[it.id] ?? "";
                  const prev = l.runs.find((r) => r.id === open.runId)?.answers[it.id];
                  return (
                    <View key={it.id} style={styles.item}>
                      {it.type === "check" ? (
                        <Pressable
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: v === "true" }}
                          onPress={() => set(it.id, v === "true" ? "false" : "true")}
                          style={styles.checkRow}
                        >
                          <View style={[styles.box, v === "true" && styles.boxOn]}>{v === "true" && <Text style={styles.tick}>✓</Text>}</View>
                          <Text style={styles.itemLabel}>{it.label}</Text>
                        </Pressable>
                      ) : (
                        <>
                          <Text style={styles.itemLabel}>
                            {it.label}
                            {it.required === false ? ` (${t.optional})` : ""}
                          </Text>
                          {it.type === "yesno" ? (
                            <View style={styles.row}>
                              {(["yes", "no"] as const).map((x) => (
                                <Pressable key={x} accessibilityRole="radio" accessibilityState={{ selected: v === x }} onPress={() => set(it.id, x)} style={[styles.chip, v === x && styles.chipOn]}>
                                  <Text style={[styles.chipText, v === x && styles.chipTextOn]}>{t[x]}</Text>
                                </Pressable>
                              ))}
                            </View>
                          ) : (
                            <View style={styles.row}>
                              <TextInput
                                style={[styles.input, it.type === "number" && styles.numInput]}
                                value={v}
                                onChangeText={(x) => set(it.id, x)}
                                keyboardType={it.type === "number" ? "decimal-pad" : "default"}
                                accessibilityLabel={it.label}
                                multiline={it.type === "text"}
                                maxLength={1000}
                              />
                              {it.unit ? <Text style={styles.itemLabel}>{it.unit}</Text> : null}
                              {it.type === "number" && (it.min != null || it.max != null) ? <Muted small>{t.range(it.min, it.max)}</Muted> : null}
                            </View>
                          )}
                        </>
                      )}
                      {prev ? <Muted small>{`✓ ${fmtTime(prev.at)}`}</Muted> : null}
                    </View>
                  );
                })}
                <Button variant="primary" title={t.finish} busy={busy} onPress={() => save(true)} />
                {!l.repeatable && <Button title={t.save} busy={busy} onPress={() => save(false)} />}
                <Button variant="ghost" title={t.close} onPress={() => setOpen(null)} />
              </View>
            )}
          </View>
        );
      })}
    </Card>
  );
}

const styles = StyleSheet.create({
  list: { borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: space.sm, gap: space.sm },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" },
  grow: { flex: 1 },
  name: { fontSize: 16, fontWeight: "600", color: colors.ink },
  form: { gap: space.sm },
  item: { gap: 6, paddingVertical: 4 },
  itemLabel: { fontSize: 15, color: colors.ink, flexShrink: 1 },
  checkRow: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 },
  box: { width: 26, height: 26, borderRadius: 6, borderWidth: 2, borderColor: colors.line, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface },
  boxOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  tick: { color: colors.accentInk, fontWeight: "700" },
  chip: { borderWidth: 1, borderColor: colors.line, borderRadius: 20, paddingHorizontal: space.lg, paddingVertical: 8, minHeight: 40, justifyContent: "center", backgroundColor: colors.surface },
  chipOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 15, color: colors.ink },
  chipTextOn: { color: colors.surface },
  input: { flex: 1, borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: space.md, minHeight: 44, fontSize: 15, color: colors.ink, backgroundColor: colors.surface },
  numInput: { flex: 0, width: 110 },
});
