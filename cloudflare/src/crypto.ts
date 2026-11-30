// Encryption at rest inside the Durable Object.
//
// The key (DATA_KEY) is a Worker Secret, kept apart from the data it protects:
// a copy of the database or a backup alone does not reveal the Zeekr account,
// app keys, session, VIN or authenticator secrets.
// Format: "g1:" + base64(iv[12] || AES-256-GCM ciphertext).

import { Database } from "./db";
import { b64, dec, enc, now, unb64 } from "./util";

export class Crypto {
  private constructor(private aes: CryptoKey, private mac: CryptoKey) {}

  static async create(secret: string): Promise<Crypto> {
    if (!secret) throw new Error("DATA_KEY is not set");
    const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
    const salt = enc.encode("zzzkr/cf/v1");
    const aes = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode("at-rest") }, base,
      { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const mac = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode("lookup-hash") }, base,
      { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
    return new Crypto(aes, mac);
  }

  async encrypt(plain: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.aes, enc.encode(plain)));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv);
    out.set(ct, 12);
    return "g1:" + b64(out);
  }

  async decrypt(token: string): Promise<string> {
    if (!token.startsWith("g1:")) throw new Error("unknown ciphertext format");
    const raw = unb64(token.slice(3));
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, this.aes, raw.slice(12));
    return dec.decode(pt);
  }

  async lookupHash(value: string): Promise<string> {
    const d = new Uint8Array(await crypto.subtle.sign("HMAC", this.mac, enc.encode(value)));
    return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
  }
}

export class SecretStore {
  constructor(private db: Database, private crypto: Crypto) {}

  async get(name: string): Promise<any> {
    const row = this.db.one("SELECT ciphertext FROM secrets WHERE name = ?", name);
    if (!row) return null;
    try {
      return JSON.parse(await this.crypto.decrypt(row.ciphertext));
    } catch {
      return null; // key changed or data corrupt: treat as missing
    }
  }

  async set(name: string, value: any): Promise<void> {
    const ct = await this.crypto.encrypt(JSON.stringify(value));
    this.db.run("INSERT INTO secrets (name, ciphertext, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at",
      name, ct, now());
  }

  delete(name: string) {
    this.db.run("DELETE FROM secrets WHERE name = ?", name);
  }

  updatedAt(name: string): number | null {
    return this.db.scalar("SELECT updated_at FROM secrets WHERE name = ?", name) ?? null;
  }
}
