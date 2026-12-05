# Choosing a slice: worked examples

Read the plan first: it lists each service and what it reads. The examples use
a project with `web` (calls `api`), `api` (reads `db`, `cache`, a bucket, and
calls a function `hello`), `worker` (reads `db`, `cache`, has a volume), and a
scheduled function `heartbeat` (reads `db`).

| The person says | Slice | Reasoning |
|---|---|---|
| "I changed the api's health route, make sure it still works against its database" | only `api` | The job is api ↔ db. Its databases come along. `web`, `worker` and the functions prove nothing about this change. |
| "Does the dashboard still load after my api change?" | only `web` and `api` | The proof is a request that goes through `web` to `api`. Leaving `web` off would prove half of it. |
| "The worker stopped draining the queue" | only `worker` | Worker ↔ db/cache. Add `api` only if you need something to enqueue work. |
| "Does everything still build after the dependency bump?" | the services whose lockfiles changed | A build check. They only have to reach ready. |
| "I'm only touching web; api hasn't changed" | only `web` and `api`, with `api` from an existing image if there is one | Don't rebuild what you aren't changing. |
| "Bring the project up so I can click around" | everything | The job really is the whole project. Say that it will take a while. |
| "Add a badge to the profile page, I want to watch it take shape on real data" | only `web` and `api`, in a sandbox, databases on forks | The person will look at the site, and the site calls the api. `worker` and the functions are not on that path; on forked data the worker would also start on the real queue. |
| "Give me a link I can send to the designer" | only `web` and `api`, in a sandbox | The deliverable is an address someone else can open. Leave it running and give the address. |
| "Will this migration survive the real table?" | only `api`, in a sandbox, with the database on a fork of the environment's volume | The proof needs the real rows. The fork takes the writes; the environment never sees them. |
| "Try the index both ways and tell me which is faster" | the same slice, then two forks | Each fork has its own copy of the data, so the two runs cannot disturb each other. Report, then delete the forks. |

## Things that go wrong with a slice

- **A service is up but a call from it fails.** Look at what the plan says the
  slice leaves off. A variable that points at a service outside the slice
  resolves to nothing reachable. Widen the slice by that one service.
- **The check reports a failure on something you left out on purpose.** That
  is the slice, not the code. Say so in the report rather than widening the
  slice to make the list green.
- **You changed the slice and something else disappeared.** A slice replaces
  the previous one; it does not add to it. Name everything you want running.
- **Two jobs at once.** Use a named second copy (see `instance` in the tool
  reference) rather than reshaping the slice under the first job.

## No IaC file: the linked environment

A repo without `.railway/railway.ts` still works when its directory is linked
to a Railway environment (`rlocal link <projectId>/<environmentId>`, or the
Railway CLI's `railway link`). `railway_plan` reads that environment and its
first line says so: "Planned from the linked environment … no IaC file here".

What to expect and what to say:

- Every service runs the image, start command and variables the environment
  deployed. Nothing is built from the checkout through these tools, so a
  passing check proves the deployed version and its wiring, not uncommitted
  edits. Say that in the reply.
- Data is this copy's own and starts empty; the environment's data is not here.
- It runs on this machine only: `target="sandbox"` needs an IaC file.
- If a tool answers that the directory is not linked, relay the fixes the
  error lists and stop. Do not link the directory or write an IaC file
  yourself.
