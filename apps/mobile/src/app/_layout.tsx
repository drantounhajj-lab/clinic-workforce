import { Tabs } from "expo-router/js-tabs";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { ActivityIndicator, AppState, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Icon } from "../components/Icon";
import { Kiosk } from "../components/Kiosk";
import { Login } from "../components/Login";
import { Button, Card, Muted } from "../components/ui";
import { SessionProvider, useSession } from "../session";
import { useChatBadge } from "../chatBadge";
import { useHrBadge } from "../hrBadge";
import { useHrText } from "../hrI18n";
import * as Notifications from "expo-notifications";
import { router } from "expo-router";
import { registerForPush } from "../push";
import { syncShifts } from "../shiftSync";
import { supabase } from "../supabase";
import { colors, space } from "../theme";

/** Keeps the phone calendar and shift reminders up to date when the app opens or comes back. */
function ShiftSyncer() {
  const { t, lang, me, employments, locations } = useSession();
  useEffect(() => {
    if (!me) return;
    const run = () => syncShifts({ employments, locations, t, lang }).catch(() => undefined);
    run();
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") run();
    });
    // A schedule notification arriving while the app is open: refresh the calendar and reminders
    const received = Notifications.addNotificationReceivedListener(() => run());
    return () => {
      sub.remove();
      received.remove();
    };
  }, [me, employments, locations, t, lang]);

  useEffect(() => {
    if (!me) return;
    registerForPush();
    supabase.rpc("set_my_locale", { p_locale: lang === "fr" ? "fr-CA" : "en-CA" }).then(undefined, () => undefined);
    // Tapping a notification opens the right tab
    const tapped = Notifications.addNotificationResponseReceivedListener((response) => {
      const type = (response.notification.request.content.data as { type?: string } | undefined)?.type;
      const data = response.notification.request.content.data as { conversation_id?: string } | undefined;
      if (type === "chat" && data?.conversation_id) router.navigate({ pathname: "/chat", params: { c: data.conversation_id } });
      else if (type === "announcement" || type === "chat") router.navigate("/chat");
      else if (type === "time_off" || type === "availability" || type === "punch_correction") router.navigate("/requests");
      else if (
        type === "document" || type === "course" || type === "survey" || type === "form" || type === "quiz" || type === "hr_record" ||
        type === "hr_expiring" || type === "evaluation" || type === "badge" || type === "kudos"
      )
        router.navigate("/team");
      else if (type === "punch") router.navigate("/");
      else if (type) router.navigate("/schedule");
    });
    return () => tapped.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.id]);
  return null;
}

function Gate() {
  const { t, ready, session, isAnonymous, me } = useSession();
  const h = useHrText();
  // Signed in but no person: either not registered, or the employer turned the access off
  const [accessOff, setAccessOff] = useState(false);
  const userId = session?.user.id;
  useEffect(() => {
    if (!userId || me || isAnonymous) return;
    let alive = true;
    supabase.rpc("my_access").then(({ data }) => alive && setAccessOff(!!data?.revoked));
    return () => {
      alive = false;
    };
  }, [userId, me, isAnonymous]);
  const chatBadge = useChatBadge(session && !isAnonymous ? me?.id : undefined);
  const hrBadge = useHrBadge(session && !isAnonymous ? me?.id : undefined);

  if (!ready) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.accent} />
      </View>
    );
  }
  if (!session) return <Login />;
  if (isAnonymous) return <Kiosk />;
  if (!me) {
    return (
      <SafeAreaView style={styles.safe}>
        <ScrollView contentContainerStyle={styles.page}>
          <Card>
            <Text style={styles.title}>{accessOff ? h.accessOffTitle : t.notInvitedTitle}</Text>
            <Muted>{session.user.email ?? ""}</Muted>
            <Muted>{accessOff ? h.accessOffHint : t.notInvitedHint}</Muted>
            <Button title={t.signOut} onPress={() => supabase.auth.signOut()} />
          </Card>
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <>
    <ShiftSyncer />
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: colors.surface },
        headerTitleStyle: { color: colors.ink, fontWeight: "600" },
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.muted,
        tabBarStyle: { backgroundColor: colors.surface, borderTopColor: colors.line },
        sceneStyle: { backgroundColor: colors.bg },
      }}
    >
      <Tabs.Screen name="index" options={{ title: t.tabs.clock, tabBarIcon: ({ color }) => <Icon name="clock" color={color} /> }} />
      <Tabs.Screen name="schedule" options={{ title: t.tabs.schedule, tabBarIcon: ({ color }) => <Icon name="schedule" color={color} /> }} />
      <Tabs.Screen
        name="chat"
        options={{ title: t.tabs.chat, headerShown: false, tabBarBadge: chatBadge > 0 ? (chatBadge > 99 ? "99+" : chatBadge) : undefined, tabBarIcon: ({ color }) => <Icon name="chat" color={color} /> }}
      />
      <Tabs.Screen name="requests" options={{ title: t.tabs.requests, tabBarIcon: ({ color }) => <Icon name="requests" color={color} /> }} />
      <Tabs.Screen
        name="team"
        options={{ title: t.tabs.team, tabBarBadge: hrBadge > 0 ? (hrBadge > 99 ? "99+" : hrBadge) : undefined, tabBarIcon: ({ color }) => <Icon name="team" color={color} /> }}
      />
      <Tabs.Screen name="setup" options={{ title: t.tabs.setup, tabBarIcon: ({ color }) => <Icon name="setup" color={color} /> }} />
    </Tabs>
    </>
  );
}

export default function RootLayout() {
  return (
    <SessionProvider>
      <StatusBar style="dark" />
      <Gate />
    </SessionProvider>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: colors.bg },
  safe: { flex: 1, backgroundColor: colors.bg },
  page: { padding: space.lg, paddingTop: space.xl * 2 },
  title: { fontSize: 20, fontWeight: "700", color: colors.ink },
});
