import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { fmtDay, fmtTime } from "../format";
import { useOpsText } from "../opsI18n";
import { useSession } from "../session";
import { supabase } from "../supabase";
import { colors, space } from "../theme";
import { Card, Label, Muted, Segmented, Tag } from "./ui";

interface MyEvent {
  id: string;
  title: string;
  description: string | null;
  place: string | null;
  starts_at: string;
  ends_at: string;
  rsvp: boolean;
  cancelled: boolean;
  response: "yes" | "no" | "maybe" | null;
  going: number;
}

/** Team meetings, training days, parties: answer in one tap. */
export function Events() {
  const t = useOpsText();
  const { lang } = useSession();
  const [events, setEvents] = useState<MyEvent[]>([]);
  const load = useCallback(async () => {
    const { data } = await supabase.rpc("my_events");
    setEvents((data as MyEvent[]) ?? []);
  }, []);
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );
  if (!events.length) return null;

  async function answer(id: string, response: string) {
    setEvents((list) => list.map((e) => (e.id === id ? { ...e, response: response as MyEvent["response"] } : e)));
    await supabase.rpc("respond_event", { p_id: id, p_response: response });
    load();
  }

  return (
    <Card>
      <Label>{t.events}</Label>
      {events.map((e) => (
        <View key={e.id} style={styles.item}>
          <View style={styles.row}>
            <Text style={[styles.title, e.cancelled && styles.struck]}>{e.title}</Text>
            {e.cancelled && <Tag text={t.cancelled} tone="error" />}
          </View>
          <Muted small>
            {fmtDay(e.starts_at, lang)} · {fmtTime(e.starts_at)}–{fmtTime(e.ends_at)}
            {e.place ? ` · ${e.place}` : ""}
            {e.rsvp ? ` · ${t.going(e.going)}` : ""}
          </Muted>
          {e.description ? <Text style={styles.body}>{e.description}</Text> : null}
          {e.rsvp && !e.cancelled && (
            <Segmented
              options={(["yes", "maybe", "no"] as const).map((k) => ({ value: k, label: t[k] }))}
              value={e.response ?? ("" as "yes")}
              onChange={(v) => answer(e.id, v)}
            />
          )}
        </View>
      ))}
    </Card>
  );
}

const styles = StyleSheet.create({
  item: { borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: space.sm, gap: 6 },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" },
  title: { fontSize: 16, fontWeight: "600", color: colors.ink, flexShrink: 1 },
  struck: { textDecorationLine: "line-through", color: colors.muted },
  body: { fontSize: 14, color: colors.ink, lineHeight: 20 },
});
