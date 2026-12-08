// Runs every query and server function the phone app uses, as real users, against the local backend.
import { createClient } from "@supabase/supabase-js";

const URL_ = "http://localhost:54321";
const problems = [];
const memory = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
};
async function client(email) {
  const sb = createClient(URL_, "local-anon", { auth: { storage: memory(), persistSession: true, autoRefreshToken: false } });
  if (email) {
    const a = await sb.auth.signInWithOtp({ email });
    if (a.error) problems.push(`otp ${email}: ${a.error.message}`);
    const v = await sb.auth.verifyOtp({ email, token: "123456", type: "email" });
    if (v.error) problems.push(`verify ${email}: ${v.error.message}`);
  }
  return sb;
}
async function check(label, p, expectOk = true) {
  const { data, error } = await p;
  if (error) problems.push(`${label}: ${error.message}`);
  else if (expectOk && data && typeof data === "object" && "ok" in data && !data.ok && !("accepted" in data)) problems.push(`${label}: ok=false ${JSON.stringify(data)}`);
  else if (data && typeof data === "object" && "accepted" in data && !data.accepted && expectOk) problems.push(`${label}: refused ${JSON.stringify(data)}`);
  console.log(`  ${error ? "✗" : "✓"} ${label}${error ? "" : `: ${JSON.stringify(data)?.slice(0, 140)}`}`);
  return data;
}

// ---- Marie, employee
const sb = await client("marie@example.com");
console.log("Marie (employee)");
const { data: { user } } = await sb.auth.getUser();
const me = (await check("persons me", sb.from("persons").select("*").eq("user_id", user.id).maybeSingle()));
const emps = await check("employments", sb.from("employments").select("id, company_id, job_role_id, employment_locations(location_id)").eq("person_id", me.id));
await check("locations", sb.from("locations").select("id, company_id, name, province, timezone, address, latitude, longitude, geofence_radius_m, early_punch_limit_min").order("name"));
await check("role_assignments", sb.from("role_assignments").select("role, company_id, location_id").eq("person_id", me.id));
await check("custom roles", sb.from("custom_role_assignments").select("location_id, custom_roles(name, permissions)").eq("person_id", me.id));
await check("job_roles", sb.from("job_roles").select("id, name_fr, name_en"));
const empIds = emps.map((e) => e.id);
const locIds = [...new Set(emps.flatMap((e) => e.employment_locations.map((x) => x.location_id)))];
await check("recent punches", sb.from("punches").select("id, location_id, kind, method, occurred_at, flags").eq("person_id", me.id).order("occurred_at", { ascending: false }).limit(12));
await check("next shift", sb.from("shifts").select("*").in("employment_id", empIds).gt("ends_at", new Date().toISOString()).neq("response", "declined").order("starts_at").limit(1));
const upcoming = await check("upcoming shifts", sb.from("shifts").select("*").in("employment_id", empIds).gt("ends_at", new Date().toISOString()).lt("starts_at", new Date(Date.now() + 56 * 864e5).toISOString()).order("starts_at"));
await check("published weeks", sb.from("schedule_weeks").select("location_id, week_start").eq("status", "published").in("location_id", locIds));
await check("my_swaps", sb.rpc("my_swaps"));
const open = await check("open shifts", sb.from("shifts").select("*").is("employment_id", null).in("location_id", locIds).gt("starts_at", new Date().toISOString()).order("starts_at").limit(30));
await check("my claims", sb.from("shift_claims").select("shift_id, status"));
await check("time off list", sb.from("time_off_requests").select("*").eq("person_id", me.id).order("start_date", { ascending: false }).limit(20));
await check("availability", sb.from("availability_rules").select("weekday, start_time, end_time, status").eq("person_id", me.id));
await check("corrections", sb.from("punch_corrections").select("id, location_id, kind, occurred_at, status, manager_note").eq("person_id", me.id).order("created_at", { ascending: false }).limit(10));
await check("has_pin", sb.rpc("has_pin"));
await check("set_my_pin", sb.rpc("set_my_pin", { p_pin: "4827" }));
await check("set_my_locale", sb.rpc("set_my_locale", { p_locale: "fr-CA" }));
await check("register_push_token", sb.rpc("register_push_token", { p_token: "ExponentPushToken[marie1234567890]", p_platform: "ios" }));
await check("punch_with_location (far away, refused expected)", sb.rpc("punch_with_location", { p_location_id: locIds[0], p_latitude: 45.0, p_longitude: -75.0, p_accuracy_m: 10, p_wifi_bssid: null, p_mocked: false }), false);
await check("punch_with_location (at clinic)", sb.rpc("punch_with_location", { p_location_id: locIds[0], p_latitude: 45.4765, p_longitude: -75.7013, p_accuracy_m: 10, p_wifi_bssid: null, p_mocked: false }));
// Keep leave fixtures away from the browser suite's next-week absences.
const fixtureDay = days => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
await check("request_time_off partial (old app versions)", sb.rpc("request_time_off", { p_type: "personal", p_start: fixtureDay(63), p_end: fixtureDay(63), p_start_time: "09:00", p_end_time: "11:00", p_note: null }));
const leaveTypes = await check("leave types", sb.from("leave_types").select("id, name_fr, name_en, category").eq("active", true).order("sort"));
await check("request_leave with private reason", sb.rpc("request_leave", { p_leave_type_id: leaveTypes[0].id, p_start: fixtureDay(70), p_end: fixtureDay(74), p_start_time: null, p_end_time: null, p_reason: "Voyage" }));
await check("my reasons", sb.from("time_off_reasons").select("request_id, reason"));
await check("one-off unavailable range", sb.from("availability_exceptions").insert({ person_id: me.id, date: "2026-12-21", end_date: "2026-12-23", kind: "unavailable" }));
await check("one-off extra availability", sb.from("availability_exceptions").insert({ person_id: me.id, date: "2026-12-26", start_time: "09:00", end_time: "13:00", kind: "available" }));
await check("my one-offs", sb.from("availability_exceptions").select("*").eq("person_id", me.id));
await check("my_offers", sb.rpc("my_offers"));
await check("delete pending availability", sb.from("availability_rules").delete().eq("person_id", me.id).eq("status", "pending"));
await check("insert availability (alternating weeks, effective dates, clinics)", sb.from("availability_rules").insert([
  { person_id: me.id, weekday: 1, start_time: "09:00", end_time: "17:00", effective_from: "2026-12-07", every_weeks: 2, anchor_week: "2026-12-07", location_ids: locIds.slice(0, 1) },
  { person_id: me.id, weekday: 3, start_time: "00:00", end_time: "23:59", effective_from: "2026-12-07", kind: "unavailable" },
], { defaultToNull: false }));
await check("request_punch_correction", sb.rpc("request_punch_correction", { p_location_id: locIds[0], p_kind: "out", p_occurred_at: new Date(Date.now() - 3 * 3600e3).toISOString(), p_reason: "Forgot" }));
const future = upcoming.find((s) => Date.parse(s.starts_at) > Date.now());
if (future) {
  await check("respond_to_shift confirmed", sb.rpc("respond_to_shift", { p_shift_id: future.id, p_response: "confirmed" }), false);
  const cands = await check("swap_candidates", sb.rpc("swap_candidates", { p_shift_id: future.id }), false);
  console.log("    colleagues:", cands?.colleagues?.map((c) => c.first_name));
}
if (open?.length) await check("claim_open_shift", sb.rpc("claim_open_shift", { p_shift_id: open[0].id }), false);
await check("unregister_push_token", sb.rpc("unregister_push_token", { p_token: "ExponentPushToken[marie1234567890]" }));

// Docs tab (policies, forms, training, surveys) and break punches
await check("my_punch_state", sb.rpc("my_punch_state"));
const docs = await check("my_documents", sb.rpc("my_documents"));
await check("forms (phone query)", sb.from("form_templates").select("id, title, description, fields, location_ids").eq("active", true).order("title"));
await check("my_surveys", sb.rpc("my_surveys"));
await check("my_courses", sb.rpc("my_courses"));
if (docs?.length) {
  const opened = await check("open_document", sb.rpc("open_document", { p_document_id: docs[0].id, p_platform: "ios" }));
  const link = await check("signed link (as the phone asks)", sb.storage.from("workforce").createSignedUrl(opened.path, 600, { download: false }));
  const file = link ? await fetch(link.signedUrl) : null;
  if (!file?.ok) problems.push("policy file didn't download from the signed link");
  else console.log(`  ✓ policy file downloaded (${(await file.arrayBuffer()).byteLength} bytes)`);
} else problems.push("no policy for Marie (run manager_nov28.py first)");
// Chat tab
const chats = await check("my_conversations", sb.rpc("my_conversations"));
await check("chat_badge", sb.rpc("chat_badge"));
await check("my_announcements", sb.rpc("my_announcements"));
await check("my_notification_settings", sb.rpc("my_notification_settings"));
await check("chat_directory", sb.rpc("chat_directory"));
const clinicChannel = chats?.find((c) => c.kind === "channel" && !c.job_role_id);
if (clinicChannel) {
  await check("send_chat_message", sb.rpc("send_chat_message", { p_conversation_id: clinicChannel.id, p_body: "Test depuis l'app" }));
  await check("chat_messages_page", sb.rpc("chat_messages_page", { p_conversation_id: clinicChannel.id, p_before: null, p_limit: 60 }));
  await check("mark_chat_read", sb.rpc("mark_chat_read", { p_conversation_id: clinicChannel.id }));
} else problems.push("Marie has no clinic channel");
const photoPath = `${me.account_id}/forms/${me.id}/phone-${Date.now()}.jpg`;
await check("photo upload from the phone (ArrayBuffer)", sb.storage.from("workforce").upload(photoPath, new Uint8Array([255, 216, 255, 224, 1, 2, 3]).buffer, { contentType: "image/jpeg" }));

// ---- Phase 4 on the phone: my file, signing, evaluations, quizzes, badges, recognition
console.log("Marie (my file, quizzes, badges)");
await check("my_hr_todo", sb.rpc("my_hr_todo"));
await check("my_records", sb.rpc("my_records"));
await check("my_evaluations", sb.rpc("my_evaluations"));
const licPath = `${me.account_id}/people/${me.id}/${Date.now()}-cpr.jpg`;
await check("upload to my file (ArrayBuffer)", sb.storage.from("workforce").upload(licPath, new Uint8Array([255, 216, 255, 224, 9, 9]).buffer, { contentType: "image/jpeg" }));
const sub = await check("submit_my_record", sb.rpc("submit_my_record", { p_category: "cpr", p_title: "Carte RCR 2027", p_storage_path: licPath, p_file_name: "cpr.jpg", p_mime_type: "image/jpeg", p_size_bytes: 6, p_expires_on: "2027-11-30" }));
await check("my pending upload readable (signed link)", sb.storage.from("workforce").createSignedUrl(licPath, 600));
const tonyHr = await client("tony@example.com");
const toSign = await check("add_person_record (manager, to sign)", tonyHr.rpc("add_person_record", { p_person_id: me.id, p_category: "other", p_title: "Politique cellulaire", p_body: "Pas de cellulaire en salle de traitement.", p_requires_signature: true }));
await check("sign_person_record", sb.rpc("sign_person_record", { p_id: toSign.id, p_name: "Marie Tremblay", p_signature: "M10 10 L50 60 L90 20", p_device: "ios 18", p_comment: null }));
await check("review_person_record (manager)", tonyHr.rpc("review_person_record", { p_id: sub.id, p_approve: true, p_note: null, p_credential_id: null }));
await check("my_courses (with quizzes)", sb.rpc("my_courses"));
const myQuiz = await check("save_my_quiz", sb.rpc("save_my_quiz", { p_id: null, p_title: "Quiz du téléphone", p_description: null, p_questions: [{ id: "a", type: "truefalse", question: "Vrai ?", choices: ["Vrai", "Faux"], answer: 0, explanation: null }] }));
await check("my_authored_quizzes", sb.rpc("my_authored_quizzes"));
await check("review_quiz (manager)", tonyHr.rpc("review_quiz", { p_id: myQuiz.id, p_approve: true, p_note: null }));
const started = await check("start_quiz", sb.rpc("start_quiz", { p_course_id: myQuiz.id }));
await check("answer_quiz", sb.rpc("answer_quiz", { p_attempt_id: started.attempt_id, p_question_id: started.questions[0].id, p_answer: [0] }));
await check("finish_quiz", sb.rpc("finish_quiz", { p_attempt_id: started.attempt_id }));
await check("my_badges", sb.rpc("my_badges"));
const coworkers = await check("kudos_people", sb.rpc("kudos_people"));
if (coworkers?.length) await check("give_kudos", sb.rpc("give_kudos", { p_to: coworkers[0].id, p_kind: "team_spirit", p_note: "Merci!" }));
else problems.push("Marie has no coworkers to recognize");
await check("set_notification_settings (share badges off)", sb.rpc("set_notification_settings", { p_share_badges: false }));
await check("set_notification_settings (share badges on)", sb.rpc("set_notification_settings", { p_share_badges: true }));
await check("my_access", sb.rpc("my_access"));
await check("my_profile", sb.rpc("my_profile"));
const prof = await check("update_my_profile", sb.rpc("update_my_profile", { p: { phone: "819-555-0110", city: "Gatineau", emergency_name: "Jean Tremblay", emergency_phone: "819-555-0111", birthday_month: 7, birthday_day: 14, share_birthday: true } }));
if (prof?.ok !== true) problems.push(`update_my_profile: ${JSON.stringify(prof)}`);
const ns = await check("my_notification_settings", sb.rpc("my_notification_settings"));
if (ns?.share_badges !== true || ns?.chat_push === undefined) problems.push(`notification settings: ${JSON.stringify(ns)}`);

// ---- Dec 8: banks, checklists, feedback, office requests, events, chat photo, multi-day leave
console.log("Marie (Dec 8)");
await check("my_balances", sb.rpc("my_balances"));
await check("my_punch_state (auto_out_at)", sb.rpc("my_punch_state"));
const lists = await check("my_task_lists", sb.rpc("my_task_lists", { p_location_id: locIds[0] }));
if (lists?.length) {
  const l = lists[0];
  const answers = Object.fromEntries(l.items.map((i) => [i.id, i.type === "check" ? "true" : i.type === "yesno" ? "yes" : i.type === "number" ? String(i.min ?? 1) : "ok"]));
  await check("save_task_run (done)", sb.rpc("save_task_run", { p_list_id: l.id, p_run_id: null, p_answers: answers, p_complete: true }));
}
await check("my_pending_feedback", sb.rpc("my_pending_feedback"));
const help = await check("create_help_request", sb.rpc("create_help_request", { p_location_id: locIds[0], p_category: "supplies", p_title: "Gants M", p_body: "Plus de gants taille M", p_urgency: "normal" }));
await check("my help requests", sb.from("help_requests").select("*").eq("person_id", me.id));
if (help?.id) await check("comment_help_request", sb.rpc("comment_help_request", { p_id: help.id, p_body: "Merci" }));
const events = await check("my_events", sb.rpc("my_events"));
if (events?.length) await check("respond_event", sb.rpc("respond_event", { p_id: events[0].id, p_response: "yes" }));
const lt = (await sb.from("leave_types").select("id, category").eq("active", true)).data?.find((x) => x.category === "personal");
await check("request_leave (several days, with times)", sb.rpc("request_leave", { p_leave_type_id: lt.id, p_start: fixtureDay(84), p_end: fixtureDay(86), p_start_time: "13:00", p_end_time: "12:00", p_reason: null }), false);
// Colleagues' person rows are private: their names come from the chat directory.
const julieId = (await sb.rpc("chat_directory")).data?.find((c) => c.name.startsWith("Julie"))?.id;
const dm = await check("start_direct_chat (Julie)", sb.rpc("start_direct_chat", { p_person_id: julieId }));
await check("colleague contact details stay private", sb.from("persons").select("email, phone").eq("id", julieId).then((r) => (r.data?.length ? { data: null, error: { message: "Julie's contact details are readable" } } : r)));
if (dm?.id) {
  const path = `${me.account_id}/chat/${dm.id}/${Date.now()}-photo.jpg`;
  const up = await sb.storage.from("workforce").upload(path, new Uint8Array([255, 216, 255, 224]), { contentType: "image/jpeg" });
  if (up.error) problems.push(`chat photo upload: ${up.error.message}`);
  await check("send_chat_message (photo)", sb.rpc("send_chat_message", { p_conversation_id: dm.id, p_body: "", p_attachment: { path, name: "photo.jpg", mime: "image/jpeg", size: 4 } }));
  const page = await check("chat_messages_page (photo)", sb.rpc("chat_messages_page", { p_conversation_id: dm.id, p_before: null, p_limit: 5 }));
  if (!page?.messages?.[0]?.attachment) problems.push("chat photo not returned");
  const signed = await sb.storage.from("workforce").createSignedUrl(path, 60);
  if (signed.error) problems.push(`chat photo signed url: ${signed.error.message}`);
}

// ---- Tony on the phone (manager tools)
console.log("Tony (manager tools)");
const t = await client("tony@example.com");
await check("update clinic position", t.from("locations").update({ latitude: 45.4766, longitude: -75.7012 }).eq("id", locIds[0]));
await check("add wifi", t.from("location_wifi").upsert({ location_id: locIds[0], ssid: "Clinique", bssid: "aa:bb:cc:dd:ee:ff" }, { onConflict: "location_id,bssid", ignoreDuplicates: true }));
await check("add wifi again (no duplicate)", t.from("location_wifi").upsert({ location_id: locIds[0], ssid: "Clinique", bssid: "aa:bb:cc:dd:ee:ff" }, { onConflict: "location_id,bssid", ignoreDuplicates: true }));

// ---- Clinic iPad
console.log("iPad (kiosk)");
const k = createClient(URL_, "local-anon", { auth: { storage: memory(), autoRefreshToken: false } });
await check("anonymous sign-in", k.auth.signInAnonymously());
const pair = await check("kiosk_request_pairing", k.rpc("kiosk_request_pairing"));
await check("kiosk_me before", k.rpc("kiosk_me"), false);
await check("kiosk_approve_pairing (manager)", t.rpc("kiosk_approve_pairing", { p_code: pair.code, p_location_id: locIds[0], p_name: "iPad accueil" }));
await check("kiosk_me after", k.rpc("kiosk_me"));
const code = await check("kiosk_current_code", k.rpc("kiosk_current_code", { p_location_id: locIds[0] }));
await check("kiosk_identify (Marie's PIN: choices)", k.rpc("kiosk_identify", { p_pin: "4827" }));
await check("kiosk_punch wrong PIN", k.rpc("kiosk_punch", { p_pin: "0000" }), false);
await check("kiosk_punch Marie's PIN", k.rpc("kiosk_punch", { p_pin: "4827" }));
await check("punch_with_qr (Marie)", sb.rpc("punch_with_qr", { p_location_id: locIds[0], p_code: code.code }));

console.log(`\n${problems.length} problem(s)`);
for (const p of problems) console.log("  -", p);
if (problems.length) process.exitCode = 1;
