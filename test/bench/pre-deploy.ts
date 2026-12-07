/**
 * Did a pre-deploy command run for one generation? Read from the daemon's own record of how that generation went
 * live (`lastLive`, as an edit's or a status's result carries it), never from what the step is called.
 *
 * The record of a sync names each service the change reached (src/dev-mode.ts): `how: "pre-deploy run"` or
 * `preDeploy: "run: <path> changed"` when the command ran; `preDeploy: "skipped: ..."` when the service has one and
 * it was not due; no `preDeploy` at all when the service has no pre-deploy command. True when it ran in any service,
 * false when the record says it ran in none.
 *
 * Undefined when the record does not say: no record, a record of another generation, a build (its record names no
 * service's pre-deploy), a change that reached no service, or words this reader does not know. Pure.
 */
export function preDeployRan(lastLive: unknown, generation: unknown): boolean | undefined {
  if (!lastLive || typeof lastLive !== "object") return undefined;
  const last = lastLive as { generation?: unknown; kind?: unknown; synced?: unknown };
  if (typeof generation !== "number" || last.generation !== generation) return undefined;
  if (last.kind !== "sync" || !last.synced || typeof last.synced !== "object") return undefined;
  const services = Object.values(last.synced as Record<string, unknown>);
  if (services.length === 0) return undefined;
  let ran = false;
  for (const service of services) {
    if (!service || typeof service !== "object") return undefined;
    const { how, preDeploy } = service as { how?: unknown; preDeploy?: unknown };
    if (typeof how !== "string") return undefined;
    if (how === "pre-deploy run" || (typeof preDeploy === "string" && /^run\b/.test(preDeploy))) ran = true;
    else if (preDeploy !== undefined && !(typeof preDeploy === "string" && /^skipped\b/.test(preDeploy))) return undefined;
  }
  return ran;
}
