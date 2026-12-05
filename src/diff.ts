// What changed between the compose services last applied and the ones the
// file produces now. This is configuration drift only: a code change shows up
// as a rebuilt image, not here.

export interface Change {
  service: string;
  kind: "add" | "change" | "remove" | "same";
  fields: string[];
}

type Json = Record<string, unknown>;

export function diffApplied(applied: Record<string, unknown> | undefined, desired: Record<string, unknown>): Change[] {
  const changes: Change[] = [];
  const before = applied ?? {};
  for (const [service, next] of Object.entries(desired)) {
    const previous = before[service] as Json | undefined;
    if (!previous) {
      changes.push({ service, kind: "add", fields: [describe(next as Json)] });
      continue;
    }
    const fields = changedFields(previous, next as Json);
    changes.push({ service, kind: fields.length ? "change" : "same", fields });
  }
  for (const service of Object.keys(before)) {
    if (!(service in desired)) changes.push({ service, kind: "remove", fields: ["no longer in the file"] });
  }
  return changes;
}

function describe(service: Json): string {
  return String(service.image ?? "");
}

function changedFields(previous: Json, next: Json): string[] {
  const fields: string[] = [];
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (key === "labels") continue;
    const a = previous[key];
    const b = next[key];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    if (key === "environment") {
      const before = (a ?? {}) as Record<string, string>;
      const after = (b ?? {}) as Record<string, string>;
      for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (before[name] === after[name]) continue;
        fields.push(!(name in before) ? `+${name}` : !(name in after) ? `-${name}` : `${name} changed`);
      }
    } else if (key === "deploy") {
      const count = (value: unknown) => (value as { replicas?: number } | undefined)?.replicas ?? 1;
      fields.push(`replicas ${count(a)} -> ${count(b)}`);
    } else if (key === "image") {
      fields.push(String(b).startsWith("rlocal/") ? "rebuilt from changed source" : `image ${String(a)} -> ${String(b)}`);
    } else if (key === "entrypoint") {
      fields.push("start command");
    } else if (key === "depends_on") {
      fields.push("dependencies");
    } else {
      fields.push(key.replaceAll("_", " "));
    }
  }
  return fields;
}

// ---- what kind of change, and what it costs ---------------------------------

/** How one service changed, by the most that has to happen to it. */
export type ChangeClass = "same" | "add" | "remove" | "variables" | "settings" | "source";

const VARIABLE_FIELD = /^[+-][A-Za-z_][A-Za-z0-9_]*$|^[A-Za-z_][A-Za-z0-9_]* changed$/;
const SOURCE_FIELD = /^rebuilt from changed source$|^image /;

/**
 * - `variables`: only variables were added, removed or changed: restart, no build.
 * - `settings`: start command, healthcheck, replicas, volumes, dependencies: restart or scale, no build.
 * - `source`: the image is a different one: the service was rebuilt (or pulled).
 */
export function classifyChange(change: Change): ChangeClass {
  if (change.kind !== "change") return change.kind;
  if (change.fields.some(field => SOURCE_FIELD.test(field))) return "source";
  return change.fields.every(field => VARIABLE_FIELD.test(field)) ? "variables" : "settings";
}

/**
 * True when the change is a new deployment of the service: its containers are
 * replaced. That is when Railway runs a pre-deploy command, and so when rlocal
 * does. Any change to a service's own configuration is one, here as there: a
 * new image, a variable, a command, a healthcheck, and the replica count too
 * (Railway redeploys for it, and Compose replaces the containers for it). A
 * service whose configuration is the same is never redeployed because a
 * neighbour changed.
 */
export function redeploys(change: Change): boolean {
  return change.kind === "add" || change.kind === "change";
}

export interface Classified {
  /** The whole change: `structure` when a service came or went, else the heaviest per-service class. */
  kind: "none" | "variables" | "settings" | "source" | "structure";
  added: string[];
  removed: string[];
  /** Services whose image changed. */
  rebuilt: string[];
  /** Services restarted or scaled on the image they already had. */
  restarted: string[];
}

/** Sums up a diff. A pre-deploy step counts as part of its service. */
export function classify(changes: Change[]): Classified {
  const owner = (service: string) => (service.endsWith("-predeploy") ? service.slice(0, -"-predeploy".length) : service);
  const rank: Record<ChangeClass, number> = { same: 0, variables: 1, settings: 2, source: 3, add: 4, remove: 4 };
  const worst = new Map<string, ChangeClass>();
  for (const change of changes) {
    const name = owner(change.service);
    const kind = classifyChange(change);
    // A pre-deploy step that appears or disappears is a setting of its service, not a service.
    const counted: ChangeClass = name !== change.service && (kind === "add" || kind === "remove") && changes.some(other => other.service === name && other.kind !== kind) ? "settings" : kind;
    if (rank[counted] > rank[worst.get(name) ?? "same"]) worst.set(name, counted);
  }
  const of = (kind: ChangeClass) => [...worst].filter(([, value]) => value === kind).map(([name]) => name).sort();
  const added = of("add");
  const removed = of("remove");
  const rebuilt = of("source");
  const restarted = [...of("variables"), ...of("settings")].sort();
  const kind = added.length || removed.length ? "structure" : rebuilt.length ? "source" : of("settings").length ? "settings" : restarted.length ? "variables" : "none";
  return { kind, added, removed, rebuilt, restarted };
}
