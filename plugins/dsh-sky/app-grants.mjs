import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, parse } from "node:path";

// This file belongs to the active desktop profile. Only a native decision can
// add an application. The renderer can see its basename and revoke its ID.
const changed = "应用程序文件已变化，请重新授权。";
const invalid = "无法核验应用授权，已停止。请检查 Harness 配置目录。";
const idPattern = /^[a-f0-9]{64}$/;
const appPattern = /^[^\\/:*?"<>|\p{C}]{1,128}\.exe$/iu;
const encode = (apps) => JSON.stringify({ version: 1, apps });
function stamp(stat) {
  return [
    stat.dev,
    stat.ino,
    stat.birthtimeNs,
    stat.ctimeNs,
    stat.mtimeNs,
    stat.size,
  ].join("/");
}

export function createAppGrants(scope) {
  const dir = scope?.get?.("profileContext")?.dir;
  const cache = new Map();
  function file() {
    if (
      typeof dir !== "string" ||
      !isAbsolute(dir) ||
      parse(dir).root === dir ||
      !lstatSync(dir).isDirectory()
    )
      throw Error(invalid);
    return join(dir, "dsh-sky-app-grants.json");
  }
  function identify(path) {
    try {
      const app = basename(path);
      if (!isAbsolute(path) || !appPattern.test(app)) throw Error(changed);
      const info = lstatSync(path, { bigint: true });
      if (!info.isFile() || !info.size) throw Error(changed);
      const canonical = realpathSync.native(path);
      const key =
        process.platform === "win32" ? canonical.toLowerCase() : canonical;
      const version = stamp(info);
      const saved = cache.get(key);
      if (saved?.version === version) return saved;
      const hash = createHash("sha256").update(key).update("\0");
      const fd = openSync(path, "r");
      try {
        if (stamp(fstatSync(fd, { bigint: true })) !== version)
          throw Error(changed);
        const buffer = Buffer.allocUnsafe(256 * 1024);
        let size;
        while ((size = readSync(fd, buffer, 0, buffer.length, null)))
          hash.update(buffer.subarray(0, size));
        if (stamp(fstatSync(fd, { bigint: true })) !== version)
          throw Error(changed);
      } finally {
        closeSync(fd);
      }
      const identity = Object.freeze({
        path,
        app,
        id: hash.digest("hex"),
        version,
      });
      if (cache.size >= 64) cache.clear();
      cache.set(key, identity);
      return identity;
    } catch {
      throw Error(changed);
    }
  }
  function read() {
    try {
      const path = file();
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) return [];
      if (!info.isFile() || info.nlink !== 1 || info.size > 65536)
        throw Error(invalid);
      const raw = readFileSync(path, "utf8");
      const parsed = JSON.parse(raw);
      if (
        parsed.version !== 1 ||
        !Array.isArray(parsed.apps) ||
        parsed.apps.length > 64
      )
        throw Error(invalid);
      const apps = parsed.apps.map(({ id, app }) => {
        if (
          typeof id !== "string" ||
          !idPattern.test(id) ||
          typeof app !== "string" ||
          !appPattern.test(app)
        )
          throw Error(invalid);
        return { id, app };
      });
      if (
        encode(apps) !== raw ||
        new Set(apps.map((a) => a.id)).size !== apps.length
      )
        throw Error(invalid);
      return apps;
    } catch {
      throw Error(invalid);
    }
  }
  // A second process may withdraw a grant. Never take a new grant from a
  // file written behind this host's back.
  let known;
  function list() {
    const disk = read();
    known ??= disk;
    known = known.filter((a) =>
      disk.some((b) => a.id === b.id && a.app === b.app),
    );
    return known.map(({ id, app }) => ({ id, app }));
  }
  function persist(apps) {
    if (apps.length > 64)
      throw Error("已记住 64 个应用，请先撤销不再使用的授权。");
    let temp;
    try {
      const target = file();
      temp = target + "." + randomUUID() + ".tmp";
      writeFileSync(temp, encode(apps), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      renameSync(temp, target);
      known = apps;
    } catch (error) {
      if (temp && error.code !== "EEXIST") {
        try {
          unlinkSync(temp);
        } catch (e) {
          if (e.code !== "ENOENT")
            console.warn("DSH-Sky: temporary grant cleanup failed.");
        }
      }
      throw Error("应用授权未能写入，请检查 Harness 配置目录。");
    }
  }
  return Object.freeze({
    identify,
    list,
    allows(identity) {
      if (!identity || identify(identity.path).id !== identity.id) return false;
      return list().some(
        (a) =>
          a.id === identity.id &&
          a.app.toLowerCase() === identity.app.toLowerCase(),
      );
    },
    remember(identity) {
      const fresh = identify(identity.path);
      if (fresh.id !== identity.id || fresh.version !== identity.version)
        throw Error(changed);
      const { id, app } = fresh;
      persist([...list().filter((a) => a.id !== id), { id, app }]);
    },
    revoke(id) {
      const next = list().filter((a) => a.id !== id);
      if (next.length === known.length) throw Error("该应用授权已失效。");
      known = next;
      persist(next);
    },
  });
}
