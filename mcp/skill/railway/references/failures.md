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
