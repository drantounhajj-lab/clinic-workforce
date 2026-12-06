import { useCallback, useEffect, useState } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { useHrText } from "../hrI18n";
import { useSession } from "../session";
import { supabase } from "../supabase";
import { colors, radius, space } from "../theme";
import { Button, Card, Label, Muted, Result, Tag } from "./ui";

export interface QuizQuestion {
  id: string;
  type?: "single" | "multi" | "truefalse";
  question: string;
  choices: string[];
  image_path?: string | null;
}
interface Attempt {
  attempt_id: string;
  pass_percent: number;
  questions: QuizQuestion[];
  answered: Record<string, { a: number[]; c: boolean }>;
}
interface Feedback {
  correct: boolean;
  right: number[];
  explanation: string | null;
}

function QuestionImage({ path }: { path: string }) {
  const [uri, setUri] = useState<string | null>(null);
  useEffect(() => {
    supabase.storage
      .from("workforce")
      .createSignedUrl(path, 600)
      .then(({ data }) => setUri(data?.signedUrl ?? null));
  }, [path]);
  return uri ? <Image source={{ uri }} style={styles.image} resizeMode="contain" accessibilityIgnoresInvertColors /> : null;
}

/** One quiz attempt: questions one at a time, marked right away with the explanation, then the score. */
export function QuizRunner({ courseId, title, onClose }: { courseId: string; title: string; onClose: (finished: boolean) => void }) {
  const { lang } = useSession();
  const h = useHrText();
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [index, setIndex] = useState(0);
  const [picked, setPicked] = useState<number[]>([]);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [score, setScore] = useState<{ score: number; passed: boolean; pass_percent: number } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const start = useCallback(async () => {
    setError("");
    setScore(null);
    setFeedback(null);
    setPicked([]);
    const { data, error: err } = await supabase.rpc("start_quiz", { p_course_id: courseId });
    if (err) return setError(err.message);
    if (!data?.ok) {
      if (data?.reason === "wait") {
        const when = new Intl.DateTimeFormat(lang === "fr" ? "fr-CA" : "en-CA", { dateStyle: "medium", timeStyle: "short" }).format(new Date(data.retry_at));
        return setError(h.waitUntil(when));
      }
      return setError(data?.reason === "no_attempts_left" ? h.noAttemptsLeft : (data?.reason ?? "error"));
    }
    const a = data as Attempt;
    setAttempt(a);
    const firstOpen = a.questions.findIndex((q) => !a.answered?.[q.id]);
    setIndex(firstOpen < 0 ? a.questions.length - 1 : firstOpen);
  }, [courseId, h, lang]);

  useEffect(() => {
    start();
  }, [start]);

  if (error) {
    return (
      <Card>
        <Label>{title}</Label>
        <Result ok={false} title={error} />
        <Button variant="ghost" title={h.back} onPress={() => onClose(false)} />
      </Card>
    );
  }
  if (!attempt) return null;

  if (score) {
    return (
      <Card>
        <Label>{title}</Label>
        <Result ok={score.passed} title={score.passed ? h.passed(score.score) : h.failed(score.score, score.pass_percent)} />
        {!score.passed && <Button title={h.retake} onPress={start} />}
        <Button variant="ghost" title={h.back} onPress={() => onClose(true)} />
      </Card>
    );
  }

  const q = attempt.questions[index];
  const type = q.type ?? "single";
  const multi = type === "multi";
  const last = index === attempt.questions.length - 1;
  const already = attempt.answered?.[q.id];

  async function check() {
    setBusy(true);
    const { data, error: err } = await supabase.rpc("answer_quiz", { p_attempt_id: attempt!.attempt_id, p_question_id: q.id, p_answer: picked });
    setBusy(false);
    if (err || !data?.ok) return setError(err?.message ?? data?.reason ?? "error");
    setFeedback({ correct: data.correct, right: data.right ?? [], explanation: data.explanation ?? null });
  }
  async function next() {
    if (!last) {
      setIndex(index + 1);
      setPicked([]);
      setFeedback(null);
      return;
    }
    setBusy(true);
    const { data, error: err } = await supabase.rpc("finish_quiz", { p_attempt_id: attempt!.attempt_id });
    setBusy(false);
    if (err || !data?.ok) return setError(err?.message ?? data?.reason ?? "error");
    setScore({ score: data.score, passed: data.passed, pass_percent: data.pass_percent });
  }

  return (
    <Card>
      <Label>{title}</Label>
      <View style={styles.progress} accessibilityLabel={h.questionOf(index + 1, attempt.questions.length)}>
        <View style={[styles.progressFill, { width: `${Math.round((100 * (index + (feedback || already ? 1 : 0))) / attempt.questions.length)}%` }]} />
      </View>
      <Muted small>
        {h.questionOf(index + 1, attempt.questions.length)} · {multi ? h.pickSeveral : h.pickOne}
      </Muted>
      <Text style={styles.question}>{q.question}</Text>
      {q.image_path ? <QuestionImage path={q.image_path} /> : null}
      {q.choices.map((c, i) => {
        const on = picked.includes(i);
        const isRight = feedback?.right.includes(i);
        const isWrongPick = feedback && on && !isRight;
        return (
          <Pressable
            key={i}
            accessibilityRole={multi ? "checkbox" : "radio"}
            accessibilityState={multi ? { checked: on } : { selected: on }}
            disabled={!!feedback || !!already}
            onPress={() => setPicked(multi ? (on ? picked.filter((x) => x !== i) : [...picked, i]) : [i])}
            style={[styles.option, on && !feedback && styles.optionOn, isRight && styles.optionRight, isWrongPick && styles.optionWrong]}
          >
            <Text style={[styles.optionText, on && !feedback && { color: colors.surface }]}>
              {c}
              {isRight ? " ✓" : ""}
            </Text>
          </Pressable>
        );
      })}
      {feedback && (
        <View style={[styles.feedback, { borderLeftColor: feedback.correct ? colors.ok : colors.warn }]}>
          <Tag text={feedback.correct ? h.right : h.wrong} tone={feedback.correct ? "ok" : "warn"} />
          {feedback.explanation ? (
            <Text style={styles.why}>
              {h.why2} : {feedback.explanation}
            </Text>
          ) : null}
        </View>
      )}
      {feedback || already ? (
        <Button variant="primary" title={last ? h.finish : h.nextQuestion} busy={busy} onPress={next} />
      ) : (
        <Button variant="primary" title={h.check} busy={busy} disabled={picked.length === 0} onPress={check} />
      )}
      <Button variant="ghost" title={h.back} onPress={() => onClose(false)} />
    </Card>
  );
}

const styles = StyleSheet.create({
  progress: { height: 4, backgroundColor: colors.bg, borderRadius: 2, overflow: "hidden" },
  progressFill: { height: 4, backgroundColor: colors.accent },
  question: { fontSize: 17, fontWeight: "600", color: colors.ink, lineHeight: 23 },
  image: { width: "100%", height: 200, borderRadius: radius.md, backgroundColor: colors.bg },
  option: { borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: space.md, minHeight: 48, justifyContent: "center", backgroundColor: colors.surface },
  optionOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  optionRight: { backgroundColor: colors.okSoft, borderColor: colors.ok },
  optionWrong: { backgroundColor: colors.warnSoft, borderColor: colors.warn },
  optionText: { fontSize: 15, color: colors.ink },
  feedback: { borderLeftWidth: 4, paddingLeft: space.md, gap: 6 },
  why: { fontSize: 14, color: colors.ink, lineHeight: 20 },
});
