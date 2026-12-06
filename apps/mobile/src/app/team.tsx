import { useFocusEffect } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import { useCallback, useState } from "react";
import { Linking, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { DateTimeField } from "../components/DateTimeField";
import { MyFile } from "../components/MyFile";
import { QuizAuthor } from "../components/QuizAuthor";
import { QuizRunner } from "../components/QuizRunner";
import { requestHrRefresh } from "../hrBadge";
import { useHrText } from "../hrI18n";
import { Button, Card, Label, Muted, Result, Segmented, Tag } from "../components/ui";
import { fmtDay } from "../format";
import { useMyClinics, useSession } from "../session";
import { supabase } from "../supabase";
import { colors, radius, space } from "../theme";

// ---------------------------------------------------------------- types

interface MyDocument {
  id: string;
  title: string;
  category: string;
  description: string | null;
  version: number;
  file_name: string;
  updated_at: string;
  opened_at: string | null;
  opened_latest: boolean;
}
interface Field {
  id: string;
  type: "text" | "number" | "yesno" | "choice" | "date" | "photo" | "check" | "rating";
  label: string;
  required?: boolean;
  options?: string[];
}
interface FormTemplate {
  id: string;
  title: string;
  description: string | null;
  fields: Field[];
  location_ids: string[] | null;
}
interface MySurvey {
  id: string;
  title: string;
  description: string | null;
  questions: Field[];
  anonymous: boolean;
  closes_at: string | null;
  answered: boolean;
}
interface Lesson {
  id: string;
  title: string;
  kind: "text" | "link" | "file";
  body?: string;
  url?: string;
  path?: string;
  file_name?: string;
}
interface MyCourse {
  id: string;
  kind: "course" | "quiz";
  title: string;
  description: string | null;
  pass_percent: number;
  lessons: Lesson[];
  quiz: { id: string; question: string; choices: string[] }[];
  due_date: string | null;
  completed_lessons: string[];
  attempts: number;
  best_score: number | null;
  passed_at: string | null;
  assigned: boolean;
  question_count: number;
  max_attempts: number | null;
  due_again: boolean;
  in_progress: boolean;
  author: string | null;
}

type Section = "file" | "documents" | "training" | "surveys";
type Answers = Record<string, unknown>;

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// ---------------------------------------------------------------- questions (forms and surveys)

function Questions({ fields, answers, onChange, onPhoto }: { fields: Field[]; answers: Answers; onChange: (a: Answers) => void; onPhoto?: (fieldId: string) => void }) {
  const { t, lang } = useSession();
  const set = (id: string, v: unknown) => onChange({ ...answers, [id]: v });
  return (
    <>
      {fields.map((f) => (
        <View key={f.id} style={styles.question}>
          <Text style={styles.qLabel}>
            {f.label}
            {f.required ? " *" : ""}
          </Text>
          {(f.type === "text" || f.type === "number") && (
            <TextInput
              style={styles.input}
              value={answers[f.id] == null ? "" : String(answers[f.id])}
              keyboardType={f.type === "number" ? "decimal-pad" : "default"}
              multiline={f.type === "text"}
              maxLength={2000}
              accessibilityLabel={f.label}
              onChangeText={(v) => set(f.id, f.type === "number" ? (v.trim() === "" ? null : Number(v.replace(",", "."))) : v)}
            />
          )}
          {f.type === "yesno" && (
            <Segmented
              options={[
                { value: "yes", label: t.yes },
                { value: "no", label: t.no },
              ]}
              value={answers[f.id] === true ? "yes" : answers[f.id] === false ? "no" : ""}
              onChange={(v) => set(f.id, v === "yes")}
            />
          )}
          {f.type === "check" && (
            <View style={styles.switchRow}>
              <Text style={styles.small}>{t.done}</Text>
              <Switch value={answers[f.id] === true} onValueChange={(v) => set(f.id, v)} accessibilityLabel={f.label} />
            </View>
          )}
          {f.type === "choice" && (
            <View style={styles.chips}>
              {(f.options ?? []).map((o) => (
                <Pressable key={o} accessibilityRole="radio" accessibilityState={{ selected: answers[f.id] === o }} onPress={() => set(f.id, o)} style={[styles.chip, answers[f.id] === o && styles.chipOn]}>
                  <Text style={[styles.chipText, answers[f.id] === o && styles.chipTextOn]}>{o}</Text>
                </Pressable>
              ))}
            </View>
          )}
          {f.type === "rating" && (
            <View style={styles.chips}>
              {[1, 2, 3, 4, 5].map((n) => (
                <Pressable key={n} accessibilityRole="radio" accessibilityLabel={`${n} / 5`} accessibilityState={{ selected: answers[f.id] === n }} onPress={() => set(f.id, n)} style={[styles.chip, answers[f.id] === n && styles.chipOn]}>
                  <Text style={[styles.chipText, answers[f.id] === n && styles.chipTextOn]}>{"★".repeat(n)}</Text>
                </Pressable>
              ))}
            </View>
          )}
          {f.type === "date" && (
            <DateTimeField label={f.label} mode="date" lang={lang} value={typeof answers[f.id] === "string" ? new Date(`${answers[f.id]}T12:00:00`) : new Date()} onChange={(d) => set(f.id, ymd(d))} />
          )}
          {f.type === "photo" && onPhoto && (
            <View style={styles.actions}>
              <Button title={answers[f.id] ? t.photoReplace : t.photoAdd} onPress={() => onPhoto(f.id)} />
              {answers[f.id] ? <Tag text={t.photoAdded} tone="ok" /> : null}
            </View>
          )}
        </View>
      ))}
    </>
  );
}

// ---------------------------------------------------------------- screen

export default function TeamScreen() {
  const { t, lang, me } = useSession();
  const h = useHrText();
  const clinics = useMyClinics();
  const [section, setSection] = useState<Section>("file");
  const [scrollLocked, setScrollLocked] = useState(false);
  const [quiz, setQuiz] = useState<{ id: string; title: string } | null>(null);
  const [authoring, setAuthoring] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [docs, setDocs] = useState<MyDocument[]>([]);
  const [forms, setForms] = useState<FormTemplate[]>([]);
  const [surveys, setSurveys] = useState<MySurvey[]>([]);
  const [courses, setCourses] = useState<MyCourse[]>([]);
  const [openForm, setOpenForm] = useState<{ tpl: FormTemplate; answers: Answers; clinicId: string | null } | null>(null);
  const [openSurvey, setOpenSurvey] = useState<{ s: MySurvey; answers: Answers } | null>(null);
  const [openCourse, setOpenCourse] = useState<{ c: MyCourse; quiz: number[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    if (!me) return;
    const [d, f, s, c] = await Promise.all([
      supabase.rpc("my_documents"),
      supabase.from("form_templates").select("id, title, description, fields, location_ids").eq("active", true).order("title"),
      supabase.rpc("my_surveys"),
      supabase.rpc("my_courses"),
    ]);
    setDocs((d.data as MyDocument[]) ?? []);
    setForms((f.data as FormTemplate[]) ?? []);
    setSurveys((s.data as MySurvey[]) ?? []);
    setCourses((c.data as MyCourse[]) ?? []);
  }, [me]);
  // Fresh data each time the tab is shown (tabs stay mounted).
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const unread = docs.filter((d) => !d.opened_latest).length;
  const openSurveys = surveys.filter((s) => !s.answered).length;
  const toDo = courses.filter((c) => c.assigned && !c.passed_at).length;

  async function openDocument(d: MyDocument) {
    setBusy(d.id);
    setResult(null);
    // Logged first (who, version, when); the file is readable for a few minutes after.
    const { data, error } = await supabase.rpc("open_document", { p_document_id: d.id, p_platform: Platform.OS === "ios" ? "ios" : "android" });
    if (error || !data?.ok) {
      setBusy(null);
      return setResult({ ok: false, text: error?.message ?? t.error });
    }
    const signed = await supabase.storage.from("workforce").createSignedUrl(data.path as string, 600, { download: false });
    setBusy(null);
    if (signed.error || !signed.data) return setResult({ ok: false, text: signed.error?.message ?? t.error });
    await Linking.openURL(signed.data.signedUrl);
    load();
  }

  async function openFile(path: string) {
    const signed = await supabase.storage.from("workforce").createSignedUrl(path, 600);
    if (signed.data) await Linking.openURL(signed.data.signedUrl);
    else setResult({ ok: false, text: signed.error?.message ?? t.error });
  }

  async function addPhoto(fieldId: string) {
    if (!openForm || !me) return;
    const camera = await ImagePicker.requestCameraPermissionsAsync();
    const pick = camera.granted
      ? await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 0.6 })
      : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 0.6 });
    if (pick.canceled || !pick.assets?.[0]) return;
    setBusy(fieldId);
    try {
      const asset = pick.assets[0];
      const body = await (await fetch(asset.uri)).arrayBuffer();
      const path = `${me.account_id}/forms/${me.id}/${Date.now()}-${fieldId}.jpg`;
      const up = await supabase.storage.from("workforce").upload(path, body, { contentType: asset.mimeType ?? "image/jpeg" });
      if (up.error) throw up.error;
      setOpenForm({ ...openForm, answers: { ...openForm.answers, [fieldId]: path } });
    } catch (e) {
      setResult({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function sendForm() {
    if (!openForm) return;
    setBusy("form");
    const { data, error } = await supabase.rpc("submit_form", { p_template_id: openForm.tpl.id, p_location_id: openForm.clinicId, p_answers: openForm.answers });
    setBusy(null);
    if (error || !data?.ok) {
      const field = openForm.tpl.fields.find((f) => f.id === data?.field);
      return setResult({ ok: false, text: error?.message ?? (data?.reason === "missing" && field ? t.answerRequired(field.label) : t.error) });
    }
    setOpenForm(null);
    setResult({ ok: true, text: t.formSent });
  }

  async function sendSurvey() {
    if (!openSurvey) return;
    setBusy("survey");
    const { data, error } = await supabase.rpc("submit_survey", { p_survey_id: openSurvey.s.id, p_answers: openSurvey.answers });
    setBusy(null);
    if (error || !data?.ok) return setResult({ ok: false, text: error?.message ?? t.surveyErrors[data?.reason] ?? t.error });
    setOpenSurvey(null);
    setResult({ ok: true, text: t.surveySent });
    load();
  }

  async function lessonDone(c: MyCourse, l: Lesson) {
    if (l.kind === "link" && l.url) await Linking.openURL(l.url);
    if (l.kind === "file" && l.path) await openFile(l.path);
    await supabase.rpc("complete_lesson", { p_course_id: c.id, p_lesson_id: l.id });
    const fresh = ((await supabase.rpc("my_courses")).data as MyCourse[]) ?? [];
    setCourses(fresh);
    const updated = fresh.find((x) => x.id === c.id);
    if (updated && openCourse) setOpenCourse({ ...openCourse, c: updated });
  }

  return (
    <ScrollView
      scrollEnabled={!scrollLocked}
      contentContainerStyle={styles.page}
      keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} />}
    >
      <Segmented
        options={[
          { value: "file", label: h.fileTab },
          { value: "documents", label: `${h.docsTab}${unread ? ` (${unread})` : ""}` },
          { value: "training", label: `${t.trainingTab}${toDo ? ` (${toDo})` : ""}` },
          { value: "surveys", label: `${t.surveysTab}${openSurveys ? ` (${openSurveys})` : ""}` },
        ]}
        value={section}
        onChange={(v) => {
          setSection(v as Section);
          setResult(null);
          setQuiz(null);
          setAuthoring(false);
          load();
        }}
      />
      {result && <Result ok={result.ok} title={result.text} />}

      {section === "file" && <MyFile onScrollLock={setScrollLocked} onChange={requestHrRefresh} />}

      {section === "documents" && (
        <Card>
          <Label>{t.policiesTitle}</Label>
          {docs.length === 0 && <Muted>{t.noDocuments}</Muted>}
          {docs.map((d) => (
            <View key={d.id} style={styles.item}>
              <Text style={styles.itemTitle}>{d.title}</Text>
              {d.description ? <Text style={styles.small}>{d.description}</Text> : null}
              <View style={styles.actions}>
                {!d.opened_latest ? <Tag text={d.opened_at ? t.updated : t.newTag} tone="warn" /> : <Tag text={t.read} tone="ok" />}
                <Text style={styles.small}>
                  v{d.version} · {fmtDay(d.updated_at, lang)}
                </Text>
              </View>
              <Button title={t.openDocument} busy={busy === d.id} onPress={() => openDocument(d)} />
            </View>
          ))}
        </Card>
      )}

      {section === "documents" &&
        (openForm ? (
          <Card>
            <Label>{openForm.tpl.title}</Label>
            {openForm.tpl.description ? <Muted small>{openForm.tpl.description}</Muted> : null}
            {clinics.length > 1 && (
              <Segmented options={clinics.map((c) => ({ value: c.id, label: c.name }))} value={openForm.clinicId ?? ""} onChange={(v) => setOpenForm({ ...openForm, clinicId: v })} />
            )}
            <Questions fields={openForm.tpl.fields} answers={openForm.answers} onChange={(answers) => setOpenForm({ ...openForm, answers })} onPhoto={addPhoto} />
            <Button variant="primary" title={t.send} busy={busy === "form"} onPress={sendForm} />
            <Button variant="ghost" title={t.cancel} onPress={() => setOpenForm(null)} />
          </Card>
        ) : (
          <Card>
            <Label>{t.formsTitle}</Label>
            {forms.length === 0 && <Muted>{t.noForms}</Muted>}
            {forms.map((f) => (
              <View key={f.id} style={styles.item}>
                <Text style={styles.itemTitle}>{f.title}</Text>
                {f.description ? <Text style={styles.small}>{f.description}</Text> : null}
                <Button
                  title={t.fillIn}
                  onPress={() => {
                    const here = clinics.filter((c) => !f.location_ids?.length || f.location_ids.includes(c.id));
                    setOpenForm({ tpl: f, answers: {}, clinicId: here[0]?.id ?? clinics[0]?.id ?? null });
                    setResult(null);
                  }}
                />
              </View>
            ))}
          </Card>
        ))}

      {section === "training" &&
        (quiz ? (
          <QuizRunner
            courseId={quiz.id}
            title={quiz.title}
            onClose={(finished) => {
              setQuiz(null);
              if (finished) {
                load();
                requestHrRefresh();
              }
            }}
          />
        ) : authoring ? (
          <QuizAuthor onClose={() => setAuthoring(false)} />
        ) : openCourse ? (
          <Card>
            <Label>{openCourse.c.title}</Label>
            {openCourse.c.description ? <Muted small>{openCourse.c.description}</Muted> : null}
            {openCourse.c.lessons.map((l, i) => {
              const done = openCourse.c.completed_lessons.includes(l.id);
              return (
                <View key={l.id} style={styles.item}>
                  <Text style={styles.itemTitle}>
                    {i + 1}. {l.title} {done ? "✓" : ""}
                  </Text>
                  {l.kind === "text" && l.body ? <Text style={styles.body}>{l.body}</Text> : null}
                  {!(l.kind === "text" && done) && <Button title={l.kind === "text" ? t.markRead : t.openLesson} onPress={() => lessonDone(openCourse.c, l)} />}
                </View>
              );
            })}
            {openCourse.c.quiz.length > 0 && (
              <>
                <Label>{t.quizTitle(openCourse.c.pass_percent)}</Label>
                {openCourse.c.passed_at ? <Tag text={`${t.passed} · ${openCourse.c.best_score} %`} tone="ok" /> : null}
                <Button
                  variant="primary"
                  title={openCourse.c.in_progress ? h.resume : openCourse.c.attempts > 0 ? h.retake : h.startQuiz}
                  onPress={() => {
                    setQuiz({ id: openCourse.c.id, title: openCourse.c.title });
                    setOpenCourse(null);
                  }}
                />
              </>
            )}
            <Button variant="ghost" title={t.back} onPress={() => setOpenCourse(null)} />
          </Card>
        ) : (
          <>
            <Card>
              <Label>{t.trainingTitle}</Label>
              {courses.length === 0 && <Muted>{t.noCourses}</Muted>}
              {courses.map((c) => {
                const left = c.max_attempts != null && !c.passed_at ? Math.max(0, c.max_attempts - c.attempts) : null;
                return (
                  <View key={c.id} style={styles.item}>
                    <Text style={styles.itemTitle}>{c.title}</Text>
                    {c.author ? <Text style={styles.small}>{h.byAuthor(c.author)}</Text> : null}
                    <View style={styles.actions}>
                      {c.due_again ? (
                        <Tag text={h.dueAgain} tone="warn" />
                      ) : c.passed_at ? (
                        <Tag text={t.passed} tone="ok" />
                      ) : c.due_date ? (
                        <Tag text={t.dueBy(fmtDay(`${c.due_date}T12:00:00Z`, lang))} tone="warn" />
                      ) : !c.assigned ? (
                        <Tag text={h.optional} tone="ink" />
                      ) : null}
                      <Text style={styles.small}>
                        {c.kind === "course" && c.lessons.length > 0 ? `${c.completed_lessons.length}/${c.lessons.length} ${t.lessonsLower}` : h.questions(c.question_count)}
                        {c.best_score != null ? ` · ${c.best_score} %` : ""}
                        {left != null ? ` · ${h.attemptsLeft(left)}` : ""}
                      </Text>
                    </View>
                    {c.kind === "quiz" || c.lessons.length === 0 ? (
                      <Button
                        title={c.in_progress ? h.resume : c.due_again || c.passed_at ? h.redo : c.attempts > 0 ? h.retake : h.startQuiz}
                        disabled={left === 0}
                        onPress={() => {
                          setResult(null);
                          setQuiz({ id: c.id, title: c.title });
                        }}
                      />
                    ) : (
                      <Button title={c.passed_at ? t.review : t.start} onPress={() => setOpenCourse({ c, quiz: [] })} />
                    )}
                  </View>
                );
              })}
            </Card>
            <Card>
              <Label>{h.myQuizzes}</Label>
              <Muted small>{h.writeQuizHint}</Muted>
              <Button title={h.writeQuiz} onPress={() => setAuthoring(true)} />
            </Card>
          </>
        ))}

      {section === "surveys" &&
        (openSurvey ? (
          <Card>
            <Label>{openSurvey.s.title}</Label>
            {openSurvey.s.description ? <Muted small>{openSurvey.s.description}</Muted> : null}
            {openSurvey.s.anonymous && <Tag text={t.anonymousTag} tone="ok" />}
            <Questions fields={openSurvey.s.questions} answers={openSurvey.answers} onChange={(answers) => setOpenSurvey({ ...openSurvey, answers })} />
            <Button variant="primary" title={t.send} busy={busy === "survey"} onPress={sendSurvey} />
            <Button variant="ghost" title={t.cancel} onPress={() => setOpenSurvey(null)} />
          </Card>
        ) : (
          <Card>
            <Label>{t.surveysTitle}</Label>
            {surveys.length === 0 && <Muted>{t.noSurveys}</Muted>}
            {surveys.map((s) => (
              <View key={s.id} style={styles.item}>
                <Text style={styles.itemTitle}>{s.title}</Text>
                <View style={styles.actions}>
                  {s.answered ? <Tag text={t.answered} tone="ok" /> : <Tag text={t.newTag} tone="warn" />}
                  {s.anonymous && <Text style={styles.small}>{t.anonymousTag}</Text>}
                  {s.closes_at ? <Text style={styles.small}>{t.closesOn(fmtDay(s.closes_at, lang))}</Text> : null}
                </View>
                {!s.answered && <Button title={t.answer} onPress={() => setOpenSurvey({ s, answers: {} })} />}
              </View>
            ))}
          </Card>
        ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.md, gap: space.md, paddingBottom: space.xl * 2 },
  item: { borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: space.sm, gap: 6 },
  itemTitle: { fontSize: 15, fontWeight: "600", color: colors.ink },
  body: { fontSize: 15, color: colors.ink, lineHeight: 21 },
  small: { fontSize: 12, color: colors.muted },
  actions: { flexDirection: "row", gap: space.sm, alignItems: "center", flexWrap: "wrap" },
  question: { gap: 6, paddingTop: space.sm },
  qLabel: { fontSize: 15, fontWeight: "600", color: colors.ink },
  switchRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 44 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  chip: { borderWidth: 1, borderColor: colors.line, borderRadius: 20, paddingHorizontal: space.md, paddingVertical: 8, backgroundColor: colors.surface, minHeight: 40, justifyContent: "center" },
  option: { borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: space.md, backgroundColor: colors.surface, minHeight: 44, justifyContent: "center" },
  chipOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 14, color: colors.ink },
  chipTextOn: { color: colors.surface },
  input: { borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: space.md, minHeight: 44, fontSize: 15, color: colors.ink, backgroundColor: colors.surface },
});
