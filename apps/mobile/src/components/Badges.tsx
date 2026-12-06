import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useHrText } from "../hrI18n";
import { useSession } from "../session";
import { supabase } from "../supabase";
import { colors, radius, space } from "../theme";
import { Button, Card, Label, Muted, Result } from "./ui";

interface BadgeRow {
  code: string;
  category: string;
  title_fr: string;
  title_en: string;
  description_fr: string;
  description_en: string;
  earned_at: string | null;
  progress: { value: number; target: number } | null;
}
interface MyBadges {
  badges: BadgeRow[];
  kudos: { id: string; kind: string; note: string | null; from: string; created_at: string }[];
  clinic_badges: { location: string; code: string; period: string }[];
  streak: number;
}

const ICON: Record<string, string> = { seniority: "🎖️", reliability: "⏰", team: "🤝", learning: "🎓", file: "🛡️", recognition: "💬", clinic: "🏆" };
const KINDS = ["great_help", "team_spirit", "patient_compliment", "above_and_beyond"];

export function fmtDate(iso: string, lang: "fr" | "en") {
  return new Intl.DateTimeFormat(lang === "fr" ? "fr-CA" : "en-CA", { day: "numeric", month: "short", year: "numeric" }).format(new Date(iso.length === 10 ? `${iso}T12:00:00` : iso));
}

/** Badge wall, progress toward the next ones, recognition received, and recognizing a coworker. */
export function Badges() {
  const { lang } = useSession();
  const h = useHrText();
  const [data, setData] = useState<MyBadges | null>(null);
  const [giving, setGiving] = useState<{ to: string; kind: string; note: string } | null>(null);
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [openCode, setOpenCode] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data: d } = await supabase.rpc("my_badges");
    if (d?.ok) setData(d as MyBadges);
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function startGiving() {
    setResult(null);
    const { data: d } = await supabase.rpc("kudos_people");
    setPeople((d as { id: string; name: string }[]) ?? []);
    setGiving({ to: "", kind: "great_help", note: "" });
  }
  async function send() {
    if (!giving?.to) return;
    setBusy(true);
    const { data: d, error } = await supabase.rpc("give_kudos", { p_to: giving.to, p_kind: giving.kind, p_note: giving.note || null });
    setBusy(false);
    if (error || !d?.ok) return setResult({ ok: false, text: error?.message ?? h.kudosErrors[d?.reason] ?? "error" });
    setGiving(null);
    setResult({ ok: true, text: h.kudosSent });
  }

  if (!data) return null;
  const title = (b: BadgeRow) => (lang === "fr" ? b.title_fr : b.title_en);
  const earned = data.badges.filter((b) => b.earned_at);
  const next = data.badges
    .filter((b) => !b.earned_at && b.progress && b.progress.target > 0)
    .sort((a, b) => b.progress!.value / b.progress!.target - a.progress!.value / a.progress!.target)
    .slice(0, 3);
  const open = data.badges.find((b) => b.code === openCode);

  return (
    <>
      <Card>
        <Label>
          {h.badges} · {h.badgesCount(earned.length, data.badges.length)}
        </Label>
        <View style={styles.grid}>
          {[...earned, ...data.badges.filter((b) => !b.earned_at)].map((b) => (
            <Pressable
              key={b.code}
              accessibilityRole="button"
              accessibilityLabel={`${title(b)}${b.earned_at ? "" : " 🔒"}`}
              onPress={() => setOpenCode(openCode === b.code ? null : b.code)}
              style={styles.badge}
            >
              <View style={[styles.circle, b.earned_at ? styles.circleOn : styles.circleOff]}>
                <Text style={[styles.icon, !b.earned_at && { opacity: 0.35 }]}>{b.earned_at ? ICON[b.category] : "🔒"}</Text>
              </View>
              <Text style={[styles.badgeText, !b.earned_at && { color: colors.muted }]} numberOfLines={2}>
                {title(b)}
              </Text>
            </Pressable>
          ))}
        </View>
        {open && (
          <View style={styles.detail}>
            <Text style={styles.detailTitle}>{title(open)}</Text>
            <Muted small>{lang === "fr" ? open.description_fr : open.description_en}</Muted>
            {open.earned_at ? <Muted small>{fmtDate(open.earned_at, lang)}</Muted> : null}
          </View>
        )}
        {next.length > 0 && (
          <View style={{ gap: space.sm }}>
            <Label>{h.next}</Label>
            {next.map((b) => (
              <View key={b.code} style={{ gap: 4 }}>
                <Text style={styles.nextText}>
                  {title(b)} · {Math.min(b.progress!.value, b.progress!.target)}/{b.progress!.target}
                </Text>
                <View style={styles.bar}>
                  <View style={[styles.fill, { width: `${Math.min(100, Math.round((100 * b.progress!.value) / b.progress!.target))}%` }]} />
                </View>
              </View>
            ))}
          </View>
        )}
        {data.streak > 0 && <Muted small>{h.streak(data.streak)}</Muted>}
      </Card>

      <Card>
        <Label>{h.recognition}</Label>
        {result && <Result ok={result.ok} title={result.text} />}
        {giving ? (
          <>
            <Muted small>{h.recognizeHint}</Muted>
            <Text style={styles.fieldLabel}>{h.who}</Text>
            <View style={styles.chips}>
              {people.map((p) => (
                <Pressable
                  key={p.id}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: giving.to === p.id }}
                  onPress={() => setGiving({ ...giving, to: p.id })}
                  style={[styles.chip, giving.to === p.id && styles.chipOn]}
                >
                  <Text style={[styles.chipText, giving.to === p.id && { color: colors.surface }]}>{p.name}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={styles.fieldLabel}>{h.why}</Text>
            <View style={styles.chips}>
              {KINDS.map((k) => (
                <Pressable
                  key={k}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: giving.kind === k }}
                  onPress={() => setGiving({ ...giving, kind: k })}
                  style={[styles.chip, giving.kind === k && styles.chipOn]}
                >
                  <Text style={[styles.chipText, giving.kind === k && { color: colors.surface }]}>{h.kudosKinds[k]}</Text>
                </Pressable>
              ))}
            </View>
            <TextInput style={styles.input} value={giving.note} onChangeText={(v) => setGiving({ ...giving, note: v })} placeholder={h.note} accessibilityLabel={h.note} maxLength={280} multiline />
            <Button variant="primary" title={h.sendKudos} busy={busy} disabled={!giving.to} onPress={send} />
            <Button variant="ghost" title={h.cancel} onPress={() => setGiving(null)} />
          </>
        ) : (
          <Button title={h.recognize} onPress={startGiving} />
        )}
        {data.kudos.length === 0 ? (
          <Muted small>{h.noRecognition}</Muted>
        ) : (
          data.kudos.map((k) => (
            <View key={k.id} style={styles.kudos}>
              <Text style={styles.kudosTitle}>
                {h.kudosKinds[k.kind]} · {h.from(k.from)}
              </Text>
              {k.note ? <Text style={styles.kudosNote}>{k.note}</Text> : null}
              <Muted small>{fmtDate(k.created_at, lang)}</Muted>
            </View>
          ))
        )}
      </Card>

      {data.clinic_badges.length > 0 && (
        <Card>
          <Label>{h.clinicBadges}</Label>
          {data.clinic_badges.map((c) => (
            <Text key={`${c.location}-${c.code}-${c.period}`} style={styles.nextText}>
              {ICON.clinic} {c.location} · {c.period}
            </Text>
          ))}
        </Card>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: "row", flexWrap: "wrap", rowGap: space.md },
  badge: { width: "33.33%", alignItems: "center", gap: 4, paddingHorizontal: 4 },
  circle: { width: 52, height: 52, borderRadius: 26, alignItems: "center", justifyContent: "center" },
  circleOn: { backgroundColor: colors.accentSoft },
  circleOff: { borderWidth: 1, borderStyle: "dashed", borderColor: colors.line },
  icon: { fontSize: 24 },
  badgeText: { fontSize: 12, textAlign: "center", color: colors.ink },
  detail: { backgroundColor: colors.bg, borderRadius: radius.md, padding: space.md, gap: 4 },
  detailTitle: { fontSize: 15, fontWeight: "700", color: colors.ink },
  nextText: { fontSize: 14, color: colors.ink },
  bar: { height: 6, backgroundColor: colors.bg, borderRadius: 3, overflow: "hidden" },
  fill: { height: 6, backgroundColor: colors.accent },
  fieldLabel: { fontSize: 12, fontWeight: "600", color: colors.muted },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  chip: { borderWidth: 1, borderColor: colors.line, borderRadius: 20, paddingHorizontal: space.md, paddingVertical: 8, minHeight: 40, justifyContent: "center", backgroundColor: colors.surface },
  chipOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 14, color: colors.ink },
  input: { borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: space.md, minHeight: 44, fontSize: 15, color: colors.ink, backgroundColor: colors.surface },
  kudos: { borderTopWidth: 1, borderTopColor: colors.line, paddingTop: space.sm, gap: 2 },
  kudosTitle: { fontSize: 14, fontWeight: "600", color: colors.ink },
  kudosNote: { fontSize: 14, color: colors.ink },
});
