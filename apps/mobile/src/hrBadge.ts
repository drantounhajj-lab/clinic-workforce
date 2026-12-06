import * as Notifications from "expo-notifications";
import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { supabase } from "./supabase";

// What waits on the employee (documents to sign, evaluations, required training), shown on the Docs tab.
const listeners = new Set<() => void>();

/** Ask the tab badge to refresh (after signing, acknowledging, finishing a quiz...). */
export function requestHrRefresh() {
  listeners.forEach((l) => l());
}

export function useHrBadge(personId: string | undefined) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!personId) return;
    let alive = true;
    const run = async () => {
      const { data } = await supabase.rpc("my_hr_todo");
      if (alive && data) setCount((data.to_sign ?? 0) + (data.evaluations ?? 0) + (data.training ?? 0));
    };
    run();
    listeners.add(run);
    const timer = setInterval(run, 120000);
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
