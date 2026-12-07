import { useCallback, useEffect, useRef, useState } from "react";
import { useChatText } from "../chatI18n";
import { friendly } from "../i18n";
import { useSession } from "../session";
import { supabase } from "../supabase";
import { useEscape } from "../useEscape";
import { saveWorkbook } from "../workbook";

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
  created_by_me: boolean;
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
interface Colleague {
  id: string;
  name: string;
  clinics: string | null;
}

function useFmt() {
  const { lang } = useSession();
  const loc = lang === "fr" ? "fr-CA" : "en-CA";
  const time = new Intl.DateTimeFormat("en-CA", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const day = new Intl.DateTimeFormat(loc, { weekday: "long", day: "numeric", month: "long" });
  const short = new Intl.DateTimeFormat(loc, { day: "numeric", month: "short" });
  const today = new Date().toDateString();
  return {
    time: (iso: string) => time.format(new Date(iso)),
    day: (iso: string) => day.format(new Date(iso)),
    when: (iso: string) => (new Date(iso).toDateString() === today ? time.format(new Date(iso)) : short.format(new Date(iso))),
    full: (iso: string | null) => (iso ? `${short.format(new Date(iso))}, ${time.format(new Date(iso))}` : "—"),
  };
}


/** A photo or file sent in the chat, opened through a short-lived link. */
function Attachment({ a }: { a: NonNullable<Message["attachment"]> }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    supabase.storage
      .from("workforce")
      .createSignedUrl(a.path, 3600)
      .then(({ data }) => live && setUrl(data?.signedUrl ?? null));
    return () => {
      live = false;
    };
  }, [a.path]);
  if (!url) return <span className="muted small">📎 {a.name}</span>;
  if (a.mime?.startsWith("image/"))
    return (
      <a href={url} target="_blank" rel="noopener noreferrer">
        <img className="chat-photo" src={url} alt={a.name} />
      </a>
    );
  return (
    <a href={url} target="_blank" rel="noopener noreferrer">
      📎 {a.name}
    </a>
  );
}

export function Messages({ onChange }: { onChange?: () => void }) {
  const ct = useChatText();
  const [tab, setTab] = useState<"chat" | "announcements">("chat");
  return (
    <div className="stack-lg">
      <div className="segmented" role="tablist">
        {(["chat", "announcements"] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
            {ct.tabs[k]}
          </button>
        ))}
      </div>
      {tab === "chat" ? <Chat onChange={onChange} /> : <Announcements />}
    </div>
  );
}

// ---------------------------------------------------------------- chat

function Chat({ onChange }: { onChange?: () => void }) {
  const { t, data, lang, locationsWith } = useSession();
  const ct = useChatText();
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"message" | "channel" | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    const { data: list, error: err } = await supabase.rpc("my_conversations");
    if (err) return setError(friendly(err, t));
    setConvs((list as Conversation[]) ?? []);
    onChange?.();
  }, [t, onChange]);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const canChannel = locationsWith("employees").length > 0 || locationsWith("schedule").length > 0;
  const open = convs.find((c) => c.id === openId) ?? null;
  if (!data) return null;
  const role = (id: string | null) => {
    const j = data.jobRoles.find((x) => x.id === id);
    return j ? (lang === "fr" ? j.name_fr : j.name_en) : "";
  };

  return (
    <div className="chat-layout">
      <aside className="card chat-list">
        <div className="row wrap">
          <button type="button" className="primary" onClick={() => setDialog("message")}>
            {ct.newMessage}
          </button>
          {canChannel && (
            <button type="button" onClick={() => setDialog("channel")}>
              {ct.newChannel}
            </button>
          )}
        </div>
        {notice && <p className="notice small">{notice}</p>}
        {error && <p className="error small">{error}</p>}
        {convs.length === 0 && <p className="muted small">{ct.noConversations}</p>}
        <ul className="plain conv-items" aria-label={ct.conversations}>
          {convs.map((c) => (
            <li key={c.id}>
              <button type="button" className={`conv ${openId === c.id ? "on" : ""}`} onClick={() => setOpenId(c.id)} aria-current={openId === c.id}>
                <span className={`avatar ${c.kind === "channel" ? "channel" : ""}`} aria-hidden>
                  {c.kind === "channel" ? "#" : c.title.slice(0, 1).toUpperCase()}
                </span>
                <span className="conv-text">
                  <span className="conv-top">
                    <strong className={c.unread && !c.muted ? "unread" : ""}>{c.title}</strong>
                    <span className="muted small">{c.last ? lastAt(c.last.at, lang) : ""}</span>
                  </span>
                  <span className="conv-bottom">
                    <span className="muted small ellipsis">
                      {[
                        c.kind === "channel" && c.job_role_id ? role(c.job_role_id) : "",
                        c.last ? `${c.last.mine ? ct.you : c.kind !== "direct" && c.last.sender ? c.last.sender : ""}${c.last.mine || (c.kind !== "direct" && c.last.sender) ? ct.colon : ""}${c.last.body ?? ct.deleted}` : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                    {c.muted && <span className="muted small">{ct.muted}</span>}
                    {c.unread > 0 && <span className={`badge ${c.muted ? "muted-badge" : ""}`}>{c.unread}</span>}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <section className="card chat-thread">
        {open ? <Thread key={open.id} conv={open} onChanged={load} onClosed={() => { setOpenId(null); load(); }} /> : <p className="muted">{ct.pickConversation}</p>}
      </section>
      {dialog === "message" && (
        <NewMessage
          onClose={() => setDialog(null)}
          onStarted={async (id) => {
            setDialog(null);
            await load();
            setOpenId(id);
          }}
        />
      )}
      {dialog === "channel" && (
        <NewChannel
          onClose={() => setDialog(null)}
          onCreated={async (id, existed) => {
            setDialog(null);
            setNotice(existed ? ct.channelExists : "");
            await load();
            setOpenId(id);
          }}
        />
      )}
    </div>
  );
}

// Time (today) or date of the last message
const timeFmt = new Intl.DateTimeFormat("en-CA", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function lastAt(iso: string, lang: string) {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? timeFmt.format(d) : d.toLocaleDateString(lang === "fr" ? "fr-CA" : "en-CA", { day: "numeric", month: "short" });
}

function Thread({ conv, onChanged, onClosed }: { conv: Conversation; onChanged: () => void; onClosed: () => void }) {
  const { t, data, locationsWith } = useSession();
  const ct = useChatText();
  const fmt = useFmt();
  const [messages, setMessages] = useState<Message[]>([]);
  const [more, setMore] = useState(true);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [members, setMembers] = useState<{ id: string; name: string }[] | null>(null);
  const latest = useRef<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    const { data: res } = await supabase.rpc("chat_messages_page", { p_conversation_id: conv.id, p_before: null, p_limit: 60 });
    if (!res?.ok) return;
    const fresh = res.messages as Message[];
    setMessages((prev) => {
      const oldest = fresh.at(-1)?.at;
      return [...fresh, ...(oldest ? prev.filter((m) => m.at < oldest) : [])];
    });
    if (fresh[0]?.at !== latest.current) {
      latest.current = fresh[0]?.at ?? null;
      await supabase.rpc("mark_chat_read", { p_conversation_id: conv.id });
      onChanged();
      window.setTimeout(() => bottom.current?.scrollIntoView({ block: "end" }), 30);
    }
  }, [conv.id, onChanged]);
  // New messages as they're sent (Realtime); a check every few seconds if the live link isn't up
  useEffect(() => {
    refresh();
    let live = false;
    const channel = supabase
      .channel(`chat-${conv.id}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "chat_messages", filter: `conversation_id=eq.${conv.id}` }, () => refresh())
      .subscribe((status) => {
        live = status === "SUBSCRIBED";
      });
    const timer = window.setInterval(() => !live && refresh(), 4000);
    const slow = window.setInterval(refresh, 30000);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(slow);
      supabase.removeChannel(channel);
    };
  }, [refresh, conv.id]);

  async function attach(file: File) {
    if (!data) return;
    if (file.size > 25 * 1024 * 1024) return setError(ct.tooBig);
    setBusy(true);
    setError("");
    try {
      const path = `${data.me.account_id}/chat/${conv.id}/${Date.now()}-${file.name.replace(/[^\w.-]+/g, "_")}`;
      const up = await supabase.storage.from("workforce").upload(path, file, { contentType: file.type || undefined });
      if (up.error) throw up.error;
      const { data: res, error: err } = await supabase.rpc("send_chat_message", {
        p_conversation_id: conv.id,
        p_body: text.trim(),
        p_attachment: { path, name: file.name, mime: file.type || null, size: file.size },
      });
      if (err || !res?.ok) throw err ?? new Error(res?.reason);
      setText("");
      refresh();
    } catch (e) {
      setError(friendly(e, t));
    } finally {
      setBusy(false);
    }
  }

  async function older() {
    const before = messages.at(-1)?.at;
    if (!before) return;
    const { data: res } = await supabase.rpc("chat_messages_page", { p_conversation_id: conv.id, p_before: before, p_limit: 60 });
    const page = (res?.messages as Message[]) ?? [];
    if (page.length < 60) setMore(false);
    setMessages((prev) => [...prev, ...page]);
  }

  async function send() {
    const body = text.trim();
    if (!body) return;
    setBusy(true);
    setError("");
    const { data: res, error: err } = await supabase.rpc("send_chat_message", { p_conversation_id: conv.id, p_body: body });
    setBusy(false);
    if (err || !res?.ok) return setError(err ? friendly(err, t) : t.error);
    setText("");
    refresh();
  }

  async function act(fn: string, args: Record<string, unknown>) {
    const { data: res, error: err } = await supabase.rpc(fn, args);
    if (err || !res?.ok) return setError(err ? friendly(err, t) : t.error);
    return res;
  }

  const chronological = [...messages].reverse();
  // Clinic channels stay; channels by position can be archived by managers (checked again by the server)
  const canArchive = conv.kind === "channel" && !!conv.job_role_id && (locationsWith("employees").length > 0 || locationsWith("schedule").length > 0);
  return (
    <div className="thread">
      <div className="row spread thread-head">
        <div>
          <h2>
            {conv.kind === "channel" ? "# " : ""}
            {conv.title}
          </h2>
          <span className="muted small">{conv.kind === "channel" ? ct.channel : conv.kind === "group" ? `${ct.group} · ${ct.members(conv.member_count ?? 0)}` : ct.direct}</span>
        </div>
        <div className="row wrap">
          {conv.kind !== "direct" && (
            <button
              type="button"
              className="link"
              onClick={async () => {
                if (members) return setMembers(null);
                const res = await act("chat_members_list", { p_conversation_id: conv.id });
                if (res) setMembers(res.people);
              }}
            >
              {ct.showMembers}
            </button>
          )}
          <button type="button" className="link" onClick={async () => { await act("set_chat_muted", { p_conversation_id: conv.id, p_muted: !conv.muted }); onChanged(); }}>
            {conv.muted ? ct.unmute : ct.mute}
          </button>
          {conv.kind === "group" && (
            <button type="button" className="link danger" onClick={async () => { if (await act("leave_group_chat", { p_conversation_id: conv.id })) onClosed(); }}>
              {ct.leave}
            </button>
          )}
          {canArchive && (
            <button type="button" className="link danger" onClick={async () => { if (await act("archive_channel", { p_conversation_id: conv.id })) onClosed(); }}>
              {ct.archive}
            </button>
          )}
        </div>
      </div>
      {members && <p className="small muted">{members.map((m) => m.name).join(", ")}</p>}
      <div className="messages" aria-live="polite">
        {more && messages.length >= 60 && (
          <button type="button" className="link small center" onClick={older}>
            {ct.older}
          </button>
        )}
        {chronological.length === 0 && <p className="muted small">{ct.noMessages}</p>}
        {chronological.map((m, i) => {
          const prev = chronological[i - 1];
          const newDay = !prev || new Date(prev.at).toDateString() !== new Date(m.at).toDateString();
          const showSender = conv.kind !== "direct" && !m.mine && (newDay || prev?.sender_id !== m.sender_id);
          return (
            <div key={m.id}>
              {newDay && <p className="day-sep">{fmt.day(m.at)}</p>}
              <div className={`msg ${m.mine ? "mine" : ""}`}>
                <div className="bubble">
                  {showSender && <span className="sender">{m.sender}</span>}
                  {!m.deleted && m.attachment && <Attachment a={m.attachment} />}
                  {(m.deleted || m.body) && <span className={m.deleted ? "deleted" : ""}>{m.deleted ? ct.deleted : m.body}</span>}
                  <span className="msg-time">
                    {fmt.time(m.at)}
                    {m.mine && !m.deleted && (
                      <button
                        type="button"
                        className="link tiny"
                        onClick={async () => {
                          if (window.confirm(ct.confirmDelete)) {
                            await act("delete_chat_message", { p_message_id: m.id });
                            refresh();
                          }
                        }}
                      >
                        {ct.deleteMessage}
                      </button>
                    )}
                  </span>
                </div>
              </div>
            </div>
          );
        })}
        <div ref={bottom} />
      </div>
      {error && <p className="error small">{error}</p>}
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <textarea
          aria-label={ct.typeMessage}
          placeholder={ct.typeMessage}
          value={text}
          rows={2}
          maxLength={4000}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        <label className="attach-btn" title={ct.attach}>
          📎
          <input
            type="file"
            aria-label={ct.attach}
            className="visually-hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) attach(f);
            }}
          />
        </label>
        <button type="submit" className="primary" disabled={busy || !text.trim()}>
          {ct.send}
        </button>
      </form>
    </div>
  );
}

function NewMessage({ onClose, onStarted }: { onClose: () => void; onStarted: (id: string) => void }) {
  const { t } = useSession();
  const ct = useChatText();
  useEscape(onClose);
  const [people, setPeople] = useState<Colleague[]>([]);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    supabase.rpc("chat_directory").then(({ data }) => setPeople((data as Colleague[]) ?? []));
  }, []);
  const query = q.trim().toLowerCase();
  const shown = people.filter((p) => !query || p.name.toLowerCase().includes(query) || (p.clinics ?? "").toLowerCase().includes(query));

  async function start() {
    const res =
      picked.length === 1
        ? await supabase.rpc("start_direct_chat", { p_person_id: picked[0] })
        : await supabase.rpc("create_group_chat", { p_title: name.trim(), p_person_ids: picked });
    if (res.error || !res.data?.ok) return setError(res.error ? friendly(res.error, t) : t.error);
    onStarted(res.data.id);
  }

  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog stack" role="dialog" aria-modal="true" aria-label={ct.newMessage} onClick={(e) => e.stopPropagation()}>
        <h2>{ct.newMessage}</h2>
        <input aria-label={ct.searchPeople} placeholder={ct.searchPeople} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        <div className="people-pick">
          {shown.map((p) => (
            <label key={p.id} className="check">
              <input type="checkbox" checked={picked.includes(p.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, p.id] : picked.filter((x) => x !== p.id))} />
              <span>
                {p.name} <span className="muted small">{p.clinics ?? ""}</span>
              </span>
            </label>
          ))}
        </div>
        {picked.length > 1 && (
          <label className="field" htmlFor="g-name">
            <span>{ct.groupName}</span>
            <input id="g-name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
        )}
        {error && <p className="error">{error}</p>}
        <div className="row">
          <button type="button" className="primary" disabled={!picked.length || (picked.length > 1 && !name.trim())} onClick={start}>
            {picked.length > 1 ? ct.createGroup(picked.length) : ct.startChat}
          </button>
          <button type="button" onClick={onClose}>
            {ct.cancel}
          </button>
        </div>
      </div>
    </div>
  );
}

function NewChannel({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string, existed: boolean) => void }) {
  const { t, lang, data, locationsWith } = useSession();
  const ct = useChatText();
  useEscape(onClose);
  const [title, setTitle] = useState("");
  const [loc, setLoc] = useState("");
  const [role, setRole] = useState("");
  const [error, setError] = useState("");
  if (!data) return null;
  const clinics = [...new Map([...locationsWith("employees"), ...locationsWith("schedule")].map((l) => [l.id, l])).values()];
  async function create() {
    const { data: res, error: err } = await supabase.rpc("create_channel", { p_title: title.trim(), p_location_id: loc || null, p_job_role_id: role || null });
    if (err) return setError(friendly(err, t));
    if (res?.ok) return onCreated(res.id, false);
    if (res?.reason === "exists") return onCreated(res.id, true);
    setError(t.error);
  }
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog stack" role="dialog" aria-modal="true" aria-label={ct.newChannel} onClick={(e) => e.stopPropagation()}>
        <h2>{ct.newChannel}</h2>
        <p className="small muted">{ct.channelHint}</p>
        <label className="field" htmlFor="ch-title">
          <span>{ct.channelTitle}</span>
          <input id="ch-title" maxLength={80} value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
        </label>
        <label className="field" htmlFor="ch-loc">
          <span>{ct.channelClinic}</span>
          <select id="ch-loc" value={loc} onChange={(e) => setLoc(e.target.value)}>
            <option value="">{ct.allClinics}</option>
            {clinics.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field" htmlFor="ch-role">
          <span>{ct.channelPosition}</span>
          <select id="ch-role" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="">{ct.allPositions}</option>
            {data.jobRoles.map((j) => (
              <option key={j.id} value={j.id}>
                {lang === "fr" ? j.name_fr : j.name_en}
              </option>
            ))}
          </select>
        </label>
        {error && <p className="error">{error}</p>}
        <div className="row">
          <button type="button" className="primary" disabled={!title.trim() || (!loc && !role)} onClick={create}>
            {ct.create}
          </button>
          <button type="button" onClick={onClose}>
            {ct.cancel}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- announcements

interface Sent {
  id: string;
  title: string;
  body: string;
  require_ack: boolean;
  created_at: string;
  author: string;
  recipients: number;
  delivered: number;
  read: number;
  acknowledged: number;
}
interface Receipt {
  person_id: string;
  name: string;
  push_sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  acknowledged_at: string | null;
}

function Announcements() {
  const { t, lang, data, locationsWith, isOwner } = useSession();
  const ct = useChatText();
  const fmt = useFmt();
  const empty = { title: "", body: "", companies: [] as string[], clinics: [] as string[], roles: [] as string[], people: [] as string[], ack: true };
  const [form, setForm] = useState(empty);
  const [people, setPeople] = useState<Colleague[]>([]);
  const [q, setQ] = useState("");
  const [sent, setSent] = useState<Sent[]>([]);
  const [open, setOpen] = useState<Record<string, Receipt[]>>({});
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const { data: list } = await supabase.rpc("sent_announcements");
    setSent((list as Sent[]) ?? []);
  }, []);
  useEffect(() => {
    load();
    supabase.rpc("chat_directory").then(({ data: d }) => setPeople((d as Colleague[]) ?? []));
  }, [load]);
  if (!data) return null;
  const clinics = isOwner ? data.locations : [...new Map([...locationsWith("employees"), ...locationsWith("schedule")].map((l) => [l.id, l])).values()];
  const companies = data.companies.filter((c) => isOwner || clinics.some((l) => l.company_id === c.id));
  const toggle = (key: "companies" | "clinics" | "roles" | "people", id: string) =>
    setForm({ ...form, [key]: form[key].includes(id) ? form[key].filter((x) => x !== id) : [...form[key], id] });
  const query = q.trim().toLowerCase();

  async function send() {
    setError("");
    setMsg("");
    const { data: res, error: err } = await supabase.rpc("send_announcement", {
      p_title: form.title.trim(),
      p_body: form.body.trim(),
      p_company_ids: form.companies,
      p_location_ids: form.clinics,
      p_job_role_ids: form.roles,
      p_person_ids: form.people,
      p_require_ack: form.ack,
    });
    if (err) return setError(friendly(err, t));
    if (!res?.ok) return setError(res?.reason === "no_recipients" ? ct.noRecipients : t.error);
    setMsg(ct.sentTo(res.recipients));
    setForm(empty);
    load();
  }

  async function details(a: Sent) {
    if (open[a.id]) {
      const { [a.id]: _gone, ...rest } = open;
      return setOpen(rest);
    }
    const { data: res } = await supabase.rpc("announcement_report", { p_announcement_id: a.id });
    if (res?.ok) setOpen({ ...open, [a.id]: res.people as Receipt[] });
  }

  async function exportReport(a: Sent) {
    const rows = open[a.id] ?? (((await supabase.rpc("announcement_report", { p_announcement_id: a.id })).data?.people as Receipt[]) ?? []);
    await saveWorkbook(
      [
        {
          name: a.title,
          header: [ct.person, ct.pushSent, ct.delivered, ct.read, ...(a.require_ack ? [ct.acknowledged] : [])],
          rows: rows.map((r) => [r.name, fmt.full(r.push_sent_at), fmt.full(r.delivered_at), fmt.full(r.read_at), ...(a.require_ack ? [fmt.full(r.acknowledged_at)] : [])]),
        },
      ],
      "annonce.xlsx",
    );
  }

  const group = (key: "companies" | "clinics" | "roles", title: string, items: { id: string; name: string }[]) =>
    items.length > 0 && (
      <fieldset className="checks">
        <legend className="small strong">{title}</legend>
        {items.map((i) => (
          <label key={i.id} className="check small">
            <input type="checkbox" checked={form[key].includes(i.id)} onChange={() => toggle(key, i.id)} />
            <span>{i.name}</span>
          </label>
        ))}
      </fieldset>
    );

  return (
    <div className="stack">
      <form
        className="card stack"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <h2>{ct.newAnnouncement}</h2>
        <label className="field" htmlFor="an-title">
          <span>{ct.title}</span>
          <input id="an-title" required maxLength={150} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
        </label>
        <label className="field" htmlFor="an-body">
          <span>{ct.body}</span>
          <textarea id="an-body" required rows={5} maxLength={4000} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
        </label>
        <span className="small strong">{ct.audience}</span>
        <span className="muted small">
          {form.companies.length + form.clinics.length + form.roles.length + form.people.length === 0 ? ct.everyoneYouManage : ""}
        </span>
        <div className="row wrap top">
          {group("companies", ct.employers, companies.map((c) => ({ id: c.id, name: c.legal_name })))}
          {group("clinics", ct.clinics, clinics.map((l) => ({ id: l.id, name: l.name })))}
          {group("roles", ct.positions, data.jobRoles.map((j) => ({ id: j.id, name: lang === "fr" ? j.name_fr : j.name_en })))}
          <fieldset className="checks people-fieldset">
            <legend className="small strong">{ct.people}</legend>
            <input aria-label={ct.searchPeople} placeholder={ct.searchPeople} value={q} onChange={(e) => setQ(e.target.value)} />
            <div className="people-pick small">
              {people
                .filter((p) => form.people.includes(p.id) || !query || p.name.toLowerCase().includes(query))
                .slice(0, 50)
                .map((p) => (
                  <label key={p.id} className="check small">
                    <input type="checkbox" checked={form.people.includes(p.id)} onChange={() => toggle("people", p.id)} />
                    <span>{p.name}</span>
                  </label>
                ))}
            </div>
          </fieldset>
        </div>
        <label className="check">
          <input type="checkbox" checked={form.ack} onChange={(e) => setForm({ ...form, ack: e.target.checked })} />
          <span>{ct.requireAck}</span>
        </label>
        {msg && <p className="notice">{msg}</p>}
        {error && <p className="error">{error}</p>}
        <div className="row">
          <button type="submit" className="primary" disabled={!form.title.trim() || !form.body.trim()}>
            {ct.sendAnnouncement}
          </button>
        </div>
      </form>

      <h2>{ct.sent}</h2>
      <p className="small muted">{ct.statusHelp}</p>
      {sent.length === 0 && <p className="muted">{ct.noAnnouncements}</p>}
      {sent.map((a) => (
        <article key={a.id} className="card stack">
          <div className="row spread">
            <strong>
              {a.title} {a.require_ack && <span className="tag">{ct.ackRequired}</span>}
            </strong>
            <span className="small muted">
              {fmt.full(a.created_at)} · {ct.by(a.author)}
            </span>
          </div>
          <p className="small pre">{a.body}</p>
          <p className="small strong">{ct.counts(a.recipients, a.delivered, a.read, a.require_ack ? a.acknowledged : null)}</p>
          <div className="row">
            <button type="button" className="link" onClick={() => details(a)}>
              {open[a.id] ? ct.hide : ct.details}
            </button>
            <button type="button" className="link" onClick={() => exportReport(a)}>
              {ct.exportExcel}
            </button>
          </div>
          {open[a.id] && (
            <table className="table small">
              <thead>
                <tr>
                  <th>{ct.person}</th>
                  <th>{ct.pushSent}</th>
                  <th>{ct.delivered}</th>
                  <th>{ct.read}</th>
                  {a.require_ack && <th>{ct.acknowledged}</th>}
                </tr>
              </thead>
              <tbody>
                {open[a.id].map((r) => (
                  <tr key={r.person_id} className={a.require_ack ? (r.acknowledged_at ? "" : "warn-row") : r.read_at ? "" : "warn-row"}>
                    <td>{r.name}</td>
                    <td>{fmt.full(r.push_sent_at)}</td>
                    <td>{fmt.full(r.delivered_at)}</td>
                    <td>{fmt.full(r.read_at)}</td>
                    {a.require_ack && <td>{fmt.full(r.acknowledged_at)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </article>
      ))}
    </div>
  );
}
