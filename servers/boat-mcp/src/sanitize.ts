import { randomBytes } from "node:crypto";
import { BoatError, isSandboxId, row, type Row } from "./boat-client";

export const sizes = ["small", "default", "large", "xlarge"] as const;
export const sandboxStates = [
  "init", "provisioning", "provisioned", "cloning", "ready", "idle",
  "running", "archiving", "archived", "error", "cancelled",
] as const;
export const cursorPattern = /^cur_[a-f0-9]{32}$/;
const providerCursorPattern = /^[^\u0000-\u001f\u007f]{1,2048}$/u;
const cursorLifetimeMs = 15 * 60 * 1000;
const maxCursors = 512;

export class PageCursors {
  private entries = new Map<string, { bindingId: string; toolName: string; provider: string; expiresAt: number }>();

  issue(bindingId: string, toolName: string, provider: unknown) {
    if (typeof provider !== "string" || !providerCursorPattern.test(provider)) throw new BoatError("upstream_invalid");
    if (this.entries.size >= maxCursors) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    const handle = "cur_" + randomBytes(16).toString("hex");
    this.entries.set(handle, { bindingId, toolName, provider, expiresAt: performance.now() + cursorLifetimeMs });
    return handle;
  }

  resolve(bindingId: string, toolName: string, handle: string) {
    const entry = this.entries.get(handle);
    if (!entry || entry.bindingId !== bindingId || entry.toolName !== toolName) throw new BoatError("invalid_arguments");
    if (entry.expiresAt <= performance.now()) {
      this.entries.delete(handle);
      throw new BoatError("invalid_arguments");
    }
    return entry.provider;
  }
}
export const environmentPattern = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,119}$/;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const displayName = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,119}$/u;
const credentialMarker = /\bbearer\b|(?:^|[^\w])(?:sk[-_]|pk[-_]|gh[pousr]_|github_pat_|boat_(?:api|key)|keep-placeholder-)|\bwww\./i;
const dateTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/;

const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : undefined;
const boolean = (v: unknown) => typeof v === "boolean" ? v : undefined;
const nullable = <T>(v: unknown, f: (v: unknown) => T | undefined) => v === null ? null : f(v);
const rows = (v: unknown) => Array.isArray(v) ? v.map(row) : [];
const date = (v: unknown) => typeof v === "string" && dateTime.test(v) && Number.isFinite(Date.parse(v)) ? v : undefined;

export function oneOf<const T extends string>(value: unknown, options: readonly T[]): T | undefined {
  return options.find(option => option === value);
}

function expect<T>(value: T | undefined): T {
  if (value === undefined) throw new BoatError("upstream_invalid");
  return value;
}

function stop(value: unknown) {
  const operation = row(value);
  const id = typeof operation.id === "string" && /^stop_[a-f0-9]{16}$/i.test(operation.id) ? operation.id : undefined;
  const status = oneOf(operation.status, ["pending", "failing", "completed", "superseded", "failed"]);
  return status ? { id, status, requestedAt: nullable(operation.requestedAt, date), endedAt: nullable(operation.endedAt, date) } : undefined;
}

function startWindow(value: unknown) {
  return nullable(value, v => {
    const w = row(v);
    if (!Object.keys(w).length) return undefined;
    return { limit: nullable(w.limit, number), used: number(w.used), remaining: nullable(w.remaining, number) };
  });
}

export class Sanitize {
  constructor(private secret: string) {}

  private text(value: unknown, pattern: RegExp) {
    return typeof value === "string" && pattern.test(value) &&
      !value.includes(this.secret) && !credentialMarker.test(value) && !value.includes("://") ? value : undefined;
  }

  sandbox(value: unknown) {
    const s = row(value);
    return {
      sandboxId: expect(this.text(s.id, /^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/)),
      name: this.text(s.name, displayName),
      type: oneOf(s.type, sizes),
      state: expect(oneOf(s.state, sandboxStates)),
      archiveAfter: nullable(s.archiveAfter, date),
      ttlSeconds: nullable(s.ttlSeconds, number),
      role: oneOf(row(s.labels).act_role, ["worker", "ci"]),
      stop: stop(s.stop),
    };
  }

  sandboxes(response: Row) {
    if (!Array.isArray(response.sandboxes)) throw new BoatError("upstream_invalid");
    return { sandboxes: response.sandboxes.map(s => this.sandbox(s)) };
  }

  created(response: Row) {
    const sandboxId = row(response.sandbox).id;
    if (!isSandboxId(sandboxId) || sandboxId.includes(this.secret)) throw new BoatError("upstream_invalid");
    const status = expect(oneOf(response.status, ["provisioning", "ready"]));
    return { sandboxId, status, ttlSeconds: number(response.ttlSeconds) };
  }

  action(response: Row, sandboxId: string, statuses: readonly string[]) {
    if (response.id !== sandboxId) throw new BoatError("upstream_invalid");
    return { sandboxId, status: expect(oneOf(response.status, statuses)), stop: stop(response.operation) };
  }

  snapshots(response: Row) {
    if (!Array.isArray(response.snapshots)) throw new BoatError("upstream_invalid");
    return {
      snapshots: response.snapshots.map(row).map(s => ({
        id: expect(this.text(s.id, uuid)),
        sandboxId: isSandboxId(s.sandboxId) ? this.text(s.sandboxId, /^bx_\w+$/) : undefined,
        status: oneOf(s.status, ["completed"]),
        kind: nullable(s.kind, v => oneOf(v, ["base", "incremental"])),
        generation: nullable(s.generation, number),
        createdAt: date(s.createdAt),
        completedAt: nullable(s.completedAt, date),
        sizeBytes: nullable(s.sizeBytes, number),
        fileCount: nullable(s.fileCount, number),
      })),
    };
  }

  environments(response: Row) {
    if (!Array.isArray(response.environments)) throw new BoatError("upstream_invalid");
    return {
      environments: response.environments.map(row).map(e => ({
        id: this.text(e.id, uuid),
        name: this.text(e.name, environmentPattern),
        isDefault: boolean(e.isDefault),
        safeForThirdParties: boolean(e.safeForThirdParties),
      })),
    };
  }

  limits(response: Row) {
    const starts = row(response.starts);
    const startLimits = row(response.startLimits);
    const planIncluded = row(response.planIncluded);
    return {
      canStart: boolean(response.canStart),
      activeSandboxes: number(response.activeSandboxes),
      maxActiveSandboxes: nullable(response.maxActiveSandboxes, number),
      startLimits: response.startLimits === null ? null : {
        perMinute: number(startLimits.perMinute), perHour: number(startLimits.perHour), perDay: number(startLimits.perDay),
      },
      starts: {
        unlimited: boolean(starts.unlimited),
        minute: startWindow(starts.minute), hour: startWindow(starts.hour), day: startWindow(starts.day),
      },
      planIncluded: response.planIncluded === null ? null : {
        vmHours: number(planIncluded.vmHours), vmHoursRemaining: number(planIncluded.vmHoursRemaining), periodEnd: nullable(planIncluded.periodEnd, date),
      },
      machineTypes: rows(response.machineTypes).flatMap(machine => {
        const type = oneOf(machine.type, sizes);
        return type && typeof machine.available === "boolean" ? [{ type, available: machine.available }] : [];
      }),
      features: rows(response.features).flatMap(feature => {
        const key = this.text(feature.key, /^[a-zA-Z][a-zA-Z0-9]{0,63}$/);
        return key && typeof feature.available === "boolean" ? [{ key, available: feature.available }] : [];
      }),
    };
  }

  command(response: Row, sandboxId: string) {
    if (response.type !== "command.finished" || !Number.isInteger(response.exitCode) && response.exitCode !== null) {
      throw new BoatError("upstream_invalid");
    }
    return {
      sandboxId,
      success: expect(boolean(response.success)),
      exitCode: response.exitCode as number | null,
      timedOut: expect(boolean(response.timedOut)),
      oomKilled: boolean(response.oomKilled),
    };
  }

  deletion(response: Row, sandboxId: string) {
    const operation = row(response.operation);
    if (operation.kind !== "sandbox" || operation.targetId !== sandboxId) throw new BoatError("upstream_invalid");
    return {
      sandboxId,
      operationId: expect(this.text(operation.id, /^bdop_[a-f0-9]{32}$/)),
      status: expect(oneOf(operation.status, ["pending", "processing", "blocked", "completed"])),
    };
  }
}
