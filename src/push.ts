/**
 * Phone notifications (Firebase Cloud Messaging): a private message or an invitation reaches the friend's phone, the
 * app open or not (the app draws it: its logo, the sender, the text). Needs the Firebase service account:
 * service-account.json next to package.json, or FIREBASE_SERVICE_ACCOUNT (its JSON). Without one nothing is pushed.
 */
import { existsSync, readFileSync } from "node:fs";
import { cert, initializeApp, type App } from "firebase-admin/app";
import { getMessaging, type Messaging } from "firebase-admin/messaging";

let admin: App | null | undefined;
let messaging: Messaging | null | undefined;

/** Firebase with the service account (null without one): notifications, and deleting a player's login. */
export function firebaseAdmin() {
  if (admin !== undefined) return admin;
  const json = process.env.FIREBASE_SERVICE_ACCOUNT
    ?? (existsSync("service-account.json") ? readFileSync("service-account.json", "utf8") : "");
  return (admin = json ? initializeApp({ credential: cert(JSON.parse(json)) }, "push") : null);
}

function fcm() {
  if (messaging !== undefined) return messaging;
  const app = firebaseAdmin();
  messaging = app ? getMessaging(app) : null;
  if (!messaging) console.warn("push: no Firebase service account, no notifications");
  return messaging;
}

const GONE = ["messaging/registration-token-not-registered", "messaging/invalid-registration-token"];

/**
 * Sends [data] to these phones (a data message: the app shows it). Answers the tokens that are dead (app removed…).
 * (FCM refuses some keys in data, "from" among them.)
 */
export async function pushTo(tokens: string[], data: Record<string, string>, ttl = 3_600_000): Promise<string[]> {
  const m = fcm();
  if (!m || tokens.length === 0) return [];
  const sent = await m.sendEachForMulticast({ tokens, data, android: { priority: "high", ttl } });
  return sent.responses.flatMap((r, i) => (!r.success && GONE.includes(r.error?.code ?? "") ? [tokens[i]] : []));
}
