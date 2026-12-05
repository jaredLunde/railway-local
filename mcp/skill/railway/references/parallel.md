# Trying n candidates at once

For the job "here are n ways to do it; which survive the real data?".
Typical candidates: migrations, backfills, fix scripts, a destructive
clean-up written three ways.

## When to fan out

- There are two or more candidates, each could damage or lose data, and the
  answer depends on the rows that really exist (duplicates, nulls, sizes).
- Not for one candidate (one fork is enough), and not for alternatives that
  differ only in application code and touch no data (start the slice again
  with each).

## How many forks

One per candidate; n is not a tuning knob. Ask for all of them in one
request: they are made at the same time, a couple of seconds apart, and a
small fork costs its host well under a gigabyte. Above four, forks are small
unless you say otherwise. More than the tool's limit: sweep in rounds, each
round on new forks.

## The base stays pristine

Nothing is run in the base sandbox. It is the reference the measurement is
taken in, and the place a fresh fork comes from if you need another try.
A fork that has run a candidate is used up: never run a second candidate in
it.

## Designing the candidates and the measurement

- Each candidate is one command that exits non-zero when it fails. If it can
  print one final line of JSON about itself (`ok` or `acceptable`, `reasons`,
  timings), the comparison shows it.
- The measurement is a separate, read-only command, the same for every
  candidate: what must NOT change. Row counts and a checksum per table the
  change has no business touching, one `name value` per line. Run it in the
  database's own service. A candidate that goes green and deletes four
  accounts is caught by the measurement, not by its exit code.
- Decide beforehand what "acceptable" means beyond not failing: nothing
  lost, the right rows changed, writes not blocked for long.

## Reading the result

| Verdict | Means | Do |
|---|---|---|
| Failed | It does not run to the end on the real rows | Out. Quote the error: it names the rows that broke it |
| Changed data | Green, and something that must not change did | Out. Give both numbers |
| Not acceptable | Green, and its own report says no | Out. Give its reason |
| Passed | Ran, nothing measured differs | A candidate. Rank the passes by what the job cares about |
| No result / not run | The fork could not be asked, or was not on the forked data | Not a verdict. Run it again on a new fork |

Small differences in timing between passes on small forks are noise; the
split between pass and not is the result. Look closer in a fork with a
query when a verdict surprises you.

## Afterwards

Report every candidate, not only the winner. Keep the winner's fork and
delete the others in one step when the person asks or agrees; the base
stays. The environment the data came from was never written to: forks are
copy-on-write copies, and you can say so because every result names the
data it ran on.
