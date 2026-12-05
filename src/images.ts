import { spawn, spawnSync } from "node:child_process";
import type { LocalPlan, LocalService } from "./plan.ts";
import { emit } from "./progress.ts";
import { c, duration, out, sym } from "./ui.ts";

// "Use what is already built." A plan made beside a live environment gives
// every service that is not being edited the image its latest successful
// deployment ran (`service.deployed`). Whether that image can actually be
// had on this machine is only known by trying, and that happens here, at
// `up`, once per service:
//
//   the deployed reference (pinned to the deployment's digest) pulls   -> run it
//   it pulls, but is built for another CPU and the tag has ours        -> run the tag, and say so
//   it does not pull, the tag does                                     -> run the tag, and say so
//   neither pulls, the service has code here                           -> build it, and say why
//   neither pulls, no code                                             -> stop, naming the service
//
// Nothing here is silent: every outcome other than the first is a note in
// the plan, a line in `up`, an event, and an entry in the state file so
// `status`, `check` and `plan` describe what is really running.

export interface Probe {
  ref: string;
  ok: boolean;
  /** CPU architecture of the image that was pulled. */
  arch?: string;
  /** Docker's own words when it could not be pulled. */
  error?: string;
}

export interface ImageDecision {
  use: "deployed" | "tag" | "build" | "fail";
  /** The image to run; absent for "build" and "fail". */
  image?: string;
  /** Why it is not simply the deployed image. */
  reason?: string;
}

/**
 * Pure: what to run, given what pulling showed. `probes` holds the deployed
 * reference first and, when that was not enough, the plain tag.
 */
export function chooseImage(deployed: NonNullable<LocalService["deployed"]>, probes: Probe[], hostArch: string, canBuild: boolean): ImageDecision {
  const pinned = probes.find(probe => probe.ref === deployed.ref);
  const tag = deployed.ref === deployed.image ? undefined : probes.find(probe => probe.ref === deployed.image);
  const fits = (probe: Probe | undefined) => Boolean(probe?.ok && (!probe.arch || probe.arch === hostArch));
  if (fits(pinned)) return { use: "deployed", image: deployed.ref };
  if (pinned?.ok) {
    // It exists, for another CPU.
    if (fits(tag)) return { use: "tag", image: deployed.image, reason: `the deployed image is built for linux/${pinned.arch} and this machine is linux/${hostArch}; running ${deployed.image}, the same tag built for this machine` };
    return { use: "deployed", image: deployed.ref, reason: `the deployed image is built for linux/${pinned.arch}; it runs emulated on this linux/${hostArch} machine` };
  }
  const why = firstLine(pinned?.error) || "docker could not pull it";
  if (tag?.ok) {
    return { use: "tag", image: deployed.image, reason: `the deployed image ${deployed.ref} cannot be pulled here (${why}); running the tag ${deployed.image}, which may be newer than what is deployed` };
  }
  if (canBuild) return { use: "build", reason: `the image its deployment ran (${deployed.ref}) cannot be pulled here: ${why}. Built from the working tree instead` };
  return { use: "fail", reason: `the image its deployment ran (${deployed.ref}) cannot be pulled here: ${why}. There is no code for it in this directory to build instead; name an image that can be pulled with --image` };
}

function firstLine(text: string | undefined): string {
  // Docker repeats the whole reference and the manifest URL before it gets to the cause; keep the registry and the cause.
  const tidy = (line: string) =>
    line
      .replace(/^Error response from daemon:\s*/i, "")
      .replace(/failed to resolve reference "[^"]*":\s*/g, "")
      .replace(/failed to do request:\s*/g, "")
      .replace(/"(https?:\/\/[^/"]+)\/[^"]*"/g, "$1")
      .trim();
  const lines = (text ?? "").trim().split("\n").map(tidy).filter(Boolean);
  const line = lines.find(candidate => /denied|unauthorized|not found|no such host|refused|timeout|manifest|bad (request|gateway)|certificate|no basic auth/i.test(candidate)) ?? lines.pop() ?? "";
  return line.length > 180 ? `${line.slice(0, 177)}…` : line;
}

/** Puts a decision into the plan. Pure apart from the mutation. */
export function applyDecision(plan: LocalPlan, service: LocalService, decision: ImageDecision): void {
  if (decision.use === "fail" || !service.deployed) return;
  if (decision.use === "build") {
    const fallback = service.fallback!;
    service.build = fallback.build;
    service.image = fallback.image;
    if (fallback.start) service.start = fallback.start;
    else delete service.start;
    service.preDeploy = fallback.preDeploy;
    delete service.deployed;
    delete service.fallback;
  } else {
    service.image = decision.image!;
  }
  if (decision.reason && !plan.warnings.some(note => note.subject === service.name && note.message === decision.reason)) {
    (decision.use === "build" ? plan.warnings : plan.notEmulated).push({ subject: service.name, message: decision.reason });
  }
}

export type Remembered = Record<string, { ref: string; use: "deployed" | "tag" | "build"; image: string; reason?: string }>;

/**
 * Applies what the last `up` found, so a later `status`, `check` or `plan`
 * describes the stack as it runs. A decision is only good for the deployed
 * reference it was made about; a new deployment is tried afresh.
 */
export function applyRemembered(plan: LocalPlan, remembered: Remembered | undefined): void {
  for (const service of plan.services) {
    const known = remembered?.[service.name];
    if (!service.deployed || !known || known.ref !== service.deployed.ref) continue;
    if (known.use === "build" && !service.fallback) continue;
    applyDecision(plan, service, { use: known.use, ...(known.use === "build" ? {} : { image: known.image }), ...(known.reason ? { reason: known.reason } : {}) });
  }
}

let cachedArch: string | undefined;
export function dockerArch(): string {
  return (cachedArch ??= (spawnSync("docker", ["version", "--format", "{{.Server.Arch}}"], { encoding: "utf8" }).stdout ?? "").trim() || process.arch.replace("x64", "amd64"));
}

const localArch = (ref: string): string | undefined => {
  const inspect = spawnSync("docker", ["image", "inspect", ref, "--format", "{{.Architecture}}"], { encoding: "utf8" });
  return inspect.status === 0 ? inspect.stdout.trim() : undefined;
};

/** Pulls `ref` unless it is already here, and reports what it is. */
export async function probe(ref: string, timeoutMs = Number(process.env.RLOCAL_PULL_TIMEOUT_MS) || 600_000): Promise<Probe> {
  const present = localArch(ref);
  if (present !== undefined) return { ref, ok: true, arch: present };
  const pulled = await new Promise<{ status: number; output: string }>(resolve => {
    const child = spawn("docker", ["pull", "--quiet", ref], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => {
      output += `\npull timeout after ${Math.round(timeoutMs / 1000)}s`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("error", error => {
      clearTimeout(timer);
      resolve({ status: 127, output: error.message });
    });
    child.on("close", code => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, output });
    });
  });
  if (pulled.status !== 0) return { ref, ok: false, error: pulled.output.trim() };
  const arch = localArch(ref);
  return { ref, ok: true, ...(arch ? { arch } : {}) };
}

export interface Resolved {
  service: string;
  deployed: NonNullable<LocalService["deployed"]>;
  decision: ImageDecision;
  ms: number;
}

/**
 * Tries every deployed image in the plan and rewrites the plan to what will
 * really run. Returns one entry per service, in plan order, for `up` to print.
 */
export async function resolveDeployed(plan: LocalPlan, prober: (ref: string) => Promise<Probe> = probe, hostArch = dockerArch()): Promise<Resolved[]> {
  const candidates = plan.services.filter(service => service.deployed);
  const results = await Promise.all(
    candidates.map(async (service): Promise<Resolved> => {
      const started = performance.now();
      const deployed = service.deployed!;
      const probes = [await prober(deployed.ref)];
      const first = probes[0]!;
      if (deployed.ref !== deployed.image && (!first.ok || (first.arch && first.arch !== hostArch))) probes.push(await prober(deployed.image));
      return { service: service.name, deployed, decision: chooseImage(deployed, probes, hostArch, Boolean(service.fallback)), ms: performance.now() - started };
    }),
  );
  for (const result of results) applyDecision(plan, plan.services.find(service => service.name === result.service)!, result.decision);
  return results;
}

/** What to keep in the state file about a round of decisions. */
export function remember(results: Resolved[]): Remembered {
  const out: Remembered = {};
  for (const { service, deployed, decision } of results) {
    if (decision.use === "fail") continue;
    out[service] = { ref: deployed.ref, use: decision.use, image: decision.image ?? "", ...(decision.reason ? { reason: decision.reason } : {}) };
  }
  return out;
}

/**
 * The part of `up` that deals with deployed images: tries each, prints one
 * line per service, records the outcome. False when a service has no image
 * that can be pulled and no code to build instead.
 */
export async function reportDeployed(
  loaded: { plan: LocalPlan; state: { state: { images?: Remembered }; save(): void } },
  line: (symbol: string, name: string, detail: string, tail?: string) => void,
  section: (text: string) => void,
): Promise<boolean> {
  const { plan, state } = loaded;
  if (!plan.services.some(service => service.deployed)) return true;
  section("Images the environment deployed");
  const results = await resolveDeployed(plan);
  for (const { service, deployed, decision, ms } of results) {
    emit({ stage: "image", service, use: decision.use, deployed: deployed.ref, ...(decision.image ? { image: decision.image } : {}), ...(decision.reason ? { reason: decision.reason } : {}), ms: Math.round(ms) });
    const took = c.dim(duration(ms));
    if (decision.use === "deployed" && !decision.reason) line(sym.ok, service, c.dim(deployed.ref), took);
    else if (decision.use === "fail") line(sym.fail, service, c.red(decision.reason ?? "cannot be pulled"));
    else {
      line(sym.warn, service, decision.use === "build" ? "not pullable here; building from the working tree" : `running ${decision.image}`, took);
      out(`       ${c.dim(decision.reason ?? "")}`);
    }
  }
  state.state.images = remember(results);
  state.save();
  return results.every(result => result.decision.use !== "fail");
}
