// RFC 8291 / RFC 8188 (one aes128gcm record) and RFC 8292 (ES256).
// Network egress belongs to the private registry, never to the crypto layer.
const encoder = new TextEncoder();
const algorithm = { name: "ECDH", namedCurve: "P-256" };
const signature = { name: "ECDSA", hash: "SHA-256" };
const encode = (bytes) => Buffer.from(bytes).toString("base64url");

export function decodePushKey(value, size) {
  if (
    typeof value !== "string" ||
    value.length > 128 ||
    !/^[a-zA-Z0-9_-]+$/.test(value)
  )
    throw Error("Invalid push key");
  const raw = Buffer.from(value, "base64url");
  if (raw.length !== size || encode(raw) !== value)
    throw Error("Invalid push key");
  return raw;
}

export function applePushEndpoint(value) {
  // The pilot targets the standard iPhone Safari endpoint. No wildcard DNS,
  // ports, queries, paths supplied by an app, redirects or fallback transports.
  return typeof value === "string" &&
    value.length <= 2048 &&
    /^https:\/\/web\.push\.apple\.com\/[a-zA-Z0-9_-]+={0,2}$/.test(value) &&
    new URL(value).href === value
    ? value
    : null;
}

export async function validatePushSubscription(input, now) {
  const endpoint = applePushEndpoint(input?.endpoint);
  if (!endpoint) throw Error("Unsupported push endpoint");
  const expirationTime = input.expirationTime ?? null;
  if (
    expirationTime !== null &&
    (!Number.isSafeInteger(expirationTime) || expirationTime <= now)
  )
    throw Error("Expired push subscription");
  const key = decodePushKey(input.keys?.p256dh, 65);
  decodePushKey(input.keys?.auth, 16);
  if (key[0] !== 4) throw Error("Invalid public point");
  // Reject invalid curve points before accepting the device.
  await crypto.subtle.importKey("raw", key, algorithm, false, []);
  return {
    endpoint,
    expirationTime,
    keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
  };
}

async function derive(input, salt, info, bits) {
  const key = await crypto.subtle.importKey("raw", input, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info },
      key,
      bits,
    ),
  );
}

async function encryptPush(subscription, message) {
  const deviceBytes = decodePushKey(subscription.keys.p256dh, 65);
  const auth = decodePushKey(subscription.keys.auth, 16);
  const device = await crypto.subtle.importKey(
    "raw",
    deviceBytes,
    algorithm,
    false,
    [],
  );
  const sender = await crypto.subtle.generateKey(algorithm, true, [
    "deriveBits",
  ]);
  const senderBytes = new Uint8Array(
    await crypto.subtle.exportKey("raw", sender.publicKey),
  );
  const ecdh = await crypto.subtle.deriveBits(
    { name: "ECDH", public: device },
    sender.privateKey,
    256,
  );
  const ikm = await derive(
    ecdh,
    auth,
    Buffer.concat([
      encoder.encode("WebPush: info\0"),
      deviceBytes,
      senderBytes,
    ]),
    256,
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyBytes = await derive(
    ikm,
    salt,
    encoder.encode("Content-Encoding: aes128gcm\0"),
    128,
  );
  const iv = await derive(
    ikm,
    salt,
    encoder.encode("Content-Encoding: nonce\0"),
    96,
  );
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, [
    "encrypt",
  ]);
  const plaintext = Buffer.concat([
    encoder.encode(JSON.stringify(message)),
    Uint8Array.of(2),
  ]);
  if (plaintext.length + 16 > 4096)
    throw Error("Push record exceeds one record");
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plaintext,
  );
  // 16-byte salt, 4-byte big-endian record size, 1-byte key length, EC point.
  return Buffer.concat([
    salt,
    Uint8Array.of(0, 0, 16, 0, 65),
    senderBytes,
    new Uint8Array(ciphertext),
  ]);
}

export async function createVapidTicket(env, now) {
  const publicRaw = decodePushKey(env.OWNER_PUSH_VAPID_PUBLIC_KEY, 65);
  const d = decodePushKey(env.OWNER_PUSH_VAPID_PRIVATE_KEY, 32);
  const subject = env.OWNER_PUSH_VAPID_SUBJECT;
  const contact =
    typeof subject === "string" && subject.length <= 256
      ? URL.parse(subject)
      : null;
  if (
    !contact ||
    !["https:", "mailto:"].includes(contact.protocol) ||
    (contact.protocol === "mailto:" &&
      !/^[^@\s]+@[^@\s]+$/.test(contact.pathname)) ||
    contact.username ||
    contact.password ||
    contact.search ||
    contact.hash ||
    [
      env.OWNER_PUSH_STORAGE_KEY,
      env.OWNER_PANEL_SECRET,
      env.OWNER_LOGIN_SECRET,
    ].includes(env.OWNER_PUSH_VAPID_PRIVATE_KEY) ||
    publicRaw[0] !== 4
  )
    throw Error("Invalid push identity");
  const ec = { name: "ECDSA", namedCurve: "P-256" };
  const priv = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: encode(d),
      x: encode(publicRaw.subarray(1, 33)),
      y: encode(publicRaw.subarray(33)),
    },
    ec,
    false,
    ["sign"],
  );
  const exp = Math.floor(now / 1000) + 12 * 3600;
  const signingInput =
    encode(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" }))) +
    "." +
    encode(
      encoder.encode(
        JSON.stringify({
          aud: "https://web.push.apple.com",
          exp,
          sub: subject,
        }),
      ),
    );
  const bytes = encoder.encode(signingInput);
  const signed = await crypto.subtle.sign(signature, priv, bytes);
  const pub = await crypto.subtle.importKey("raw", publicRaw, ec, false, [
    "verify",
  ]);
  if (!(await crypto.subtle.verify(signature, pub, signed, bytes)))
    throw Error("Mismatched push identity");
  return {
    authorization:
      "vapid t=" +
      signingInput +
      "." +
      encode(signed) +
      ", k=" +
      encode(publicRaw),
    renewAt: (exp - 3600) * 1000,
  };
}

export async function createPushRequest(
  endpoint,
  subscription,
  authorization,
  requestId,
  deadline,
) {
  return encryptedPushRequest(endpoint, subscription, authorization, {
    type: "owner-clarification",
    requestId,
    deadline,
  });
}

export function createTestPushRequest(endpoint, subscription, authorization) {
  return encryptedPushRequest(endpoint, subscription, authorization, {
    type: "owner-test",
  });
}

async function encryptedPushRequest(
  endpoint,
  subscription,
  authorization,
  payload,
) {
  if (!applePushEndpoint(endpoint)) throw Error("Invalid delivery target");
  const body = await encryptPush(subscription, payload);
  return new Request(endpoint, {
    method: "POST",
    redirect: "manual",
    headers: {
      Authorization: authorization,
      TTL: "0",
      Urgency: "high",
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
    },
    body,
  });
}
