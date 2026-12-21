import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { pool } from "../../packages/db";
const hash = (s: string) => createHash("sha256").update(s).digest();
export const equal = (a: string, b: string) =>
  timingSafeEqual(hash(a), hash(b));
// A session issued under a previous administrator password must not grant access after rotation.
const sessionDigest = (value: string, admin: string) =>
  createHmac("sha256", admin).update(value).digest();
export async function createSession(admin: string) {
  const value = randomBytes(32).toString("hex");
  await pool.query("DELETE FROM sessions WHERE expires_at<=now()");
  await pool.query(
    "INSERT INTO sessions(digest,expires_at) VALUES($1,now()+interval '7 days')",
    [sessionDigest(value, admin)],
  );
  return value;
}
export function token(cookie?: string) {
  return cookie?.match(/(?:^|;\s*)mt_session=([a-f0-9]{64})(?:;|$)/)?.[1];
}
export async function authorized(cookie: string | undefined, admin: string) {
  const v = token(cookie);
  return (
    !!v &&
    (
      await pool.query(
        "SELECT 1 FROM sessions WHERE digest=$1 AND expires_at>now()",
        [sessionDigest(v, admin)],
      )
    ).rowCount === 1
  );
}
export async function revoke(cookie: string | undefined, admin: string) {
  const v = token(cookie);
  if (v)
    await pool.query("DELETE FROM sessions WHERE digest=$1", [
      sessionDigest(v, admin),
    ]);
}
