// web-push 4 is ESM and ships no types; @types/web-push targets 3.x.
declare module "web-push" {
  export class WebPushError extends Error {
    statusCode: number;
    body: string;
  }
  export function setVapidDetails(subject: string, publicKey: string, privateKey: string): void;
  export function generateVAPIDKeys(): { publicKey: string; privateKey: string };
  export function sendNotification(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string,
    options?: { TTL?: number; urgency?: "very-low" | "low" | "normal" | "high" },
  ): Promise<{ statusCode: number }>;
}
