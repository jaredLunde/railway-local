# Templates: saving a sandbox and starting from it again

A template is a running sandbox saved under a name. It holds:

- the sandbox's disk as it was: the code as last synced, the images built
  there, the state of the stack;
- a copy-on-write fork of every data volume the sandbox had, with everything
  written to it up to that moment (a migration applied, rows added).

It lives in the Railway environment, not in the sandbox: it is still there
after the sandbox is deleted or removes itself, and anyone working on that
environment can start from it, any number of times. Each sandbox started from
it gets its own fork of the saved data, so two of them never see each other's
writes, and none of them can change the template.

## When to save

- The person asks to keep the state, to come back to it, or to hand it on.
- The set-up took real work nobody wants to redo: minutes of build, a
  migration that finally went through, data arranged for a test.

Save after READY and after the writes that matter. Name it for the work
("pinned-posts", "handles-fixed"), not for the tool ("template-1"), and tell
the person the name. Saving under a name that exists replaces that template.
The sandbox keeps running; what it writes afterwards is not in the template.

## When to start from one

- The person is picking earlier work up again ("where I left off", "the
  sandbox from yesterday"), or asks for that state by name.
- With no sandbox running, the plan and the status list the saved templates
  and what each holds. Look there before you build from nothing.

Starting from a template takes about a minute: nothing is built unless your
working tree differs from what was saved, and your working tree is synced over
it as on any start, so the code that runs is what is in the checkout now.
After READY, check the wiring and say that it was started from the template
and what its data holds.

## When not to

- The job needs the environment's data as it is today: a template's data is
  as old as the template. Start on a fresh fork instead, and say which you
  used.
- A sandbox is already running for this checkout: a template is what a new
  sandbox starts from. Deleting the running one to go back is the person's
  call.

## Deleting

A template is someone's way back to their work. Delete one only when the
person asks. Sandboxes already started from it keep running on their own
forks.
