import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { BoatError, isSandboxId, row } from "./boat-client";

export type Role = "worker" | "ci";
type Receipt = { sandboxId: string; status: "provisioning" | "ready"; ttlSeconds?: number; workerNotResumable?: true };
type Entry = {
  key: string;
  role: Role;
  bodyHash: string;
  createdAt: number;
  sandboxId: string | null;
  receipt: string | null;
};

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const bodyHashPattern = /^[a-f0-9]{64}$/;
const replayWindowMs = 23 * 60 * 60 * 1000;

export function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function defaultStateDirectory(env: NodeJS.ProcessEnv) {
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "boat-mcp");
}

function checkOwner(stat: Stats, directory: boolean, optional = false) {
  if (optional && stat.isFile() && stat.nlink === 0) return false;
  const validType = directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
  if (!validType || stat.uid !== process.getuid?.()) throw new BoatError("state_unavailable");
  return true;
}

const sidecarSuffixes = ["-wal", "-shm", "-journal"];

function enforcePrivate(path: string, options: { directory?: boolean; created?: boolean; optional?: boolean } = {}) {
  const { directory = false, created = false, optional = false } = options;
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (directory ? constants.O_DIRECTORY : 0);
  let file: number;
  try {
    if (!checkOwner(lstatSync(path), directory, optional)) return false;
    file = openSync(path, flags);
  } catch (error) {
    if (optional && row(error).code === "ENOENT") return false;
    throw error;
  }
  try {
    const stat = fstatSync(file);
    if (!checkOwner(stat, directory, optional)) return false;
    if (created) fchmodSync(file, directory ? 0o700 : 0o600);
    else if ((stat.mode & 0o077) !== 0) throw new BoatError("state_unavailable");
    return true;
  } finally {
    closeSync(file);
  }
}

function createPrivateDirectory(path: string) {
  const priorMask = process.umask(0o077);
  let created = false;
  try {
    mkdirSync(dirname(path), { mode: 0o700, recursive: true });
    mkdirSync(path, { mode: 0o700 });
    created = true;
  } catch (error) {
    if (row(error).code !== "EEXIST") throw error;
  } finally {
    process.umask(priorMask);
  }
  enforcePrivate(path, { directory: true, created });
}

function createPrivateDatabaseFile(path: string) {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if (row(error).code !== "EEXIST") throw error;
    enforcePrivate(path);
    return;
  }
  try {
    checkOwner(fstatSync(file), false);
    fchmodSync(file, 0o600);
  } finally {
    closeSync(file);
  }
}

function cachedReceipt(raw: string, expectedId: string): Receipt {
  try {
    const { sandboxId, status, ttlSeconds, workerNotResumable } = row(JSON.parse(raw));
    if (!isSandboxId(sandboxId) || sandboxId !== expectedId || (status !== "provisioning" && status !== "ready") ||
        (workerNotResumable !== undefined && workerNotResumable !== true) ||
        (ttlSeconds !== undefined && (typeof ttlSeconds !== "number" || !Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1))) {
      throw new BoatError("state_unavailable");
    }
    const receipt: Receipt = ttlSeconds === undefined ? { sandboxId, status } : { sandboxId, status, ttlSeconds };
    return workerNotResumable ? { ...receipt, workerNotResumable } : receipt;
  } catch {
    throw new BoatError("state_unavailable");
  }
}

function state<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof BoatError) throw error;
    throw new BoatError("state_unavailable");
  }
}

export class Journal {
  private db: Database;

  constructor(directory: string, private scope: string) {
    if (!isAbsolute(directory)) throw new BoatError("state_unavailable");
    const dbPath = join(directory, "requests.sqlite");
    const { db, missingSidecars } = state(() => {
      createPrivateDirectory(directory);
      createPrivateDatabaseFile(dbPath);
      const missingSidecars = sidecarSuffixes.map(suffix => dbPath + suffix)
        .filter(path => !enforcePrivate(path, { optional: true }));
      return { db: new Database(dbPath, { strict: true }), missingSidecars };
    });
    this.db = db;
    const checkSidecars = () => {
      const parent = lstatSync(directory);
      checkOwner(parent, true);
      if ((parent.mode & 0o077) !== 0) throw new BoatError("state_unavailable");
      for (const suffix of sidecarSuffixes) {
        const path = dbPath + suffix;
        const created = (parent.mode & 0o7777) === 0o700 && missingSidecars.includes(path);
        enforcePrivate(path, { created, optional: true });
      }
    };
    try {
      checkSidecars();
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS creation (
          scope TEXT NOT NULL, requestId TEXT NOT NULL, role TEXT NOT NULL,
          key TEXT NOT NULL, bodyHash TEXT NOT NULL, createdAt INTEGER NOT NULL,
          sandboxId TEXT, receipt TEXT, PRIMARY KEY (scope, requestId)
        );
        CREATE INDEX IF NOT EXISTS creation_sandbox ON creation (scope, sandboxId, role);
      `);
      checkSidecars();
    } catch {
      this.db.close();
      throw new BoatError("state_unavailable");
    }
  }

  close() {
    this.db.close();
  }

  reserve(requestId: string, role: Role, body: string) {
    const bodyHash = hash(body);
    const entry = state(() => {
      const select = this.db.query<Entry, [string, string]>(
        "SELECT key, role, bodyHash, createdAt, sandboxId, receipt FROM creation WHERE scope = ? AND requestId = ?",
      );
      return select.get(this.scope, requestId) ?? this.db.transaction(() => {
        this.db.run(
          "INSERT INTO creation (scope, requestId, role, key, bodyHash, createdAt) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
          [this.scope, requestId, role, randomUUID(), bodyHash, Date.now()],
        );
        return select.get(this.scope, requestId);
      }).immediate();
    });
    if (!entry || !uuid.test(entry.key) || !bodyHashPattern.test(entry.bodyHash) || !Number.isSafeInteger(entry.createdAt) ||
        (entry.role !== "worker" && entry.role !== "ci")) throw new BoatError("state_unavailable");
    if (entry.bodyHash !== bodyHash || entry.role !== role) throw new BoatError("idempotency_conflict");
    if (entry.receipt !== null || entry.sandboxId !== null) {
      if (typeof entry.receipt !== "string" || !isSandboxId(entry.sandboxId)) throw new BoatError("state_unavailable");
      return { key: entry.key, receipt: cachedReceipt(entry.receipt, entry.sandboxId) };
    }
    const age = Date.now() - entry.createdAt;
    if (age < 0 || age >= replayWindowMs) throw new BoatError("idempotency_expired");
    return { key: entry.key };
  }

  complete(requestId: string, key: string, receipt: Receipt): Receipt {
    const projected = cachedReceipt(JSON.stringify(receipt), receipt.sandboxId);
    const saved = state(() => this.db.query<{ receipt: string }, [string, string, string, string, string, string]>(
      `UPDATE creation SET sandboxId = ?, receipt = COALESCE(receipt, ?)
       WHERE scope = ? AND requestId = ? AND key = ? AND (sandboxId IS NULL OR sandboxId = ?)
       RETURNING receipt`,
    ).get(receipt.sandboxId, JSON.stringify(projected), this.scope, requestId, key, receipt.sandboxId));
    if (!saved) throw new BoatError("idempotency_conflict");
    return cachedReceipt(saved.receipt, receipt.sandboxId);
  }

  owns(sandboxId: string, role: Role) {
    return state(() => {
      const entries = this.db.query<{ role: Role; receipt: string | null }, [string, string]>(
        "SELECT role, receipt FROM creation WHERE scope = ? AND sandboxId = ?",
      ).all(this.scope, sandboxId);
      let owned = false;
      for (const entry of entries) {
        if (entry.role !== role) return false;
        if (typeof entry.receipt !== "string") throw new BoatError("state_unavailable");
        cachedReceipt(entry.receipt, sandboxId);
        owned = true;
      }
      return owned;
    });
  }
}
