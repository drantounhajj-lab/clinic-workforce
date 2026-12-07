import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useHrText } from "../hrI18n";
import { useSession } from "../session";
import { supabase } from "../supabase";
import { colors, space } from "../theme";
import { fmtDate } from "./Badges";
import { Card, Label, Muted } from "./ui";

export interface MyBalance {
  company_id: string;
  company_name: string;
  kind: "vacation" | "sick" | "personal";
  hours: number;
  entries: { id: string; hours: number; source: string; effective_on: string; note: string | null }[];
}

const fmtH = (h: number) => (Math.round(h * 100) / 100).toFixed(2);

export function useMyBalances() {
  const [balances, setBalances] = useState<MyBalance[]>([]);
  useFocusEffect(
    useCallback(() => {
      supabase.rpc("my_balances").then(({ data }) => setBalances((data as MyBalance[]) ?? []));
    }, []),
  );
  return balances;
}

/** One line under the leave type: what's left in that bank. */
export function BalanceLine({ balances, category }: { balances: MyBalance[]; category: string | undefined }) {
  const h = useHrText();
  const mine = balances.filter((b) => b.kind === category);
  if (!mine.length) return null;
  return (
    <>
      {mine.map((b) => (
        <Muted key={b.company_id} small>
          {h.balanceLine(h.balanceKinds[b.kind], fmtH(b.hours))}
          {balances.filter((x) => x.kind === b.kind).length > 1 ? ` · ${b.company_name}` : ""}
        </Muted>
      ))}
    </>
  );
}

/** Vacation, sick and personal hours left, with the latest movements. */
export function MyBalances() {
  const h = useHrText();
  const { lang } = useSession();
  const balances = useMyBalances();
  const [open, setOpen] = useState<string | null>(null);
  if (!balances.length) return null;
  const several = new Set(balances.map((b) => b.company_id)).size > 1;
  return (
    <Card>
      <Label>{h.balances}</Label>
      {balances.map((b) => {
        const key = `${b.company_id}|${b.kind}`;
        return (
          <View key={key} style={styles.item}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: open === key }} onPress={() => setOpen(open === key ? null : key)} style={styles.row}>
              <Text style={styles.kind}>
                {h.balanceKinds[b.kind]}
                {several ? ` · ${b.company_name}` : ""}
              </Text>
              <Text style={[styles.hours, b.hours < 0 && { color: colors.error }]}>{h.hoursLeft(fmtH(b.hours))}</Text>
            </Pressable>
            {open === key &&
              b.entries.map((e) => (
                <View key={e.id} style={styles.row}>
                  <Muted small>
                    {fmtDate(e.effective_on, lang)} · {h.balanceSources[e.source] ?? e.source}
                  </Muted>
                  <Text style={styles.small}>
                    {e.hours > 0 ? "+" : ""}
                    {fmtH(e.hours)}
                  </Text>
                </View>
              ))}
          </View>
        );
      })}
      <Muted small>{h.balancesHint}</Muted>
    </Card>
  );
}

const styles = StyleSheet.create({
  item: { borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: space.sm, gap: 4 },
  row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: space.sm, minHeight: 32 },
  kind: { fontSize: 15, fontWeight: "600", color: colors.ink, flexShrink: 1 },
  hours: { fontSize: 17, fontWeight: "700", color: colors.ink, fontVariant: ["tabular-nums"] },
  small: { fontSize: 13, color: colors.ink, fontVariant: ["tabular-nums"] },
});
