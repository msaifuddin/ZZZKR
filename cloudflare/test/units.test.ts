import { describe, expect, it } from "vitest";
import { b64url, unb64 } from "../src/util";
import { encryptPayload } from "../src/webpush";
import { aesCbcB64, appSignature, hmacHeaders } from "../src/zeekr";
import vectors from "../src/vectors.json";

describe("Zeekr request signing matches zeekr_ev_api byte for byte", () => {
  const v: any = vectors;
  it("VIN encryption", async () => expect(await aesCbcB64(v.aes.plain, v.aes.key, v.aes.iv)).toBe(v.aes.expected));
  for (const k of ["hmac_post", "hmac_get"]) {
    it(k, async () => {
      const t = v[k];
      const h = await hmacHeaders(t.method, t.url, t.access, t.secret, t.date);
      expect(h["X-HMAC-SIGNATURE"]).toBe(t.sig);
      expect(h["X-HMAC-DIGEST"]).toBe(t.digest);
    });
  }
  for (const k of ["app_get", "app_post"]) {
    it(k, async () => {
      const t = v[k];
      const headers = { ...t.headers };
      delete headers["X-SIGNATURE"];
      expect(await appSignature(t.method, t.url, headers, t.body, t.secret)).toBe(t.sig);
    });
  }
});

describe("web push encryption (RFC 8291)", () => {
  it("decrypts with the subscriber's private key", async () => {
    const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const uaPub = new Uint8Array((await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer);
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const body = await encryptPayload(new TextEncoder().encode('{"title":"t","body":"b"}'), b64url(uaPub), b64url(auth));

    // Receiver side, written independently from the RFC.
    const salt = body.slice(0, 16);
    const idlen = body[20];
    const asPub = body.slice(21, 21 + idlen);
    const ct = body.slice(21 + idlen);
    const asKey = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey } as any, ua.privateKey, 256));
    const hkdf = async (s: Uint8Array, ikm: Uint8Array, info: Uint8Array, n: number) => {
      const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
      return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: s, info }, k, n * 8));
    };
    const te = new TextEncoder();
    const info = new Uint8Array([...te.encode("WebPush: info\0"), ...uaPub, ...asPub]);
    const ikm = await hkdf(auth, ecdh, info, 32);
    const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
    const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ct));
    expect(pt[pt.length - 1]).toBe(2); // last-record delimiter
    expect(new TextDecoder().decode(pt.slice(0, -1))).toBe('{"title":"t","body":"b"}');
    expect(unb64(b64url(uaPub)).length).toBe(65);
  });
});
