// Test-only stand-in for expo-secure-store in the phone's web build (the real module has no web version).
// Used only when the web build is made with E2E_SHIMS=1 (see apps/mobile/metro.config.js).
const prefix = "e2e-secure:";
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 6;
export async function setItemAsync(key, value) { window.localStorage.setItem(prefix + key, value); }
export async function getItemAsync(key) { return window.localStorage.getItem(prefix + key); }
export async function deleteItemAsync(key) { window.localStorage.removeItem(prefix + key); }
export async function isAvailableAsync() { return true; }
