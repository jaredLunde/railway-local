# Reading a failure

Start from the status: it names the failing service and the stage. Then read
that service's logs. Change one thing, start the slice again, wait for READY.

| What status or the log shows | What it usually is | Where to look next |
|---|---|---|
| Failed while building | A compile or install error, or a missing file in the service's root directory | The build output in the service's logs. Fix it where the code is: in the sandbox, or in this directory when the slice runs on this machine. |
| Failed in pre-deploy | The pre-deploy command (often a migration) exited non-zero | The command's output in the logs; then the service's variables: is the database URL set, and does it point at something in the slice? |
| Crashed, or restarting | The start command exits | The last lines of the logs. A missing variable is the common cause: list the service's variables and look for ones marked missing. |
| Unhealthy | The process is up but its healthcheck path does not answer 2xx | Request the healthcheck path at the service's URL yourself and read the body and status. Check the port the service listens on. |
| READY, but the check fails on a connection | The consumer cannot reach or log in to what a variable references | Which side is it: is the target in the slice and up? Is the variable a reference, or a literal someone typed? |
| READY, the check passes, your route still fails | Your code | Request the route, read the response, read the service's logs for that request. |

## When an edit does not go live

Status says, per service, how an edit reaches it and why: a dev server that
reloads, a restart, or a rebuild of its image. The result of an edit says
the same for the services it touched.

| What you see | What it usually is | What to do |
|---|---|---|
| A dev server failed after an edit: its error lines come back with the edit's next result, at once | Your code (a syntax error, a missing import), caught by the dev server | Fix the code. The next edit clears it; nothing has to be started again. |
| A service restarts on every edit, and the project has a dev command for it | Detection did not find the command, or found one that did not come up | Read what detection found for that service in status. Choose the command the project itself uses, set it as the service's dev command, then confirm: status says "dev server", and an edit reloads without a restart. |
| A service rebuilds its image on every edit | It runs its image as built: no dev command was found, or one was forbidden for it | The same: set a dev command if the project has one. If it has none, a rebuild per edit is right; say so and go on. |
| You set a dev command and the result says it did not come up healthy | The command is wrong for this service (wrong directory, wrong port, a watcher that exits) | Read the lines the result gives. Correct the command and set it again, or go back to what was found. The service is not left broken: it restarts on edit until a command comes up. |
| An edit is live but the check fails, or was not run | Live is not verified: a check runs on the production image, built as the check's first step | Read which it is. An image that fails to build or start is a build failure (the table above); a wiring failure is the check's own. |
| The dev command cannot be set: the workspace is not open, or the sandbox has no dev mode | A fork or a save is in progress; or the sandbox was started before dev mode existed | Wait with one status call and set it again; or start the slice again, then set it. |

Undo a dev command either way: back to what detection found, or to the
image as built. Say in your report which services you changed and to what.

## When the workspace itself is not working

A service that will not start, a dev server that will not stay up, a tool
the sandbox lacks: these are yours. Diagnose, fix with the tools you have,
and say what you changed. Tell the person instead, and stop, only when the
cause is outside the sandbox: a value that is set outside the repo, the
platform refusing, an account or plan limit, their own data.

## Variables

Each variable comes from one of: a value written in the project file, a
reference to another resource, a generated secret, a local override, or it is
missing. "Missing" on a variable the service needs at start is a finding to
report to the person: those values are set outside the repo on purpose, and
the fix is theirs (a local override file), not a value you invent.

Secrets are masked in every tool. A masked value is enough to tell whether two
services were given the same thing (same source, same reference). Do not go
around the mask.

## When it is not your change

If the same slice fails the same way on a clean checkout of the base branch,
say so and stop: that is a finding about the project, not something to fix
inside an unrelated task.
