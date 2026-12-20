import { randomUUID } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, parse } from "node:path";

// The catalog keeps the selected language hint even when DeepSeek uses auto.
export function voiceIdentity(voice, id, language) {
  if (
    !(
      (voice === "cloud" && id === "deepseek-asr") ||
      (voice === "local" && id === "sensevoice-local")
    ) ||
    !["auto", "zh", "en", "yue", "ja", "ko"].includes(language)
  )
    return null;
  return { id, language, cloud: voice === "cloud" };
}

function identityOf(provider) {
  if (typeof provider?.cloud !== "boolean") return null;
  return voiceIdentity(
    provider.cloud ? "cloud" : "local",
    provider.id,
    provider.language,
  );
}

function encode(identity) {
  return JSON.stringify({ version: 1, ...identity });
}

// Only the host may persist the native prompt's decision. Neither the renderer
// nor a plugin installation path supplies a file name or a fallback profile.
export function createVoiceConsent(scope) {
  const dir = scope?.get?.("profileContext")?.dir;

  function file() {
    if (
      typeof dir !== "string" ||
      !isAbsolute(dir) ||
      parse(dir).root === dir ||
      !lstatSync(dir).isDirectory()
    )
      throw Error("无法访问 Harness 配置目录。");
    return join(dir, "dsh-sky-voice-consent.json");
  }

  function read() {
    try {
      const path = file();
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) return null;
      if (!info.isFile() || info.nlink !== 1 || info.size > 512)
        throw Error("无效的语音授权文件。");
      const raw = readFileSync(path, "utf8");
      const identity = identityOf(JSON.parse(raw));
      if (!identity || raw !== encode(identity))
        throw Error("无效的语音授权。");
      return identity;
    } catch {
      console.warn(
        "DSH-Sky: unable to verify voice consent. Approval required.",
      );
      return null;
    }
  }

  // Outside changes may invalidate a grant, never create one in a running host.
  let approved = read();
  function current() {
    if (!approved) return null;
    const disk = read();
    if (!disk || encode(disk) !== encode(approved)) approved = null;
    return approved;
  }

  return {
    status() {
      const identity = current();
      return !identity ? "off" : identity.cloud ? "cloud" : "local";
    },
    matches(provider) {
      const next = identityOf(provider);
      if (!next) return false;
      const saved = current();
      return !!saved && encode(saved) === encode(next);
    },
    remember(provider) {
      const next = identityOf(provider);
      if (!next) throw Error("无法确认转写服务或语言，请检查语音输入设置。");
      approved = null;
      let temp;
      try {
        const path = file();
        temp = path + "." + randomUUID() + ".tmp";
        writeFileSync(temp, encode(next), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        renameSync(temp, path);
        approved = next;
      } catch (error) {
        if (temp && error.code !== "EEXIST") {
          try {
            unlinkSync(temp);
          } catch (cleanup) {
            if (cleanup.code !== "ENOENT")
              console.warn(
                "DSH-Sky: unable to remove temporary voice consent.",
              );
          }
        }
        throw Error("无法保存语音授权，请检查 Harness 配置目录。");
      }
    },
    revoke() {
      // A failed removal must still suppress auto-start in this host.
      approved = null;
      try {
        unlinkSync(file());
      } catch (error) {
        if (error.code !== "ENOENT")
          throw Error("未能删除语音授权，请在重启 Harness 前重试。");
      }
    },
  };
}
