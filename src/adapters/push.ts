import type { FastifyBaseLogger } from "fastify";

/** One phone notification. `data` reaches the app, which uses it to open the right screen. */
export interface PushMessage {
  /** The OneSignal subscription id of one app install. */
  to: string;
  title: string;
  body: string;
  data: Record<string, string>;
  /** Rings until noticed: a new delivery offer. Only the rider app uses it. */
  urgent?: boolean;
  /** With `urgent`: the app on this phone draws the alert itself, over the whole screen. */
  fullScreen?: boolean;
}

export interface PushSender {
  /** Answers with the installs that no longer exist (the app was removed), so they can be forgotten. Never throws. */
  send(messages: PushMessage[]): Promise<string[]>;
}

export interface OneSignalSettings {
  appId: string;
  apiKey: string;
}

const ONESIGNAL_URL = "https://api.onesignal.com/notifications?c=push";
/** OneSignal takes up to 20,000 installs per notification. */
const BATCH = 20_000;
const TIMEOUT_MS = 10_000;

interface Answer {
  id?: string;
  /** An object naming installs that don't exist, or a list of messages when nothing was sent. */
  errors?: { invalid_player_ids?: string[] } | string[];
}

/** Sends through OneSignal. Messages that differ only in `to` go out as one notification. */
class OneSignalPush implements PushSender {
  constructor(
    private readonly settings: OneSignalSettings,
    private readonly log: FastifyBaseLogger,
  ) {}

  async send(messages: PushMessage[]): Promise<string[]> {
    const groups = new Map<string, { message: PushMessage; to: string[] }>();
    for (const message of messages) {
      const key = JSON.stringify([message.title, message.body, message.data]);
      const group = groups.get(key) ?? { message, to: [] };
      group.to.push(message.to);
      groups.set(key, group);
    }

    const gone: string[] = [];
    for (const { message, to } of groups.values()) {
      for (let i = 0; i < to.length; i += BATCH) {
        gone.push(...(await this.post(message, to.slice(i, i + BATCH))));
      }
    }
    return gone;
  }

  private async post(message: PushMessage, to: string[]): Promise<string[]> {
    try {
      const response = await fetch(ONESIGNAL_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Key ${this.settings.apiKey}` },
        body: JSON.stringify({
          app_id: this.settings.appId,
          target_channel: "push",
          include_subscription_ids: to,
          headings: { en: message.title },
          contents: { en: message.body },
          data: message.data,
          priority: 10,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const answer = (await response.json().catch(() => null)) as Answer | null;
      if (!response.ok) {
        this.log.warn({ status: response.status, errors: answer?.errors }, "Push notifications not accepted");
        return [];
      }
      if (Array.isArray(answer?.errors)) {
        this.log.debug({ errors: answer.errors }, "Push notification reached no one");
        return [];
      }
      return answer?.errors?.invalid_player_ids ?? [];
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "Push notifications not sent");
      return [];
    }
  }
}

const EXPO_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_BATCH = 100;

/** The Ruxstar Delivery app's iPhones, through Expo's push service. Its tokens carry no secret and need no key here. */
class ExpoPush implements PushSender {
  constructor(private readonly log: FastifyBaseLogger) {}

  async send(messages: PushMessage[]): Promise<string[]> {
    const mine = messages.filter((m) => m.to.startsWith("ExponentPushToken["));
    const gone: string[] = [];
    for (let i = 0; i < mine.length; i += EXPO_BATCH) gone.push(...(await this.post(mine.slice(i, i + EXPO_BATCH))));
    return gone;
  }

  private async post(batch: PushMessage[]): Promise<string[]> {
    try {
      const response = await fetch(EXPO_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(
          batch.map(({ to, title, body, data, urgent }) => ({
            to,
            title,
            body,
            data,
            priority: "high",
            ...(urgent ? { channelId: "offers", sound: "offer.wav", ttl: 600 } : { channelId: "default", sound: "default" }),
          })),
        ),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const answer = (await response.json().catch(() => null)) as { data?: { status: string; details?: { error?: string } }[] } | null;
      if (!response.ok || !Array.isArray(answer?.data)) {
        this.log.warn({ status: response.status }, "Rider notifications not accepted");
        return [];
      }
      // Tickets come back in the order the messages were sent.
      return answer.data.flatMap((t, i) => (t.details?.error === "DeviceNotRegistered" && batch[i] ? [batch[i].to] : []));
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "Rider notifications not sent");
      return [];
    }
  }
}

/** Cloud Run answers here with the project and a short-lived token of the service's own account, so no key is kept anywhere. */
const METADATA_URL = "http://metadata.google.internal/computeMetadata/v1";

/**
 * The Ruxstar Delivery app's Android phones, straight through Firebase. Android shows it on the app's own channel,
 * which rings, even when the app is closed; `data` is in the shape expo-notifications reads when it is tapped.
 */
class FirebasePush implements PushSender {
  private access: { project: string; token: string; until: number } | null = null;

  constructor(private readonly log: FastifyBaseLogger) {}

  async send(messages: PushMessage[]): Promise<string[]> {
    const mine = messages.filter((m) => !m.to.startsWith("ExponentPushToken["));
    if (!mine.length) return [];
    try {
      const { project, token } = await this.authorize();
      const url = `https://fcm.googleapis.com/v1/projects/${project}/messages:send`;
      return (await Promise.all(mine.map((m) => this.post(url, token, m)))).flat();
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "Rider notifications not sent");
      return [];
    }
  }

  private async authorize() {
    if (this.access && this.access.until > Date.now()) return this.access;
    const read = async (path: string) => {
      const response = await fetch(`${METADATA_URL}/${path}`, { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) throw new Error(`Google account not available (${response.status})`);
      return response.text();
    };
    const [project, answer] = await Promise.all([read("project/project-id"), read("instance/service-accounts/default/token")]);
    const { access_token, expires_in } = JSON.parse(answer) as { access_token: string; expires_in: number };
    this.access = { project, token: access_token, until: Date.now() + (expires_in - 60) * 1000 };
    return this.access;
  }

  private async post(url: string, token: string, { to, title, body, data, urgent, fullScreen }: PushMessage): Promise<string[]> {
    // Without a `notification` Android shows nothing by itself and wakes the app's own alert instead.
    const own = urgent && fullScreen;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          message: {
            token: to,
            ...(own ? {} : { notification: { title, body } }),
            data: { title, message: body, body: JSON.stringify(data), ...(own ? { alert: "offer", channelId: "offers" } : {}) },
            android: {
              priority: "HIGH",
              ...(urgent ? { ttl: "600s" } : {}),
              ...(own ? {} : { notification: urgent ? { channel_id: "offers", sound: "offer" } : { channel_id: "default", sound: "default" } }),
            },
          },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) return [];
      const answer = (await response.json().catch(() => null)) as { error?: { details?: { errorCode?: string }[] } } | null;
      const code = answer?.error?.details?.find((d) => d.errorCode)?.errorCode;
      if (code === "UNREGISTERED") return [to];
      this.log.warn({ status: response.status, code }, "Rider notification not accepted");
      return [];
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "Rider notification not sent");
      return [];
    }
  }
}

export function createRiderPush(log: FastifyBaseLogger): PushSender {
  const senders = [new ExpoPush(log), new FirebasePush(log)];
  return { send: async (messages) => (await Promise.all(senders.map((s) => s.send(messages)))).flat() };
}

/** Without OneSignal keys, phones get nothing; everything else works the same. */
class NoPush implements PushSender {
  async send(): Promise<string[]> {
    return [];
  }
}

export function createPushSender(settings: OneSignalSettings | null, log: FastifyBaseLogger): PushSender {
  if (!settings) {
    log.info("Phone notifications are off: ONESIGNAL_APP_ID and ONESIGNAL_API_KEY are not set");
    return new NoPush();
  }
  return new OneSignalPush(settings, log);
}
