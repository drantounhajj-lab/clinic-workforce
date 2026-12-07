import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { useHrText } from "../hrI18n";
import { useSession } from "../session";
import { supabase } from "../supabase";
import { colors, radius, space } from "../theme";
import { Button, Card, Label, Muted, Result } from "./ui";

interface Profile {
  phone: string | null;
  address_line: string | null;
  city: string | null;
  province: string | null;
  postal_code: string | null;
  emergency_name: string | null;
  emergency_relation: string | null;
  emergency_phone: string | null;
  birthday_month: number | null;
  birthday_day: number | null;
  share_birthday: boolean;
}

/** The employee's contact information, emergency contact and birthday (day and month). */
export function MyInfo() {
  const { lang } = useSession();
  const h = useHrText();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [edit, setEdit] = useState<Profile | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const months = useMemo(
    () => Array.from({ length: 12 }, (_, i) => new Intl.DateTimeFormat(lang === "fr" ? "fr-CA" : "en-CA", { month: "short" }).format(new Date(2000, i, 1))),
    [lang],
  );

  const load = useCallback(async () => {
    const { data } = await supabase.rpc("my_profile");
    if (data) setProfile(data as Profile);
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function save() {
    if (!edit) return;
    setBusy(true);
    setResult(null);
    const { data, error } = await supabase.rpc("update_my_profile", { p: edit });
    setBusy(false);
    if (error || !data?.ok) return setResult({ ok: false, text: error?.message ?? h.infoErrors[data?.reason] ?? "error" });
    setProfile(data.profile as Profile);
    setEdit(null);
    setResult({ ok: true, text: h.saved });
  }

  if (!profile) return null;

  if (edit) {
    const field = (key: keyof Profile, label: string, keyboard: "default" | "phone-pad" = "default") => (
      <TextInput
        style={styles.input}
        value={(edit[key] as string | null) ?? ""}
        onChangeText={(v) => setEdit({ ...edit, [key]: v })}
        placeholder={label}
        accessibilityLabel={label}
        keyboardType={keyboard}
        maxLength={200}
      />
    );
    return (
      <Card>
        <Label>{h.myInfo}</Label>
        {result && !result.ok && <Result ok={false} title={result.text} />}
        {field("phone", h.phone, "phone-pad")}
        {field("address_line", h.address)}
        <View style={styles.row}>
          <View style={{ flex: 2 }}>{field("city", h.city)}</View>
          <View style={{ flex: 1 }}>{field("province", h.province)}</View>
        </View>
        {field("postal_code", h.postalCode)}
        <Text style={styles.sub}>{h.emergency}</Text>
        {field("emergency_name", h.emergencyName)}
        {field("emergency_relation", h.emergencyRelation)}
        {field("emergency_phone", h.emergencyPhone, "phone-pad")}
        <Text style={styles.sub}>{h.birthday}</Text>
        <Muted small>{h.birthdayHint}</Muted>
        <View style={styles.months}>
          {months.map((m, i) => (
            <Pressable
              key={i}
              accessibilityRole="radio"
              accessibilityState={{ selected: edit.birthday_month === i + 1 }}
              onPress={() => setEdit({ ...edit, birthday_month: edit.birthday_month === i + 1 ? null : i + 1 })}
              style={[styles.month, edit.birthday_month === i + 1 && styles.monthOn]}
            >
              <Text style={[styles.monthText, edit.birthday_month === i + 1 && { color: colors.surface }]}>{m}</Text>
            </Pressable>
          ))}
        </View>
        <TextInput
          style={[styles.input, { width: 100 }]}
          value={edit.birthday_day ? String(edit.birthday_day) : ""}
          onChangeText={(v) => setEdit({ ...edit, birthday_day: v ? Number(v.replace(/\D/g, "")) || null : null })}
          placeholder={h.day}
          accessibilityLabel={`${h.birthday} · ${h.day}`}
          keyboardType="number-pad"
          maxLength={2}
        />
        <View style={styles.switchRow}>
          <Text style={styles.switchText}>{h.shareBirthday}</Text>
          <Switch value={edit.share_birthday} onValueChange={(v) => setEdit({ ...edit, share_birthday: v })} accessibilityLabel={h.shareBirthday} />
        </View>
        <Button variant="primary" title={h.save} busy={busy} onPress={save} />
        <Button variant="ghost" title={h.cancel} onPress={() => setEdit(null)} />
      </Card>
    );
  }

  const line = (v: (string | null)[]) => v.filter(Boolean).join(", ") || h.notFilled;
  return (
    <Card>
      <Label>{h.myInfo}</Label>
      <Muted small>{h.myInfoHint}</Muted>
      {result && <Result ok={result.ok} title={result.text} />}
      <View style={styles.fact}>
        <Text style={styles.factLabel}>{h.phone}</Text>
        <Text style={styles.factValue}>{profile.phone || h.notFilled}</Text>
      </View>
      <View style={styles.fact}>
        <Text style={styles.factLabel}>{h.address}</Text>
        <Text style={styles.factValue}>{line([profile.address_line, profile.city, profile.province, profile.postal_code])}</Text>
      </View>
      <View style={styles.fact}>
        <Text style={styles.factLabel}>{h.emergency}</Text>
        <Text style={styles.factValue}>{line([profile.emergency_name, profile.emergency_relation, profile.emergency_phone])}</Text>
      </View>
      <View style={styles.fact}>
        <Text style={styles.factLabel}>{h.birthday}</Text>
        <Text style={styles.factValue}>{profile.birthday_month && profile.birthday_day ? `${profile.birthday_day} ${months[profile.birthday_month - 1]}` : h.notFilled}</Text>
      </View>
      <Button title={h.edit} onPress={() => { setResult(null); setEdit({ ...profile }); }} />
    </Card>
  );
}

const styles = StyleSheet.create({
  input: { borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: space.md, minHeight: 44, fontSize: 15, color: colors.ink, backgroundColor: colors.surface },
  row: { flexDirection: "row", gap: space.sm },
  sub: { fontSize: 13, fontWeight: "700", color: colors.muted, marginTop: space.sm },
  months: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  month: { borderWidth: 1, borderColor: colors.line, borderRadius: 16, paddingHorizontal: 10, paddingVertical: 6, minWidth: 52, alignItems: "center" },
  monthOn: { backgroundColor: colors.ink, borderColor: colors.ink },
  monthText: { fontSize: 13, color: colors.ink },
  switchRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md },
  switchText: { flex: 1, fontSize: 15, color: colors.ink },
  fact: { borderTopWidth: 1, borderTopColor: colors.line, paddingTop: space.sm, gap: 2 },
  factLabel: { fontSize: 12, fontWeight: "600", color: colors.muted },
  factValue: { fontSize: 15, color: colors.ink },
});
