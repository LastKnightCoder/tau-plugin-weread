import type { PluginContext } from "@tau/plugins";

const KEY = "apiKey";

/** 旧同步值先保存在本机，已有本机连接始终优先。 */
export async function loadLocalApiKey(
  context: Pick<PluginContext, "storage" | "secrets">
): Promise<string> {
  const [local, legacy] = await Promise.all([context.secrets.get(KEY), context.storage.get(KEY)]);
  if (legacy === undefined) return local ?? "";
  if (typeof legacy !== "string") throw new Error("旧 API Key 格式无效，原值已保留");
  let destination = KEY;
  if (local !== undefined && local !== legacy) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(legacy));
    destination = `apiKey.legacy.${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`;
  }
  const saved = await context.secrets.get(destination);
  if (saved !== undefined && saved !== legacy)
    throw new Error("旧凭据保留位置已被占用，原值已保留");
  if (saved === undefined) await context.secrets.set(destination, legacy);
  if ((await context.secrets.get(destination)) !== legacy)
    throw new Error("本机凭据未保存成功，旧值已保留");
  if (!context.storage.compareAndDelete) throw new Error("请升级 Tau 以安全迁移旧凭据；原值已保留");
  if (!(await context.storage.compareAndDelete(KEY, legacy)))
    throw new Error("旧凭据在迁移期间发生变化，已保留并等待重试");
  return local ?? legacy;
}
