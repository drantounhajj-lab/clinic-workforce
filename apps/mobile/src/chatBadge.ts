import { useEffect, useState } from "react";
import { AppState } from "react-native";
import * as Notifications from "expo-notifications";
import { supabase } from "./supabase";

// Unread messages + announcements to open, shown on the Chat tab.
const listeners = new Set<() => void>();

/** Ask the tab badge to refresh (after reading, muting, acknowledging...). */
export function requestBadgeRefresh() {
  listeners.forEach((l) => l());
}

export function useChatBadge(personId: string | undefined) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!personId) return;
    let alive = true;
    const run = async () => {
      const { data } = await supabase.rpc("chat_badge");
      if (alive && data) setCount((data.messages ?? 0) + (data.announcements ?? 0));
    };
    run();
    listeners.add(run);
    const timer = setInterval(run, 30000);
    const app = AppState.addEventListener("change", (s) => s === "active" && run());
    const received = Notifications.addNotificationReceivedListener(() => run());
    return () => {
      alive = false;
      listeners.delete(run);
      clearInterval(timer);
      app.remove();
      received.remove();
    };
  }, [personId]);
  return count;
}
