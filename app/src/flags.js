// Build-time feature flags controlled via VITE_FLAG_* environment variables.
// Set a flag to "false" in Cloudflare Pages / .env to disable it instantly on rebuild.
const on = (val, fallback = true) =>
  val === undefined || val === "" ? fallback : String(val).toLowerCase() !== "false";

export const FLAGS = {
  RECORD_LIVE: on(import.meta.env.VITE_FLAG_RECORD, true),
  FANTASY_LIVE: on(import.meta.env.VITE_FLAG_FANTASY, true),
  LIVE_CARD: on(import.meta.env.VITE_FLAG_LIVE_CARD, true),
};
