import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useHrText } from "../hrI18n";
import { supabase } from "../supabase";
import { colors, radius, space } from "../theme";
import { Button, Card, Label, Muted, Result, Segmented, Tag } from "./ui";

interface DraftQuestion {
  id: string;
  type: "single" | "multi" | "truefalse";
  question: string;
  choices: string[];
  right: number[];
  explanation: string;
}
interface Authored {
  id: string;
  title: string;
  description: string | null;
  quiz: { id: string; type?: DraftQuestion["type"]; question: string; choices: string[]; answer?: number | null; answers?: number[] | null; explanation?: string | null }[];
  review_status: "pending" | "published" | "rejected";
  review_note: string | null;
}

const newId = () => Math.random().toString(36).slice(2, 10);
const blankQuestion = (): DraftQuestion => ({ id: newId(), type: "single", question: "", choices: ["", ""], right: [], explanation: "" });

/** Employees write a quiz for their clinic; a manager approves it before others see it. */
export function QuizAuthor({ onClose }: { onClose: () => void }) {
  const h = useHrText();
  const tf = h.trueFalse;
  const [mine, setMine] = useState<Authored[]>([]);
  const [draft, setDraft] = useState<{ id: string | null; title: string; description: string; questions: DraftQuestion[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const { data } = await supabase.rpc("my_authored_quizzes");
    setMine((data as Authored[]) ?? []);
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const setQ = (i: number, patch: Partial<DraftQuestion>) => draft && setDraft({ ...draft, questions: draft.questions.map((q, j) => (j === i ? { ...q, ...patch } : q)) });

  async function send() {
    if (!draft) return;
    setBusy(true);
    setResult(null);
    const questions = draft.questions.map((q) => {
      const choices = q.choices.map((c) => c.trim());
      return {
        id: q.id,
        type: q.type,
        question: q.question.trim(),
        choices: choices.filter(Boolean),
        answer: q.type === "multi" ? null : q.right[0] ?? null,
        answers: q.type === "multi" ? q.right : null,
        explanation: q.explanation.trim() || null,
      };
    });
    const { data, error } = await supabase.rpc("save_my_quiz", { p_id: draft.id, p_title: draft.title, p_description: draft.description || null, p_questions: questions });
    setBusy(false);
    if (error || !data?.ok) return setResult({ ok: false, text: error?.message ?? h.quizErrors[data?.reason] ?? "error" });
    setDraft(null);
    setResult({ ok: true, text: h.quizSent });
    load();
  }

  if (draft) {
    return (
      <Card>
        <Label>{h.writeQuiz}</Label>
        <Muted small>{h.writeQuizHint}</Muted>
        {result && <Result ok={result.ok} title={result.text} />}
        <TextInput style={styles.input} value={draft.title} onChangeText={(v) => setDraft({ ...draft, title: v })} placeholder={h.quizTitle} accessibilityLabel={h.quizTitle} maxLength={150} />
        <TextInput style={styles.input} value={draft.description} onChangeText={(v) => setDraft({ ...draft, description: v })} placeholder={h.description} accessibilityLabel={h.description} />
        {draft.questions.map((q, i) => (
          <View key={q.id} style={styles.question}>
            <Text style={styles.qNum}>
              {h.question} {i + 1}
            </Text>
            <Segmented
              options={[
                { value: "single", label: h.pickOne },
                { value: "multi", label: h.pickSeveral },
                { value: "truefalse", label: h.trueFalseType },
              ]}
              value={q.type}
              onChange={(v) => setQ(i, v === "truefalse" ? { type: v, choices: [...tf], right: [] } : { type: v as DraftQuestion["type"], right: [], choices: q.type === "truefalse" ? ["", ""] : q.choices })}
            />
            <TextInput style={styles.input} value={q.question} onChangeText={(v) => setQ(i, { question: v })} placeholder={h.question} accessibilityLabel={`${h.question} ${i + 1}`} multiline maxLength={300} />
            <Muted small>{h.markRight}</Muted>
            {q.choices.map((c, ci) => {
              const on = q.right.includes(ci);
              return (
                <View key={ci} style={styles.choiceRow}>
                  <Pressable
                    accessibilityRole={q.type === "multi" ? "checkbox" : "radio"}
                    accessibilityState={q.type === "multi" ? { checked: on } : { selected: on }}
                    accessibilityLabel={h.choice(ci + 1)}
                    onPress={() => setQ(i, { right: q.type === "multi" ? (on ? q.right.filter((x) => x !== ci) : [...q.right, ci]) : [ci] })}
                    style={[styles.mark, on && styles.markOn]}
                  >
                    <Text style={[styles.markText, on && { color: colors.surface }]}>{on ? "✓" : ci + 1}</Text>
                  </Pressable>
                  {q.type === "truefalse" ? (
                    <Text style={styles.choiceText}>{c}</Text>
                  ) : (
                    <TextInput
                      style={[styles.input, { flex: 1 }]}
                      value={c}
                      onChangeText={(v) => setQ(i, { choices: q.choices.map((x, k) => (k === ci ? v : x)) })}
                      placeholder={h.choice(ci + 1)}
                      accessibilityLabel={h.choice(ci + 1)}
                    />
                  )}
                </View>
              );
            })}
            {q.type !== "truefalse" && q.choices.length < 6 && <Button variant="ghost" title={h.addChoice} onPress={() => setQ(i, { choices: [...q.choices, ""] })} />}
            <TextInput style={styles.input} value={q.explanation} onChangeText={(v) => setQ(i, { explanation: v })} placeholder={h.explanation} accessibilityLabel={h.explanation} maxLength={500} />
            {draft.questions.length > 1 && <Button variant="ghost" title={h.removeQuestion} onPress={() => setDraft({ ...draft, questions: draft.questions.filter((_, j) => j !== i) })} />}
          </View>
        ))}
        <Button title={h.addQuestion} onPress={() => setDraft({ ...draft, questions: [...draft.questions, blankQuestion()] })} />
        <Button variant="primary" title={h.sendForApproval} busy={busy} onPress={send} />
        <Button variant="ghost" title={h.cancel} onPress={() => setDraft(null)} />
      </Card>
    );
  }

  return (
    <Card>
      <Label>{h.myQuizzes}</Label>
      {result && <Result ok={result.ok} title={result.text} />}
      <Muted small>{h.writeQuizHint}</Muted>
      {mine.map((m) => (
        <View key={m.id} style={styles.item}>
          <Text style={styles.itemTitle}>{m.title}</Text>
          <Tag text={h.reviewStatus[m.review_status]} tone={m.review_status === "published" ? "ok" : m.review_status === "rejected" ? "warn" : "accent"} />
          {m.review_note ? <Muted small>{m.review_note}</Muted> : null}
          {m.review_status !== "published" && (
            <Button
              title={h.edit}
              onPress={() =>
                setDraft({
                  id: m.id,
                  title: m.title,
                  description: m.description ?? "",
                  questions: m.quiz.map((q) => ({
                    id: q.id,
                    type: q.type ?? "single",
                    question: q.question,
                    choices: q.choices,
                    right: q.type === "multi" ? (q.answers ?? []) : q.answer != null ? [q.answer] : [],
                    explanation: q.explanation ?? "",
                  })),
                })
              }
            />
          )}
        </View>
      ))}
      <Button variant="primary" title={h.writeQuiz} onPress={() => setDraft({ id: null, title: "", description: "", questions: [blankQuestion()] })} />
      <Button variant="ghost" title={h.back} onPress={onClose} />
    </Card>
  );
}

const styles = StyleSheet.create({
  input: { borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: space.md, minHeight: 44, fontSize: 15, color: colors.ink, backgroundColor: colors.surface },
  question: { borderTopWidth: 1, borderTopColor: colors.line, paddingTop: space.md, gap: space.sm },
  qNum: { fontSize: 13, fontWeight: "700", color: colors.muted },
  choiceRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  choiceText: { fontSize: 15, color: colors.ink },
  mark: { width: 36, height: 36, borderRadius: 18, borderWidth: 1, borderColor: colors.line, alignItems: "center", justifyContent: "center" },
  markOn: { backgroundColor: colors.ok, borderColor: colors.ok },
  markText: { fontSize: 14, fontWeight: "700", color: colors.ink },
  item: { borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: space.sm, gap: 6 },
  itemTitle: { fontSize: 15, fontWeight: "600", color: colors.ink },
});
