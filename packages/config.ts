export function required(key: string) {
  const value = process.env[key];
  if (!value) throw Error("Missing configuration for " + key);
  return value;
}
export function redisConnection() {
  const u = new URL(required("REDIS_URL"));
  if (!["redis:", "rediss:"].includes(u.protocol))
    throw Error("Invalid Redis protocol");
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: decodeURIComponent(u.username) || undefined,
    password: decodeURIComponent(u.password) || undefined,
    db: Number(u.pathname.slice(1) || 0),
    ...(u.protocol === "rediss:" ? { tls: {} } : {}),
  };
}
