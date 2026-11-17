const $ = (id) => document.getElementById(id);
const status = (text) => ($("status").textContent = text);

/**
 * When the Cloudflare Access session lapses, Access answers with a redirect to
 * its login page, which fetch follows into a CORS failure. Surface that plainly.
 */
async function adminApi(path, init = {}) {
  let res;
  try {
    res = await fetch(`/admin${path}`, { ...init, headers: { "content-type": "application/json" } });
  } catch {
    throw new Error("Session expired — reload the app to sign in again.");
  }
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

const deviceName = () => {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Macintosh/.test(ua)) return "Mac";
  return "Browser";
};
const base64UrlToBytes = (value) =>
  Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const when = (iso) => (iso ? new Date(iso).toLocaleString() : "never");

let config;
let registration;

async function renderDevices() {
  const devices = await adminApi("/devices");
  $("devices").replaceChildren(
    ...devices.map((d) => {
      const li = document.createElement("li");
      li.innerHTML = `<div><strong></strong><div class="muted"></div></div><button class="danger">Remove</button>`;
      li.querySelector("strong").textContent = d.name;
      li.querySelector(".muted").textContent = `Added ${when(d.createdAt)} · last push ${when(d.lastPushAt)}`;
      li.querySelector("button").onclick = async () => {
        if (!confirm(`Remove ${d.name}? It stops receiving notifications.`)) return;
        await adminApi(`/devices/${d.id}`, { method: "DELETE" });
        renderDevices();
      };
      return li;
    }),
  );
  if (!devices.length) $("devices").innerHTML = `<li class="muted">No devices yet.</li>`;
}

async function renderHistory() {
  const history = await adminApi("/notifications");
  $("history").replaceChildren(
    ...history.map((n) => {
      const li = document.createElement("li");
      li.innerHTML = `<div><strong></strong><div class="history-body"></div><div class="muted"><span></span> <span></span></div></div>`;
      li.querySelector("strong").textContent = n.title;
      const body = li.querySelector(".history-body");
      body.textContent = n.body ?? "";
      if (n.url) {
        const link = document.createElement("a");
        link.href = n.url;
        link.textContent = n.url;
        body.append(n.body ? document.createElement("br") : "", link);
      }
      const [meta, delivery] = li.querySelectorAll(".muted span");
      meta.textContent = `${when(n.createdAt)} · ${n.source} ·`;
      delivery.textContent = `sent to ${n.sent}${n.failed ? `, ${n.failed} failed` : ""}`;
      if (n.failed || !n.sent) delivery.className = "history-failed";
      return li;
    }),
  );
  if (!history.length) $("history").innerHTML = `<li class="muted">Nothing sent yet.</li>`;
}

async function renderKeys() {
  const keys = await adminApi("/keys");
  $("keys").replaceChildren(
    ...keys.map((k) => {
      const li = document.createElement("li");
      li.innerHTML = `<div><strong></strong> <code></code><div class="muted"></div></div><button class="danger">Revoke</button>`;
      li.querySelector("strong").textContent = k.name;
      li.querySelector("code").textContent = `${k.keyPrefix}…`;
      li.querySelector(".muted").textContent = `Created ${when(k.createdAt)} · last used ${when(k.lastUsedAt)}`;
      li.querySelector("button").onclick = async () => {
        if (!confirm(`Revoke ${k.name}? Anything using it stops working immediately.`)) return;
        await adminApi(`/keys/${k.id}`, { method: "DELETE" });
        renderKeys();
      };
      return li;
    }),
  );
}

$("create-key").onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const { key } = await adminApi("/keys", { method: "POST", body: JSON.stringify({ name: form.name.value }) });
  form.reset();
  const box = document.createElement("div");
  box.className = "new-key";
  box.innerHTML = `<div class="muted">Copy this key now — it is not shown again.</div><pre></pre><button class="secondary">Copy</button>`;
  box.querySelector("pre").textContent = key;
  box.querySelector("button").onclick = async () => {
    await navigator.clipboard.writeText(key);
    box.querySelector("button").textContent = "Copied";
  };
  $("new-key").replaceChildren(box);
  renderKeys();
};

async function refreshDeviceStatus() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    $("setup").disabled = true;
    $("test").disabled = true;
    return status(
      "Push isn't available in this browser. On iPhone: Share → Add to Home Screen, then open Notify from the Home Screen icon.",
    );
  }
  const subscription = await registration.pushManager.getSubscription();
  if (Notification.permission === "denied") return status("Notifications are blocked for this app in Settings.");
  status(subscription ? "This device is receiving notifications." : "This device is not set up yet.");
  $("setup").textContent = subscription ? "Re-register this device" : "Set up notifications";
}

$("setup").onclick = async () => {
  $("setup").disabled = true;
  try {
    // First await on purpose: iOS only prompts in direct response to the tap.
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return status(`Permission ${permission}.`);
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToBytes(config.vapidPublicKey),
    });
    await adminApi("/devices", {
      method: "POST",
      body: JSON.stringify({ name: deviceName(), subscription: subscription.toJSON() }),
    });
    await Promise.all([refreshDeviceStatus(), renderDevices()]);
  } catch (error) {
    console.error(error);
    status(`Setup failed: ${error.message}`);
  } finally {
    $("setup").disabled = false;
  }
};

$("test").onclick = async () => {
  try {
    const { sent, failed } = await adminApi("/test", { method: "POST" });
    status(`Test sent to ${sent} device(s)${failed ? `, ${failed} failed` : ""}.`);
    renderDevices();
    renderHistory();
  } catch (error) {
    status(error.message);
  }
};

$("usage").textContent = `Your keys only reach your devices.

curl -X POST ${location.origin}/api/notify \\
  -H "Authorization: Bearer <key>" \\
  -H "Content-Type: application/json" \\
  -d '{"title":"Hello","body":"From curl","url":"https://example.com"}'

MCP (Streamable HTTP): ${location.origin}/mcp
  header  Authorization: Bearer <key>
  tool    send_notification { title, body?, url? }`;

try {
  if ("serviceWorker" in navigator) registration = await navigator.serviceWorker.register("/sw.js");
  config = await adminApi("/config");
  $("who").textContent = config.email;
  await Promise.all([refreshDeviceStatus(), renderDevices(), renderKeys(), renderHistory()]);
} catch (error) {
  console.error(error);
  status(error.message);
}
