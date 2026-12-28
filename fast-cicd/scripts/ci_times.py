#!/usr/bin/env python3
r"""Measure recorded GitHub Actions runs, and simulate the same jobs on another number of runners.

  gh run view RUN_ID --json jobs,createdAt > run.json      once for each run

  python ci_times.py measure run.json ...                  wall time, runner-minutes, idle time, jobs, slowest steps
  python ci_times.py measure run.json --plan plan.json --runners 6
                                                           the same, with the real `needs` for the hint below, and
                                                           the ready jobs that waited while runners were free
  python ci_times.py simulate run.json --runners 4 6 8     what the same jobs take on that many runners
  python ci_times.py simulate run.json --plan plan.json --runners 6

Both commands take --json. The script reads files only; it does not use the network.

Every result has two numbers. Read them together, because one often improves at the cost of the other:
  wall time        from the start of the first job to the end of the last one: how long a person or agent waits
  runner-minutes   the sum of the job times: the compute used (exact times, not rounded up as on a bill)

`measure` also prints the queue time, from the creation of the run to its first job start. It is not part of
the wall time. Skipped jobs are left out everywhere. Measure runs that were not re-run: a second attempt
keeps the old times of the jobs it did not repeat.

`measure` computes these from the same timestamps:
  jobs at once       the most jobs that ran at the same time, and the average: the sum of the job times divided by
                     the wall time
  time of the jobs   the sum of the job times, which is the runner-minutes
  trigger to end     from the trigger to the end of the last job. The trigger is the first of these times that
                     the file has and that is not later than the first job start: start of the run
                     (run_started_at, startedAt), creation of the run, earliest creation of a job, first job
                     start. The output says which one it is.
  idle time          the part of trigger to end in which no job of this run was running, with each stretch of
                     5 seconds or more and the jobs around it
  waited             for each job, from its creation to its start. Only the REST API gives the creation of a job:
                     gh api "repos/OWNER/REPO/actions/runs/RUN_ID/jobs?per_page=100" > run.json
  runners            how many different runners ran the jobs (`runner_name`, REST API only), and the waited
                     time of all jobs added up. Two runs compare fairly only with these beside them: a run that
                     had fewer runners can be slower although every job got shorter. A value that is missing for
                     any job makes the number unknown, and the output names the jobs; it is never guessed. Runners
                     with a new name for every job (hosted, just-in-time) count once per job: then read
                     the most jobs at once instead.
If never more than one job ran at once and a job started only some time after another one had ended, `measure`
prints a hint about jobs that wait for each other on a single runner. Which job waits for which is inferred from
the timestamps, or read from the `needs` of a plan. `measure` uses nothing else of a plan.

With --plan, `measure` also looks for ready jobs beside free runners. A job is ready when all the jobs it needs
have ended, or from the trigger if it needs none. A runner counts as free when fewer jobs of this run are running
than there are runners. --runners N gives their number; without it, the most jobs that ran at once is used, and
the output says so. The output has:
  unused             runner-minutes: at each moment the free runners or the waiting ready jobs, whichever is
                     fewer, summed over the time
  longest stretch    the longest time without a break in which a ready job waited and a runner was free: its start
                     after the trigger, and how many jobs were running and waiting in it
  N jobs at once     when that many jobs ran at once for the first time, or that it never happened
The timestamps show that this happened, not why. The text names some possible reasons; the script cannot tell
which one it was. A warning says when no job waits for another one in the plan: then every job counts as ready
from the trigger, and a comparison with a simulation says little.
In --json the average is "average_concurrency" of each run. The rest is the list "waiting" beside "runs", with one
item for each run in the same order (null without --plan). The warning is in the "notes" of the run.

A plan changes the recorded jobs before the simulation. Every key is optional. Patterns are regular
expressions that are searched for in the job names:
  {
    "needs": {"^API tests \\(": ["^Web build"], "^Report": ["^API tests"]},
    "drop":  ["^Docs"],
    "cut":   45,
    "split": {"^API tests \\(": {"into": 5, "setup": 200, "longest": 0.21}},
    "add":   {"Smoke tests": {"seconds": 420, "needs": ["^Web build"]}}
  }
  needs   which jobs wait for which. The recorded run does not contain this: without it, every job is taken
          as free to start at once. Copy the `needs` of the workflow into the plan first.
  drop    jobs that do not run. Nothing waits for them any more.
  cut     seconds of set-up saved in each recorded job. No job gets shorter than 5 seconds this way.
  split   pools the tests of the matching jobs (their time without `setup`) and divides them into `into` new
          jobs, 2 or more, that each need `setup` seconds again. `longest` is the share of the longest part,
          known from the times of the test files; without it the parts are equal.
  add     new jobs. `cut` does not change them.

The simulation starts a job as soon as everything it waits for has finished and a runner is free. The job that
has waited longest goes first; jobs that became ready at the same moment go in random order. It repeats this
--rounds times and prints the median and the 10th and 90th percentile of the wall time. The same --seed gives
the same result.

It leaves out: the time until a runner picks a job up, runners that are offline, and that jobs slow each other
down on a shared machine. `measure` with --plan and --runners shows how long ready jobs waited beside free runners
in the recorded run.

Simulate the present state first (the `needs` of today, the number of runners you have) and compare the result
with the measured wall time. If it is far off, do not use the other numbers.

Exit codes: 0 ok, 2 bad input (one line on stderr says what is wrong).
"""
import argparse
import heapq
import json
import random
import re
import sys
import textwrap
from datetime import datetime, timedelta, timezone
from typing import Any, List, NamedTuple, Optional, Tuple

SHORTEST_AFTER_CUT = 5
MOST_SECONDS = 10**9
MOST_PARTS = 256  # GitHub allows no more jobs than this in one matrix
SHORTEST_IDLE = 5  # seconds; shorter stretches without a job are counted, but not listed

TRIGGERS = {
    "run_started": "the start time of the run",
    "run_created": "the creation of the run",
    "first_job_created": "the creation of the first job (the file has no usable time of the run)",
    "first_job_started": "the first job start (the file has no usable creation time)",
}
RUNNERS_FROM = {
    "option": "given with --runners",
    "peak": "the most jobs that ran at once, because --runners is not given; if there are more runners, more of them were free",
}
NOT_THE_REASON = (
    "This is what the timestamps show. The reason is not known to this script. Possible reasons: runners that were "
    "offline, runners that took jobs late, runners that were busy with another run or do not have the label of the job, "
    "or a limit in the workflow such as max-parallel or a concurrency group."
)
NO_NEEDS = (
    "no job of this run waits for another one according to the plan (`needs`). Every job counts as ready from the "
    "trigger, and a comparison with a simulation says little. Copy the `needs` of the workflow into the plan."
)
WAITED = {
    "plan": "ready only when the job before it ended, according to the `needs` of the plan.",
    "timestamps": "very likely ready only when the job before it ended, because of `needs`. This is inferred from the "
    "timestamps; give the `needs` of the workflow with --plan to be sure.",
}
ONE_RUNNER = (
    "On a single self-hosted runner, a job that becomes ready only when the previous one ends was observed to be "
    'accepted up to about a minute later (one project, a few observations, not a guarantee). This cause belongs to "queueing". '
    "With one runner, the fix to consider is fewer jobs with parallel tasks inside."
)

TIMESTAMP = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2})[Tt ]([0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]+))?(?:[Zz]|([+-])([0-9]{2}):?([0-9]{2}))?"
)


class BadInput(Exception):
    """Something is wrong with a file or an argument. The message is shown to the user as it is."""


class Job(NamedTuple):
    name: str
    conclusion: str
    start: datetime
    end: datetime
    steps: List[Tuple[str, float]]
    created: Optional[datetime]
    runner: Optional[str] = None  # runner_name of the REST API; gh run view does not write it

    @property
    def seconds(self):
        return (self.end - self.start).total_seconds()

    @property
    def waited(self):
        """Seconds from the creation of the job to its start, None if the file has no creation time."""
        return max(0.0, (self.start - self.created).total_seconds()) if self.created else None


class Run(NamedTuple):
    path: str
    jobs: List[Job]
    skipped: List[str]
    created: Optional[datetime]
    started: Optional[datetime]  # the start of the run itself, not of its first job


class Stretch(NamedTuple):
    """Time without a running job, and the jobs that ended and started at its two sides."""

    seconds: float
    ended: List[int]
    started: List[int]


class Unused(NamedTuple):
    """Time in which the same jobs ran and the same ready jobs waited, with at least one runner free."""

    begin: datetime
    end: datetime
    running: int
    waiting: int
    runner_seconds: float


class Split(NamedTuple):
    pattern: Any
    into: int
    setup: float
    longest: Optional[float]


class Plan(NamedTuple):
    needs: list  # (pattern, [patterns it waits for])
    drop: list
    cut: float
    split: List[Split]
    add: list  # (name, seconds, [patterns it waits for])


NO_PLAN = Plan([], [], 0, [], [])


class Task(NamedTuple):
    """A job of the simulation. A part of a split also answers to the names of the jobs it replaces."""

    names: Tuple[str, ...]
    seconds: float
    needs: List[int]


def quote(text):
    return json.dumps(text, ensure_ascii=False)


def listing(names):
    return ", ".join(quote(name) for name in names)


# Reading runs


def read_json(path):
    try:
        with open(path, "rb") as file:
            raw = file.read()
    except OSError as error:
        raise BadInput(f"{path}: cannot read the file: {error.strerror or error}")
    try:
        # From bytes, json finds UTF-8 and UTF-16 by itself. Windows PowerShell writes UTF-16 with ">".
        return json.loads(raw)
    except (ValueError, RecursionError) as error:
        raise BadInput(f"{path}: not valid JSON: {error}")


def first_of(item, *keys):
    """The value of the first key that is set. gh writes startedAt, the REST API writes started_at."""
    return next((item[key] for key in keys if item.get(key)), None)


def moment(value):
    """A timestamp as datetime, None if it is not set. Raises ValueError for anything else."""
    if value is None or (isinstance(value, str) and value.startswith("0001-")):
        return None  # gh writes the year 1 for "not yet"
    match = TIMESTAMP.fullmatch(value) if isinstance(value, str) else None
    if not match:
        raise ValueError(f"not a timestamp: {quote(value)}")
    day, clock, fraction, sign, hours, minutes = match.groups()
    offset = timedelta(hours=int(hours or 0), minutes=int(minutes or 0))
    try:
        zone = timezone(-offset if sign == "-" else offset)
        found = datetime.strptime(f"{day} {clock}", "%Y-%m-%d %H:%M:%S")
    except ValueError:
        raise ValueError(f"not a timestamp: {quote(value)}")
    return found.replace(microsecond=int((fraction or "0")[:6].ljust(6, "0")), tzinfo=zone)


def span(item):
    return moment(first_of(item, "startedAt", "started_at")), moment(first_of(item, "completedAt", "completed_at"))


def timed_steps(item):
    """(name, seconds) of the steps. Steps without usable times are left out: they are only shown, not counted."""
    found = []
    steps = item.get("steps")
    for step in steps if isinstance(steps, list) else []:
        if not isinstance(step, dict):
            continue
        try:
            start, end = span(step)
        except ValueError:
            continue
        if start and end:
            found.append((str(step.get("name") or "(no name)"), max(0.0, (end - start).total_seconds())))
    return found


def load(path):
    data = read_json(path)
    items = data.get("jobs") if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise BadInput(f'{path}: no "jobs" list; write the file with: gh run view RUN_ID --json jobs,createdAt')
    total = data.get("total_count")
    if isinstance(total, int) and total > len(items):
        raise BadInput(f"{path}: holds {len(items)} of the {total} jobs of the run; fetch all pages")

    jobs, skipped, unfinished, untimed = [], [], [], []
    for number, item in enumerate(items, 1):
        name = item.get("name") if isinstance(item, dict) else None
        if not name or not isinstance(name, str):
            raise BadInput(f"{path}: job {number} has no name")
        conclusion = str(item.get("conclusion") or "").lower()
        status = str(item.get("status") or "").lower()
        if conclusion == "skipped":
            skipped.append(name)
            continue
        try:
            start, end = span(item)
            created = moment(first_of(item, "createdAt", "created_at"))
        except ValueError as error:
            raise BadInput(f"{path}: job {quote(name)}: {error}")
        if (status and status != "completed") or (not end and not conclusion):
            unfinished.append(name)
        elif not start or not end:
            untimed.append(name)
        elif end < start:
            raise BadInput(f"{path}: job {quote(name)} ends before it starts")
        else:
            runner = item.get("runner_name")
            runner = runner.strip() if isinstance(runner, str) and runner.strip() else None
            jobs.append(Job(name, conclusion, start, end, timed_steps(item), created, runner))
    if unfinished:
        raise BadInput(f"{path}: not finished: {listing(unfinished)}")
    if untimed:
        raise BadInput(f"{path}: no start or end time: {listing(untimed)}")
    if not jobs:
        raise BadInput(f"{path}: no job ran in this run")
    try:
        created = moment(first_of(data, "createdAt", "created_at"))
    except ValueError as error:
        raise BadInput(f"{path}: createdAt: {error}")
    try:
        started = moment(first_of(data, "startedAt", "run_started_at"))
    except ValueError as error:
        raise BadInput(f"{path}: startedAt: {error}")
    return Run(path, jobs, skipped, created, started)


# Measuring


def wall_seconds(jobs):
    return (max(job.end for job in jobs) - min(job.start for job in jobs)).total_seconds()


def most_at_once(jobs):
    """The most jobs that ran at the same time: how many runners the run really had."""
    # At the same second the end counts before the start: one runner can do both jobs.
    events = sorted([(job.start, 1) for job in jobs] + [(job.end, -1) for job in jobs])
    now, most = 0, 1
    for _, change in events:
        now += change
        most = max(most, now)
    return most


def average_at_once(jobs):
    """The average number of running jobs from the first start to the last end, None if that is no time at all."""
    wall = wall_seconds(jobs)
    return round(sum(job.seconds for job in jobs) / wall, 1) if wall else None


def minutes(seconds):
    return round(seconds / 60, 4)


def totals(run):
    return {
        "wall_minutes": minutes(wall_seconds(run.jobs)),
        "runner_minutes": minutes(sum(job.seconds for job in run.jobs)),
        "max_concurrency": most_at_once(run.jobs),
    }


def trigger_of(run):
    """(source, time) of the trigger. A time later than the first job start cannot be the trigger."""
    first = min(job.start for job in run.jobs)
    known = [
        ("run_started", run.started),
        ("run_created", run.created),
        ("first_job_created", min((job.created for job in run.jobs if job.created), default=None)),
        ("first_job_started", first),
    ]
    return next((source, time) for source, time in known if time and time <= first)


def idle_stretches(jobs, trigger):
    found, busy = [], trigger
    for job in sorted(jobs, key=lambda job: job.start):
        if job.start > busy:
            found.append(
                Stretch(
                    (job.start - busy).total_seconds(),
                    [i for i, other in enumerate(jobs) if other.end == busy],
                    [i for i, other in enumerate(jobs) if other.start == job.start],
                )
            )
        busy = max(busy, job.end)
    return found


def recorded_needs(run, plan):
    """For each job the jobs it waits for, from the `needs` of the plan, and notes about patterns that match nothing."""
    try:
        tasks = link([((job.name,), job.seconds, []) for job in run.jobs], plan.needs)
    except BadInput as error:
        raise BadInput(f"{run.path}: {error}")
    added = [((name,), seconds, []) for name, seconds, _ in plan.add]
    return [task.needs for task in tasks], unmatched(run, Plan(plan.needs, [], 0, [], []), added)


def waited_for(jobs, stretch, needs):
    """(job, jobs it waited for) for the jobs that became ready only when the stretch began."""
    begin = max((jobs[i].end for i in stretch.ended), default=None)
    for i in stretch.started:
        if needs is not None:
            before = [other for other in stretch.ended if other in needs[i]]
        elif jobs[i].created and begin and (begin - jobs[i].created).total_seconds() > SHORTEST_IDLE:
            before = []  # GitHub creates a job when its needs are done: this one was ready earlier
        else:
            before = stretch.ended
        if before:
            yield i, before


def hint(jobs, stretches, needs):
    """What is known about jobs that wait for each other on one runner, None if the run does not show it."""
    if most_at_once(jobs) > 1:
        return None
    waits = [
        {"job": jobs[i].name, "waited_for": [jobs[other].name for other in before], "seconds": stretch.seconds}
        for stretch in stretches
        for i, before in waited_for(jobs, stretch, needs)
    ]
    if not waits:
        return None
    basis = "timestamps" if needs is None else "plan"
    names = listing(dict.fromkeys(wait["job"] for wait in waits))
    return {"basis": basis, "waits": waits, "text": f"{names}: {WAITED[basis]} {ONE_RUNNER}"}


def unused_stretches(jobs, ready, trigger, runners):
    """The stretches in which a ready job waited beside a free runner, and when all runners were used first."""
    times = sorted({trigger, *ready, *(job.start for job in jobs), *(job.end for job in jobs)})
    stretches, all_used = [], None
    for begin, end in zip(times, times[1:]):  # nothing starts, ends or becomes ready between two of these times
        running = sum(job.start <= begin < job.end for job in jobs)
        waiting = sum(since <= begin < job.start for since, job in zip(ready, jobs))
        if running >= runners:
            all_used = all_used or begin
        elif waiting:
            if not stretches or stretches[-1][-1].end != begin:
                stretches.append([])
            unused = min(runners - running, waiting) * (end - begin).total_seconds()
            stretches[-1].append(Unused(begin, end, running, waiting, unused))
    return stretches, all_used


def waiting_jobs(run, plan, runners):
    """Ready jobs that waited beside free runners, and notes about a plan or a number that does not fit the run."""
    jobs, most = run.jobs, most_at_once(run.jobs)
    needs, _ = recorded_needs(run, plan)  # the notes about its patterns are already in the result of measure()
    _, trigger = trigger_of(run)
    ready = [max([trigger] + [jobs[need].end for need in own]) for own in needs]
    count = runners or most
    stretches, all_used = unused_stretches(jobs, ready, trigger, count)

    notes = [] if any(needs) else [NO_NEEDS]
    early = [job.name for job, own in zip(jobs, needs) if any(job.start < jobs[need].end for need in own)]
    if early:
        names = listing(dict.fromkeys(early))
        notes.append(f"needs: the plan does not fit this run, started before a job they wait for had ended: {names}")
    if count < most:
        notes.append(f"--runners is {count}, but {most} jobs ran at once: this run had more runners")

    longest = max(stretches, key=lambda stretch: stretch[-1].end - stretch[0].begin, default=None)
    return {
        "file": run.path,
        "runners": count,
        "runners_from": "option" if runners else "peak",
        "unused_runner_minutes": minutes(sum(part.runner_seconds for stretch in stretches for part in stretch)),
        "longest_stretch": longest and {
            "seconds_after_trigger": (longest[0].begin - trigger).total_seconds(),
            "seconds": (longest[-1].end - longest[0].begin).total_seconds(),
            "min_running": min(part.running for part in longest),
            "max_running": max(part.running for part in longest),
            "min_waiting": min(part.waiting for part in longest),
            "max_waiting": max(part.waiting for part in longest),
            "unused_runner_minutes": minutes(sum(part.runner_seconds for part in longest)),
        },
        "all_used_after_seconds": (all_used - trigger).total_seconds() if all_used else None,
    }, notes


def capacity(jobs):
    """Different runners and the waited time of all jobs; each None, with the jobs that lack the value, if any does."""
    no_runner = [job.name for job in jobs if job.runner is None]
    no_creation = [job.name for job in jobs if job.created is None]
    return {
        "runners_used": None if no_runner else len({job.runner for job in jobs}),
        "jobs_without_runner_name": no_runner,
        "waited_seconds_total": None if no_creation else sum(job.waited for job in jobs),
        "jobs_without_creation_time": no_creation,
    }


def measure(run, plan):
    needs, notes = recorded_needs(run, plan) if plan.needs else (None, [])
    source, trigger = trigger_of(run)
    idle = idle_stretches(run.jobs, trigger)
    listed = [stretch for stretch in idle if stretch.seconds >= SHORTEST_IDLE]
    queue = None
    if run.created:
        queue = max(0.0, (min(job.start for job in run.jobs) - run.created).total_seconds())
    return {
        "file": run.path,
        **totals(run),
        "average_concurrency": average_at_once(run.jobs),
        "queue_seconds": queue,
        "jobs_seconds": sum(job.seconds for job in run.jobs),
        "trigger_to_end_seconds": (max(job.end for job in run.jobs) - trigger).total_seconds(),
        "trigger_source": source,
        "idle_seconds": sum(stretch.seconds for stretch in idle),
        **capacity(run.jobs),
        "idle_stretches": [
            {
                "seconds": stretch.seconds,
                "ended_before": [run.jobs[i].name for i in stretch.ended],
                "started_after": [run.jobs[i].name for i in stretch.started],
            }
            for stretch in listed
        ],
        "hint": hint(run.jobs, listed, needs),
        "notes": notes,
        "not_green": [job.name for job in run.jobs if job.conclusion != "success"],
        "jobs": [
            {
                "name": job.name,
                "conclusion": job.conclusion,
                "seconds": job.seconds,
                "waited_seconds": job.waited,
                "slowest_steps": [
                    {"name": name, "seconds": seconds}
                    for name, seconds in sorted(job.steps, key=lambda step: -step[1])[:3]
                ],
            }
            for job in sorted(run.jobs, key=lambda job: -job.seconds)
        ],
    }


# Reading plans


class PlanReader:
    """Checks a plan completely before anything is simulated, so that a mistake never becomes a wrong number."""

    def __init__(self, path):
        self.path = path

    def bad(self, where, what):
        return BadInput(f"{self.path}: {where}{': ' if where else ''}{what}")

    def table(self, value, where, known=None):
        if not isinstance(value, dict):
            raise self.bad(where, "must be an object")
        unknown = [key for key in value if known and key not in known]
        if unknown:
            raise self.bad(where, f"unknown key {listing(unknown)}; known: {', '.join(known)}")
        return value

    def pattern(self, value, where):
        if not isinstance(value, str):
            raise self.bad(where, f"a pattern must be a string, not {quote(value)}")
        try:
            return re.compile(value)
        except (re.error, OverflowError, RecursionError) as error:
            raise self.bad(where, f"invalid pattern {quote(value)}: {error}")

    def patterns(self, value, where):
        if not isinstance(value, list):
            raise self.bad(where, "must be a list of patterns")
        return [self.pattern(item, where) for item in value]

    def seconds(self, table, key, where):
        if key not in table:
            raise self.bad(where, f'"{key}" is missing')
        value = table[key]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= MOST_SECONDS:
            raise self.bad(where, f'"{key}" must be a number of seconds, 0 or more, not {quote(value)}')
        return value

    def split(self, source, how):
        where = f"split {quote(source)}"
        self.table(how, where, ("into", "setup", "longest"))
        into = how.get("into")
        if isinstance(into, bool) or not isinstance(into, int) or not 2 <= into <= MOST_PARTS:
            hint = "; to merge jobs into one, use drop and add" if into == 1 else ""
            raise self.bad(where, f'"into" must be a whole number from 2 to {MOST_PARTS}, not {quote(into)}{hint}')
        longest = how.get("longest")
        if longest is not None:
            if isinstance(longest, bool) or not isinstance(longest, (int, float)) or not 0 < longest <= 1:
                raise self.bad(where, f'"longest" must be a share above 0 and up to 1, not {quote(longest)}')
            if 1 / into - longest > 0.01:  # a value like 0.33 for 3 parts is only rounded
                raise self.bad(where, f'"longest" is {longest}, but the longest of {into} parts has at least {1 / into:.2f}')
            longest = max(longest, 1 / into)
        return Split(self.pattern(source, "split"), into, self.seconds(how, "setup", where), longest)

    def read(self):
        plan = self.table(read_json(self.path), "", Plan._fields)
        needs = [
            (self.pattern(source, "needs"), self.patterns(others, f"needs {quote(source)}"))
            for source, others in self.table(plan.get("needs", {}), "needs").items()
        ]
        add = []
        for name, how in self.table(plan.get("add", {}), "add").items():
            where = f"add {quote(name)}"
            self.table(how, where, ("seconds", "needs"))
            add.append((name, self.seconds(how, "seconds", where), self.patterns(how.get("needs", []), where)))
        return Plan(
            needs=needs,
            drop=self.patterns(plan.get("drop", []), "drop"),
            cut=self.seconds(plan, "cut", "") if "cut" in plan else 0,
            split=[self.split(source, how) for source, how in self.table(plan.get("split", {}), "split").items()],
            add=add,
        )


# Simulating


def hits(pattern, names):
    return any(pattern.search(name) for name in names)


def split_jobs(split, jobs, cut):
    """The new jobs of one split, as (names, seconds)."""
    pool = 0.0
    for job in jobs:
        if split.setup > job.seconds:
            raise BadInput(
                f"split {quote(split.pattern.pattern)}: the setup of {split.setup} s is longer than "
                f"the job {quote(job.name)} ({job.seconds:.0f} s)"
            )
        pool += job.seconds - split.setup
    setup = max(0, split.setup - cut)
    first = split.longest or 1 / split.into
    other = (1 - first) / (split.into - 1)
    replaced = tuple(job.name for job in jobs)
    return [
        ((f"{jobs[0].name} [{part}/{split.into}]",) + replaced, pool * (first if part == 1 else other) + setup)
        for part in range(1, split.into + 1)
    ]


def apply_plan(run, plan):
    """The tasks to simulate, and notes about patterns that match nothing."""
    kept = [job for job in run.jobs if not any(pattern.search(job.name) for pattern in plan.drop)]
    pools = [[] for _ in plan.split]
    made = []  # (names, seconds, patterns it waits for)
    for job in kept:
        matching = [i for i, split in enumerate(plan.split) if split.pattern.search(job.name)]
        if len(matching) > 1:
            raise BadInput(f"split: more than one pattern matches the job {quote(job.name)}")
        if matching:
            pools[matching[0]].append(job)
        else:
            made.append(((job.name,), max(min(job.seconds, SHORTEST_AFTER_CUT), job.seconds - plan.cut), []))
    for split, jobs in zip(plan.split, pools):
        if not jobs:
            raise BadInput(f"split: no job matches {quote(split.pattern.pattern)}")
        made += [(names, seconds, []) for names, seconds in split_jobs(split, jobs, plan.cut)]
    taken = {names[0] for names, _, _ in made}
    for name, seconds, waits in plan.add:
        if name in taken:
            raise BadInput(f"add: there is already a job {quote(name)}; drop it or use another name")
        made.append(((name,), seconds, list(waits)))
    if not made:
        raise BadInput("the plan leaves no job")

    return link(made, plan.needs), unmatched(run, plan, made)


def link(made, needs):
    """The tasks for (names, seconds, patterns it waits for), after adding the patterns of `needs`."""
    for pattern, others in needs:
        for names, _, waits in made:
            if hits(pattern, names):
                waits += others
    tasks = [
        Task(names, seconds, [i for i, other in enumerate(made) if i != own and any(hits(p, other[0]) for p in waits)])
        for own, (names, seconds, waits) in enumerate(made)
    ]
    check_order(tasks)
    return tasks


def unmatched(run, plan, made):
    """A misspelled pattern would silently make the result too good, so say so. A dropped job is no mistake."""
    known = [job.name for job in run.jobs] + run.skipped + [name for names, _, _ in made for name in names]
    used = [("drop", pattern) for pattern in plan.drop]
    for pattern, others in plan.needs:
        used += [("needs", item) for item in [pattern] + others]
    for name, _, waits in plan.add:
        used += [(f"add {quote(name)}", item) for item in waits]
    notes = [f"{where}: no job matches {quote(item.pattern)}" for where, item in used if not hits(item, known)]
    return list(dict.fromkeys(notes))


def check_order(tasks):
    """Stops if jobs wait for each other in a circle, and names the circle."""
    left = {i: set(task.needs) for i, task in enumerate(tasks)}
    free = [i for i, needs in left.items() if not needs]
    behind = followers(tasks)
    while free:
        done = free.pop()
        del left[done]
        for i in behind[done]:
            left[i].discard(done)
            if not left[i]:
                free.append(i)
    if not left:
        return
    path = [min(left)]
    while path.count(path[-1]) == 1:
        path.append(min(left[path[-1]]))
    circle = path[path.index(path[-1]):]
    raise BadInput("needs: jobs wait for each other: " + " -> ".join(quote(tasks[i].names[0]) for i in circle))


def followers(tasks):
    behind = [[] for _ in tasks]
    for i, task in enumerate(tasks):
        for need in task.needs:
            behind[need].append(i)
    return behind


def one_round(tasks, behind, runners, chance):
    """Wall time in seconds of one simulated run."""
    rank = list(range(len(tasks)))
    chance.shuffle(rank)
    missing = [len(task.needs) for task in tasks]
    ready = [(0.0, rank[i], i) for i, count in enumerate(missing) if not count]
    heapq.heapify(ready)
    running, now = [], 0.0
    while ready or running:
        while ready and len(running) < runners:
            _, _, i = heapq.heappop(ready)
            heapq.heappush(running, (now + tasks[i].seconds, i))
        now = running[0][0]
        while running and running[0][0] == now:
            _, i = heapq.heappop(running)
            for follower in behind[i]:
                missing[follower] -= 1
                if not missing[follower]:
                    heapq.heappush(ready, (now, rank[follower], follower))
    return now


def percentile(ordered, share):
    """Linear between the two nearest values, for any number of values."""
    place = share * (len(ordered) - 1)
    low = int(place)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (place - low)


def simulate(run, plan, counts, rounds, seed):
    try:
        tasks, notes = apply_plan(run, plan)
    except BadInput as error:
        raise BadInput(f"{run.path}: {error}")
    behind = followers(tasks)
    measured = totals(run)
    simulated = []
    for count in counts:
        # The same random orders for each count: the results differ by the runners, not by luck.
        chance = random.Random(seed)
        times = sorted(one_round(tasks, behind, count, chance) for _ in range(rounds))
        simulated.append(
            {
                "runners": count,
                "wall_minutes": minutes(percentile(times, 0.5)),
                "wall_minutes_p10": minutes(percentile(times, 0.1)),
                "wall_minutes_p90": minutes(percentile(times, 0.9)),
                "runner_minutes": minutes(sum(task.seconds for task in tasks)),
                "measured_wall_minutes": measured["wall_minutes"],
                "measured_runner_minutes": measured["runner_minutes"],
            }
        )
    return {"file": run.path, "measured": measured, "simulated": simulated, "notes": notes}


# Output


def both(wall, runner):
    return f"{wall:.1f} min wall, {runner:.1f} runner-minutes"


def long_and_exact(seconds):
    return f"{seconds / 60:.1f} min ({seconds:.0f} s)"


def idle_text(result):
    listed = result["idle_stretches"]
    line = f"  idle time: {result['idle_seconds']:.0f} s between trigger and end in which no job of this run was running"
    if sum(stretch["seconds"] for stretch in listed) < result["idle_seconds"]:
        line += f" (stretches under {SHORTEST_IDLE} s are not listed)"
    lines = [line]
    for stretch in listed:
        ended = f"after {listing(stretch['ended_before'])} ended" if stretch["ended_before"] else "after the trigger"
        lines.append(f"    {stretch['seconds']:6.0f} s  {ended}, until {listing(stretch['started_after'])} started")
    return lines


def low_to_high(low, high):
    return str(low) if low == high else f"{low} to {high}"


def folded(text, indent):
    return textwrap.fill(text, 110, initial_indent=indent, subsequent_indent=indent + "  ", break_on_hyphens=False)


def waiting_text(result):
    count, longest = result["runners"], result["longest_stretch"]
    lines = [folded(f"ready jobs beside free runners, for {count} runners ({RUNNERS_FROM[result['runners_from']]}):", "  ")]
    if longest:
        running = low_to_high(longest["min_running"], longest["max_running"])
        waiting = low_to_high(longest["min_waiting"], longest["max_waiting"])
        lines += [
            f"    unused: {result['unused_runner_minutes']:.1f} runner-minutes while a ready job had not started "
            f"and fewer than {count} jobs ran",
            f"    longest stretch: {long_and_exact(longest['seconds'])}, from {long_and_exact(longest['seconds_after_trigger'])} "
            f"after the trigger; jobs running: {running}; ready jobs waiting: {waiting}",
        ]
    else:
        lines.append(f"    none: no ready job waited while fewer than {count} jobs ran")
    after = result["all_used_after_seconds"]
    when = "never in this run" if after is None else f"for the first time {long_and_exact(after)} after the trigger"
    lines.append(f"    {count} jobs at once: {when}")
    if longest:
        lines.append(folded(NOT_THE_REASON, "    "))
    return lines


def missing_text(value, missing, every, what):
    if value is not None:
        return None
    if len(missing) == every:
        return f"unknown, no job has a {what}"
    return f"unknown, no {what} for {listing(missing)}"


def capacity_text(result):
    every = len(result["jobs"])
    runners = missing_text(result["runners_used"], result["jobs_without_runner_name"], every, "runner_name")
    if runners and runners.startswith("unknown, no job"):
        runners += " (gh run view does not write it; take the file from the REST API)"
    text = f"runners: {runners or result['runners_used']}"
    # Without any creation time the file is not from the REST API, and nothing about waiting is shown (as for each job).
    if len(result["jobs_without_creation_time"]) < every:
        waited = missing_text(result["waited_seconds_total"], result["jobs_without_creation_time"], every, "creation time")
        text += f"; waited from creation to start, all jobs together: {waited or long_and_exact(result['waited_seconds_total'])}"
    return folded(text, "  ")


def measure_text(result, waiting=None):
    head = f"{result['file']}: {both(result['wall_minutes'], result['runner_minutes'])}, at most {result['max_concurrency']} jobs at once"
    if result["average_concurrency"] is not None:
        head += f", {result['average_concurrency']:.1f} on average"
    if result["not_green"]:
        head += f"; NOT GREEN: {', '.join(result['not_green'])}"
    lines = [head]
    if result["queue_seconds"] is not None:
        lines.append(f"  queue time: {result['queue_seconds']:.0f} s from the creation of the run to the first job start")
    lines.append(
        f"  time of the jobs: {long_and_exact(result['jobs_seconds'])}; trigger to end: "
        f"{long_and_exact(result['trigger_to_end_seconds'])}, counted from {TRIGGERS[result['trigger_source']]}"
    )
    lines += idle_text(result)
    lines.append(capacity_text(result))
    if result["hint"]:
        lines.append(folded("hint: " + result["hint"]["text"], "  "))
    if waiting:
        lines += waiting_text(waiting)
    lines += [folded(f"warning: {note}", "  ") if note == NO_NEEDS else f"  note: {note}" for note in result["notes"]]
    waited = any(job["waited_seconds"] is not None for job in result["jobs"])
    if waited:
        lines.append('  jobs ("waited" is the time from the creation of the job to its start):')
    for job in result["jobs"]:
        steps = "; ".join(f"{step['name'][:34]} {step['seconds']:.0f}" for step in job["slowest_steps"])
        if waited:
            known = "" if job["waited_seconds"] is None else f"waited {job['waited_seconds']:.0f} s"
            steps = f"{known:13}  {steps}"
        lines.append(f"  {job['seconds']:6.0f} s  {job['name'][:44]:44}  {steps}".rstrip())
    return "\n".join(lines)


def simulate_text(result):
    measured = result["measured"]
    known = both(measured["wall_minutes"], measured["runner_minutes"])
    lines = [f"{result['file']}: measured {known}, at most {measured['max_concurrency']} jobs at once"]
    lines += [f"  note: {note}" for note in result["notes"]]
    for item in result["simulated"]:
        lines.append(
            f"  {item['runners']:3} runners: {both(item['wall_minutes'], item['runner_minutes'])}"
            f" (wall 10-90 %: {item['wall_minutes_p10']:.1f}-{item['wall_minutes_p90']:.1f}) | measured: {known}"
        )
    return "\n".join(lines)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise BadInput(f"{message} (see --help)")


def arguments(argv):
    parser = Parser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", metavar="{measure,simulate}", required=True)
    for name, text, use in (
        (
            "measure",
            "wall time, runner-minutes, queue time, idle time, jobs and their slowest steps",
            "its `needs` say which job waits for which; nothing else of it is used. Also shows ready jobs beside free runners",
        ),
        (
            "simulate",
            "the same jobs on another number of runners, or with a changed plan",
            "changes to the recorded jobs, see the main --help",
        ),
    ):
        command = commands.add_parser(name, help=text, description=text)
        command.add_argument("runs", nargs="+", metavar="run.json", help="written by: gh run view RUN_ID --json jobs,createdAt")
        command.add_argument("--json", action="store_true", help="print one JSON document instead of text")
        command.add_argument("--plan", metavar="plan.json", help=use)
        if name == "measure":
            command.add_argument(
                "--runners", type=int, metavar="N", help="with --plan: how many runners there were, default: the most jobs that ran at once"
            )
    command.add_argument("--runners", nargs="+", type=int, default=[2, 4, 6, 8], metavar="N", help="default: 2 4 6 8")
    command.add_argument("--rounds", type=int, default=300, metavar="N", help="simulated runs for each number of runners, default: 300")
    command.add_argument("--seed", type=int, default=0, metavar="N", help="start of the random order, default: 0")
    args = parser.parse_args(argv)
    if args.command == "simulate":
        numbers = [("--runners", count) for count in args.runners] + [("--rounds", args.rounds)]
    else:
        numbers = [] if args.runners is None else [("--runners", args.runners)]
    for option, value in numbers:
        if value < 1:
            raise BadInput(f"{option} must be 1 or more, not {value}")
    if args.command == "measure" and numbers and not args.plan:
        raise BadInput("measure: --runners needs --plan, because only the `needs` of a plan say which jobs were ready")
    return args


def measure_all(runs, plan, runners):
    """The --json document. What needs a plan stands beside the runs: a plan changes no number of a run."""
    results = [measure(run, plan or NO_PLAN) for run in runs]
    waiting = None
    if plan:
        waiting = []
        for run, result in zip(runs, results):
            found, notes = waiting_jobs(run, plan, runners)
            waiting.append(found)
            result["notes"] += notes
    return {"command": "measure", "runs": results, "waiting": waiting}


def report(args):
    runs = [load(path) for path in args.runs]
    plan = PlanReader(args.plan).read() if args.plan else None
    if args.command == "measure":
        document = measure_all(runs, plan, args.runners)
        texts = map(measure_text, document["runs"], document["waiting"] or [None] * len(runs))
    else:
        results = [simulate(run, plan or NO_PLAN, args.runners, args.rounds, args.seed) for run in runs]
        document = {"command": "simulate", "rounds": args.rounds, "seed": args.seed, "runs": results}
        texts = map(simulate_text, results)
    return json.dumps(document, indent=2) if args.json else "\n\n".join(texts)


def main(argv=None):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="backslashreplace")  # a job name must not break an old console
    try:
        print(report(arguments(argv)))
    except BadInput as error:
        print("ci_times: " + " ".join(str(error).splitlines()), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
