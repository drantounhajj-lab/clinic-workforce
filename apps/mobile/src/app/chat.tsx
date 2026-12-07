import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import * as ImagePicker from "expo-image-picker";
import {
  Alert,
  AppState,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { requestBadgeRefresh } from "../chatBadge";
import { Button, Card, Label, Muted, Result, Tag } from "../components/ui";
import { fmtDay, fmtTime } from "../format";
import { useSession } from "../session";
import { supabase } from "../supabase";
import { colors, radius, space } from "../theme";

// ---------------------------------------------------------------- types

interface Conversation {
  id: string;
  kind: "direct" | "group" | "channel";
  title: string;
  location_id: string | null;
  job_role_id: string | null;
  member_count: number | null;
  last: { body: string | null; sender: string | null; mine: boolean; at: string } | null;
  unread: number;
  muted: boolean;
}
interface Message {
  id: string;
  sender_id: string | null;
  sender: string;
  mine: boolean;
  body: string | null;
  deleted: boolean;
  at: string;
  attachment?: { path: string; name: string; mime: string | null; size: number | null } | null;
}
interface Announcement {
  id: string;
  title: string;
  body: string;
  require_ack: boolean;
  created_at: string;
  author: string;
  read_at: string | null;
  acknowledged_at: string | null;
}
interface Colleague {
  id: string;
  name: string;
  clinics: string | null;
}

const sameDay = (a: string, b: string) => new Date(a).toDateString() === new Date(b).toDateString();

/** A photo or file sent in the chat: opened through a short-lived link. */
function Attachment({ a, mine }: { a: NonNullable<Message["attachment"]>; mine: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    supabase.storage
      .from("workforce")
      .createSignedUrl(a.path, 3600)
      .then(({ data }) => {
        if (live) setUrl(data?.signedUrl ?? null);
      });
    return () => {
      live = false;
    };
  }, [a.path]);
  if (a.mime?.startsWith("image/")) {
    return (
      <Pressable accessibilityRole="imagebutton" accessibilityLabel={a.name} onPress={() => url && Linking.openURL(url)}>
        {url ? <Image source={{ uri: url }} style={styles.photo} resizeMode="cover" /> : <View style={[styles.photo, { backgroundColor: colors.line }]} />}
      </Pressable>
    );
  }
  return (
    <Pressable accessibilityRole="link" onPress={() => url && Linking.openURL(url)}>
      <Text style={[styles.body, mine && styles.mineText, { textDecorationLine: "underline" }]}>📎 {a.name}</Text>
    </Pressable>
  );
}

// ---------------------------------------------------------------- one conversation

function Thread({ conv, onBack }: { conv: Conversation; onBack: () => void }) {
  const { t, lang, me } = useSession();
  const [messages, setMessages] = useState<Message[]>([]);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [muted, setMuted] = useState(conv.muted);
  const [older, setOlder] = useState(true);
  const [error, setError] = useState("");
  const latest = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    const { data } = await supabase.rpc("chat_messages_page", { p_conversation_id: conv.id, p_before: null, p_limit: 60 });
    if (!data?.ok) return;
    const fresh = data.messages as Message[];
    setMessages((prev) => {
      // Keep older pages already loaded
      const oldest = fresh.at(-1)?.at;
      const kept = oldest ? prev.filter((m) => m.at < oldest) : [];
      return [...fresh, ...kept];
    });
    if (fresh[0]?.at !== latest.current) {
      latest.current = fresh[0]?.at ?? null;
      await supabase.rpc("mark_chat_read", { p_conversation_id: conv.id });
      requestBadgeRefresh();
    }
  }, [conv.id]);

  // New messages as they're sent (Realtime), and a check every few seconds in case the live link drops
  useEffect(() => {
    refresh();
    let live = false;
    const channel = supabase
      .channel(`chat-${conv.id}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "chat_messages", filter: `conversation_id=eq.${conv.id}` }, () => refresh())
      .subscribe((status) => {
        live = status === "SUBSCRIBED";
      });
    let timer = setInterval(() => !live && refresh(), 4000);
    const slow = setInterval(refresh, 30000);
    const sub = AppState.addEventListener("change", (s) => {
      clearInterval(timer);
      if (s === "active") {
        refresh();
        timer = setInterval(() => !live && refresh(), 4000);
      }
    });
    return () => {
      clearInterval(timer);
      clearInterval(slow);
      sub.remove();
      supabase.removeChannel(channel);
    };
  }, [refresh, conv.id]);

  async function attach() {
    if (!me) return;
    const pick = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 0.7 });
    if (pick.canceled || !pick.assets?.[0]) return;
    const asset = pick.assets[0];
    setSending(true);
    setError("");
    try {
      const body = await (await fetch(asset.uri)).arrayBuffer();
      const name = asset.fileName ?? "photo.jpg";
      const path = `${me.account_id}/chat/${conv.id}/${Date.now()}-${name.replace(/[^\w.-]+/g, "_")}`;
      const up = await supabase.storage.from("workforce").upload(path, body, { contentType: asset.mimeType ?? "image/jpeg" });
      if (up.error) throw up.error;
      const { data, error: err } = await supabase.rpc("send_chat_message", {
        p_conversation_id: conv.id,
        p_body: text.trim(),
        p_attachment: { path, name, mime: asset.mimeType ?? "image/jpeg", size: body.byteLength },
      });
      if (err || !data?.ok) throw err ?? new Error(data?.reason);
      setText("");
      refresh();
    } catch (e) {
      setError((e as Error).message || t.error);
    } finally {
      setSending(false);
    }
  }

  async function loadOlder() {
    const before = messages.at(-1)?.at;
    if (!before || !older) return;
    const { data } = await supabase.rpc("chat_messages_page", { p_conversation_id: conv.id, p_before: before, p_limit: 60 });
    const page = (data?.messages as Message[]) ?? [];
    if (page.length < 60) setOlder(false);
    setMessages((prev) => [...prev, ...page.filter((m) => !prev.some((x) => x.id === m.id))]);
  }

  async function send() {
    const body = text.trim();
    if (!body) return;
    setSending(true);
    setError("");
    const { data, error: err } = await supabase.rpc("send_chat_message", { p_conversation_id: conv.id, p_body: body });
    setSending(false);
    if (err || !data?.ok) return setError(err?.message ?? t.error);
    setText("");
    refresh();
  }

  function remove(m: Message) {
    if (!m.mine || m.deleted) return;
    Alert.alert(t.deleteMessage, m.body ?? "", [
      { text: t.cancel, style: "cancel" },
      {
        text: t.deleteLabel,
        style: "destructive",
        onPress: async () => {
          await supabase.rpc("delete_chat_message", { p_message_id: m.id });
          refresh();
        },
      },
    ]);
  }

  async function toggleMute() {
    const { data } = await supabase.rpc("set_chat_muted", { p_conversation_id: conv.id, p_muted: !muted });
    if (data?.ok) {
      setMuted(data.muted);
      requestBadgeRefresh();
    }
  }

  function leave() {
    Alert.alert(t.leaveGroup, conv.title, [
      { text: t.cancel, style: "cancel" },
      {
        text: t.leaveGroup,
        style: "destructive",
        onPress: async () => {
          await supabase.rpc("leave_group_chat", { p_conversation_id: conv.id });
          onBack();
        },
      },
    ]);
  }

  const showNames = conv.kind !== "direct";
  return (
    <SafeAreaView style={styles.safe} edges={["top"]}>
      <View style={styles.header}>
        <Pressable onPress={onBack} accessibilityRole="button" hitSlop={10} style={styles.headerSide}>
          <Text style={styles.back}>‹ {t.tabs.chat}</Text>
        </Pressable>
        <View style={styles.headerMiddle}>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {conv.kind === "channel" ? "# " : ""}
            {conv.title}
          </Text>
          {conv.kind === "group" && conv.member_count ? <Text style={styles.small}>{t.peopleCount(conv.member_count)}</Text> : null}
        </View>
        <Pressable onPress={toggleMute} accessibilityRole="button" hitSlop={10} style={[styles.headerSide, { alignItems: "flex-end" }]}>
          <Text style={styles.headerAction}>{muted ? t.unmute : t.mute}</Text>
        </Pressable>
      </View>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <FlatList
          inverted
          data={messages}
          keyExtractor={(m) => m.id}
          contentContainerStyle={styles.thread}
          onEndReached={loadOlder}
          onEndReachedThreshold={0.3}
          ListEmptyComponent={<Muted>{t.noMessagesYet}</Muted>}
          ListFooterComponent={
            conv.kind === "group" ? (
              <Pressable onPress={leave} style={styles.leave}>
                <Text style={styles.leaveText}>{t.leaveGroup}</Text>
              </Pressable>
            ) : null
          }
          renderItem={({ item: m, index }) => {
            const prev = messages[index + 1]; // older one (list is newest first)
            const newDay = !prev || !sameDay(prev.at, m.at);
            const showSender = showNames && !m.mine && (newDay || prev?.sender_id !== m.sender_id);
            return (
              <View>
                {newDay && <Text style={styles.day}>{fmtDay(m.at, lang)}</Text>}
                <Pressable onLongPress={() => remove(m)} style={[styles.bubbleRow, m.mine ? styles.right : styles.left]}>
                  <View style={[styles.bubble, m.mine ? styles.mine : styles.theirs]}>
                    {showSender && <Text style={styles.sender}>{m.sender}</Text>}
                    {!m.deleted && m.attachment ? <Attachment a={m.attachment} mine={m.mine} /> : null}
                    {m.deleted || m.body ? (
                      <Text style={[styles.body, m.mine && styles.mineText, m.deleted && styles.deleted]}>{m.deleted ? t.messageDeleted : m.body}</Text>
                    ) : null}
                    <Text style={[styles.time, m.mine && styles.mineTime]}>{fmtTime(m.at)}</Text>
                  </View>
                </Pressable>
              </View>
            );
          }}
        />
        {error ? <Text style={styles.errorText}>{error}</Text> : null}
        <View style={styles.composer}>
          <Pressable onPress={attach} accessibilityRole="button" accessibilityLabel={t.attachPhoto} hitSlop={8} style={styles.attach}>
            <Text style={styles.attachText}>📎</Text>
          </Pressable>
          <TextInput
            style={styles.input}
            value={text}
            onChangeText={setText}
            placeholder={t.typeMessage}
            placeholderTextColor={colors.muted}
            multiline
            maxLength={4000}
            accessibilityLabel={t.typeMessage}
          />
          <Button variant="primary" title={t.send} busy={sending} onPress={send} />
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

// ---------------------------------------------------------------- start a conversation

function NewChat({ onDone, onCancel }: { onDone: (id: string) => void; onCancel: () => void }) {
  const { t } = useSession();
  const [people, setPeople] = useState<Colleague[]>([]);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [groupName, setGroupName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    supabase.rpc("chat_directory").then(({ data }) => setPeople((data as Colleague[]) ?? []));
  }, []);
  const q = query.trim().toLowerCase();
  const shown = people.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.clinics ?? "").toLowerCase().includes(q));

  async function start() {
    setBusy(true);
    setError("");
    const res =
      picked.length === 1
        ? await supabase.rpc("start_direct_chat", { p_person_id: picked[0] })
        : await supabase.rpc("create_group_chat", { p_title: groupName.trim(), p_person_ids: picked });
    setBusy(false);
    if (res.error || !res.data?.ok) return setError(res.error?.message ?? t.error);
    onDone(res.data.id);
  }

  return (
    <SafeAreaView style={styles.safe} edges={["top"]}>
      <View style={styles.header}>
        <Pressable onPress={onCancel} accessibilityRole="button" hitSlop={10} style={styles.headerSide}>
          <Text style={styles.back}>‹ {t.tabs.chat}</Text>
        </Pressable>
        <View style={styles.headerMiddle}>
          <Text style={styles.headerTitle}>{t.newMessage}</Text>
        </View>
        <View style={styles.headerSide} />
      </View>
      <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
        <TextInput style={styles.search} value={query} onChangeText={setQuery} placeholder={t.searchPeople} placeholderTextColor={colors.muted} accessibilityLabel={t.searchPeople} />
        {picked.length > 1 && (
          <TextInput style={styles.search} value={groupName} onChangeText={setGroupName} placeholder={t.groupName} placeholderTextColor={colors.muted} maxLength={80} accessibilityLabel={t.groupName} />
        )}
        {error ? <Result ok={false} title={error} /> : null}
        <Button
          variant="primary"
          title={picked.length > 1 ? t.createGroup(picked.length) : t.startChat}
          disabled={picked.length === 0 || (picked.length > 1 && !groupName.trim())}
          busy={busy}
          onPress={start}
        />
        <Card>
          {shown.map((p) => {
            const on = picked.includes(p.id);
            return (
              <Pressable
                key={p.id}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                onPress={() => setPicked(on ? picked.filter((x) => x !== p.id) : [...picked, p.id])}
                style={styles.person}
              >
                <View style={[styles.check, on && styles.checkOn]}>{on ? <Text style={styles.checkMark}>✓</Text> : null}</View>
                <View style={styles.flex}>
                  <Text style={styles.itemTitle}>{p.name}</Text>
                  {p.clinics ? <Text style={styles.small}>{p.clinics}</Text> : null}
                </View>
              </Pressable>
            );
          })}
        </Card>
      </ScrollView>
    </SafeAreaView>
  );
}

// ---------------------------------------------------------------- list

export default function ChatScreen() {
  const { t, lang, me } = useSession();
  const params = useLocalSearchParams<{ c?: string }>();
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [news, setNews] = useState<Announcement[]>([]);
  const [open, setOpen] = useState<Conversation | null>(null);
  const [openNews, setOpenNews] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!me) return [] as Conversation[];
    const [c, a] = await Promise.all([supabase.rpc("my_conversations"), supabase.rpc("my_announcements")]);
    const list = (c.data as Conversation[]) ?? [];
    setConvs(list);
    setNews((a.data as Announcement[]) ?? []);
    requestBadgeRefresh();
    return list;
  }, [me]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  // Opened from a notification: go straight to the conversation
  useEffect(() => {
    if (!params.c) return;
    load().then((list) => {
      const target = list.find((x) => x.id === params.c);
      if (target) setOpen(target);
      router.setParams({ c: undefined });
    });
  }, [params.c, load]);

  // Refresh the list now and then while it's shown
  useEffect(() => {
    if (open || creating) return;
    const timer = setInterval(load, 15000);
    return () => clearInterval(timer);
  }, [open, creating, load]);

  async function openAnnouncement(a: Announcement) {
    setOpenNews(openNews === a.id ? null : a.id);
    if (!a.read_at) {
      await supabase.rpc("read_announcement", { p_announcement_id: a.id });
      load();
    }
  }

  async function acknowledge(a: Announcement) {
    await supabase.rpc("acknowledge_announcement", { p_announcement_id: a.id });
    load();
  }

  if (open)
    return (
      <Thread
        conv={open}
        onBack={() => {
          setOpen(null);
          load();
        }}
      />
    );
  if (creating)
    return (
      <NewChat
        onCancel={() => setCreating(false)}
        onDone={async (id) => {
          setCreating(false);
          const list = await load();
          const target = list.find((x) => x.id === id);
          if (target) setOpen(target);
        }}
      />
    );

  const pending = news.filter((a) => !a.read_at || (a.require_ack && !a.acknowledged_at));
  const shownNews = pending.length ? pending : news.slice(0, 3);
  return (
    <SafeAreaView style={styles.safe} edges={["top"]}>
      <View style={styles.header}>
        <View style={styles.headerSide} />
        <View style={styles.headerMiddle}>
          <Text style={styles.headerTitle}>{t.tabs.chat}</Text>
        </View>
        <View style={styles.headerSide} />
      </View>
      <ScrollView
        contentContainerStyle={styles.page}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true);
              await load();
              setRefreshing(false);
            }}
          />
        }
      >
        {shownNews.length > 0 && (
          <Card>
            <Label>{t.announcements}</Label>
            {shownNews.map((a) => (
              <View key={a.id} style={styles.item}>
                <Pressable onPress={() => openAnnouncement(a)} accessibilityRole="button" style={styles.gap}>
                  <View style={styles.rowWrap}>
                    {!a.read_at ? <Tag text={t.newTag} tone="warn" /> : null}
                    {a.require_ack && !a.acknowledged_at ? <Tag text={t.toAcknowledge} tone="warn" /> : null}
                    <Text style={styles.small}>
                      {a.author} · {fmtDay(a.created_at, lang)}
                    </Text>
                  </View>
                  <Text style={styles.itemTitle}>{a.title}</Text>
                  {openNews !== a.id ? <Text style={styles.preview} numberOfLines={2}>{a.body}</Text> : null}
                </Pressable>
                {openNews === a.id && (
                  <>
                    <Text style={styles.body}>{a.body}</Text>
                    {a.require_ack && !a.acknowledged_at ? (
                      <Button variant="primary" title={t.acknowledge} onPress={() => acknowledge(a)} />
                    ) : a.acknowledged_at ? (
                      <Tag text={t.acknowledgedOn(fmtDay(a.acknowledged_at, lang))} tone="ok" />
                    ) : null}
                  </>
                )}
              </View>
            ))}
          </Card>
        )}

        <Button variant="primary" title={t.newMessage} onPress={() => setCreating(true)} />

        <Card>
          <Label>{t.conversations}</Label>
          {convs.length === 0 && <Muted>{t.noConversations}</Muted>}
          {convs.map((c) => (
            <Pressable key={c.id} onPress={() => setOpen(c)} accessibilityRole="button" style={styles.convRow}>
              <View style={[styles.avatar, c.kind === "channel" && styles.avatarChannel]}>
                <Text style={[styles.avatarText, c.kind === "channel" && styles.avatarChannelText]}>
                  {c.kind === "channel" ? "#" : c.title.slice(0, 1).toUpperCase()}
                </Text>
              </View>
              <View style={styles.flex}>
                <View style={styles.rowBetween}>
                  <Text style={[styles.itemTitle, styles.flex, c.unread > 0 && !c.muted && styles.unreadTitle]} numberOfLines={1}>
                    {c.title}
                  </Text>
                  {c.last ? <Text style={styles.small}>{sameDay(c.last.at, new Date().toISOString()) ? fmtTime(c.last.at) : fmtDay(c.last.at, lang, undefined, false)}</Text> : null}
                </View>
                <View style={styles.rowBetween}>
                  <Text style={[styles.preview, styles.flex]} numberOfLines={1}>
                    {c.last
                      ? `${c.last.mine ? t.you + t.colon : c.kind !== "direct" && c.last.sender ? c.last.sender + t.colon : ""}${c.last.body ?? t.messageDeleted}`
                      : c.kind === "channel"
                        ? t.channelHint
                        : ""}
                  </Text>
                  {c.muted ? <Text style={styles.small}>{t.mutedShort}</Text> : null}
                  {c.unread > 0 ? (
                    <View style={[styles.badge, c.muted && styles.badgeMuted]}>
                      <Text style={styles.badgeText}>{c.unread > 99 ? "99+" : c.unread}</Text>
                    </View>
                  ) : null}
                </View>
              </View>
            </Pressable>
          ))}
        </Card>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg },
  flex: { flex: 1 },
  page: { padding: space.md, gap: space.md, paddingBottom: space.xl * 2 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: space.md,
    minHeight: 48,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  headerSide: { width: 110 },
  headerMiddle: { flex: 1, alignItems: "center" },
  headerTitle: { fontSize: 17, fontWeight: "600", color: colors.ink },
  headerAction: { fontSize: 14, color: colors.accent, fontWeight: "600" },
  back: { fontSize: 16, color: colors.accent, fontWeight: "600" },
  item: { borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: space.sm, gap: 6 },
  gap: { gap: 4 },
  rowWrap: { flexDirection: "row", gap: space.sm, alignItems: "center", flexWrap: "wrap" },
  rowBetween: { flexDirection: "row", alignItems: "center", gap: space.sm },
  itemTitle: { fontSize: 15, fontWeight: "600", color: colors.ink },
  unreadTitle: { fontWeight: "800" },
  preview: { fontSize: 14, color: colors.muted },
  small: { fontSize: 12, color: colors.muted },
  body: { fontSize: 15, color: colors.ink, lineHeight: 21 },
  convRow: { flexDirection: "row", gap: space.md, alignItems: "center", borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: space.sm, minHeight: 56 },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: colors.accentSoft, alignItems: "center", justifyContent: "center" },
  avatarText: { fontSize: 16, fontWeight: "700", color: colors.accent },
  avatarChannel: { backgroundColor: colors.ink },
  avatarChannelText: { color: colors.surface },
  badge: { minWidth: 22, height: 22, borderRadius: 11, paddingHorizontal: 6, backgroundColor: colors.accent, alignItems: "center", justifyContent: "center" },
  badgeMuted: { backgroundColor: colors.muted },
  badgeText: { color: colors.accentInk, fontSize: 12, fontWeight: "700" },
  thread: { padding: space.md, gap: 4 },
  day: { alignSelf: "center", fontSize: 12, color: colors.muted, marginVertical: space.sm },
  bubbleRow: { flexDirection: "row", marginVertical: 2 },
  left: { justifyContent: "flex-start" },
  right: { justifyContent: "flex-end" },
  bubble: { maxWidth: "80%", borderRadius: radius.lg, paddingHorizontal: space.md, paddingVertical: space.sm, gap: 2 },
  mine: { backgroundColor: colors.accent, borderBottomRightRadius: 4 },
  theirs: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, borderBottomLeftRadius: 4 },
  sender: { fontSize: 12, fontWeight: "700", color: colors.accent },
  mineText: { color: colors.accentInk },
  deleted: { fontStyle: "italic", opacity: 0.7 },
  time: { fontSize: 11, color: colors.muted, alignSelf: "flex-end" },
  mineTime: { color: "#D5ECEF" },
  photo: { width: 200, height: 200, borderRadius: 10, marginVertical: 2 },
  attach: { justifyContent: "center", paddingHorizontal: 4, minHeight: 44 },
  attachText: { fontSize: 22 },
  composer: {
    flexDirection: "row",
    gap: space.sm,
    alignItems: "flex-end",
    padding: space.sm,
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.line,
  },
  input: {
    flex: 1,
    minHeight: 44,
    maxHeight: 140,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
    paddingTop: 11,
    paddingBottom: 11,
    fontSize: 15,
    color: colors.ink,
    backgroundColor: colors.bg,
  },
  errorText: { color: colors.error, paddingHorizontal: space.md, fontSize: 13 },
  leave: { alignSelf: "center", padding: space.md },
  leaveText: { color: colors.error, fontSize: 14, fontWeight: "600" },
  search: {
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius.md,
    padding: space.md,
    minHeight: 44,
    fontSize: 15,
    color: colors.ink,
    backgroundColor: colors.surface,
  },
  person: { flexDirection: "row", alignItems: "center", gap: space.md, borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: space.sm, minHeight: 52 },
  check: { width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: colors.line, alignItems: "center", justifyContent: "center" },
  checkOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  checkMark: { color: colors.accentInk, fontWeight: "800", fontSize: 14 },
});
