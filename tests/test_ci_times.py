"""Tests of fast-cicd/scripts/ci_times.py.

Bad input, text output and determinism are tested on a separate process, the way a user calls the script. The
tests that only read numbers from --json call its main() in this process, which is much faster.

python -m unittest discover -s tests -p "test_*.py"
"""
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path

# The release workflow points FAST_CICD_SKILL_DIR at the unpacked zip, so the published file is the tested one.
SCRIPT = Path(os.environ.get("FAST_CICD_SKILL_DIR") or Path(__file__).resolve().parent.parent / "fast-cicd") / "scripts" / "ci_times.py"
NOT_SET = "0001-01-01T00:00:00Z"


def load_script():
    spec = importlib.util.spec_from_file_location("ci_times", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    before, sys.dont_write_bytecode = sys.dont_write_bytecode, True  # no __pycache__ beside the script
    try:
        spec.loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = before
    return module


ci_times = load_script()


def at(second):
    return (datetime(2026, 1, 5, 9, 0, 0) + timedelta(seconds=second)).strftime("%Y-%m-%dT%H:%M:%SZ")


def job(name, start, end, conclusion="success", steps=()):
    return {
        "name": name,
        "status": "completed",
        "conclusion": conclusion,
        "startedAt": at(start),
        "completedAt": at(end),
        "steps": [{"name": n, "startedAt": at(a), "completedAt": at(b)} for n, a, b in steps],
    }


def example():
    """Four jobs that ran on two runners: 7 minutes wall, 12 runner-minutes. One more job was skipped."""
    return {
        "createdAt": at(-30),
        "jobs": [
            job("Web build", 0, 120, steps=[("Set up", 0, 10), ("Install", 10, 50), ("Compile", 50, 115), ("Upload", 115, 120)]),
            job("API tests (1)", 0, 300),
            job("API tests (2)", 120, 360),
            job("Report", 360, 420),
            job("Docs", 0, 0, "skipped"),
        ],
    }


NEEDS = {"^API tests \\(2\\)": ["^Web build"], "^Report": ["^API tests"]}


class ScriptTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)

    def file(self, name, content):
        path = self.folder / name
        if isinstance(content, bytes):
            path.write_bytes(content)
        else:
            path.write_text(content if isinstance(content, str) else json.dumps(content), encoding="utf-8")
        return str(path)

    def run_script(self, *args, **env):
        return subprocess.run(
            [sys.executable, str(SCRIPT), *map(str, args)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            encoding="utf-8",
            env={**os.environ, "PYTHONIOENCODING": "utf-8", **env},
        )

    def text(self, *args, **env):
        result = self.run_script(*args, **env)
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        return result.stdout

    def document(self, *args):
        """The --json document, from main() in this process."""
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = ci_times.main([*map(str, args), "--json"])
        self.assertEqual((code, err.getvalue()), (0, ""))
        return json.loads(out.getvalue())

    def measure(self, run):
        return self.document("measure", self.file("run.json", run))["runs"][0]

    def simulate(self, run, plan=None, runners=(50,), rounds=20, seed=0):
        args = ["simulate", self.file("run.json", run), "--rounds", rounds, "--seed", seed, "--runners", *runners]
        if plan is not None:
            args += ["--plan", self.file("plan.json", plan)]
        return self.document(*args)["runs"][0]

    def numbers(self, plan, runners=50):
        """(wall seconds, runner seconds) of the example with a plan."""
        found = self.simulate(example(), plan, [runners])["simulated"][0]
        return round(found["wall_minutes"] * 60, 1), round(found["runner_minutes"] * 60, 1)

    def assert_bad(self, result, *fragments):
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(len(result.stderr.splitlines()), 1, result.stderr)
        self.assertTrue(result.stderr.startswith("ci_times: "), result.stderr)
        for fragment in fragments:
            self.assertIn(fragment, result.stderr)


class MeasureTest(ScriptTest):
    def test_known_run(self):
        found = self.measure(example())
        self.assertEqual(found["wall_minutes"], 7)
        self.assertEqual(found["runner_minutes"], 12)
        self.assertEqual(found["max_concurrency"], 2)
        self.assertEqual(found["queue_seconds"], 30)
        self.assertEqual(found["not_green"], [])

    def test_text_has_both_numbers_queue_time_and_steps(self):
        text = self.text("measure", self.file("run.json", example()))
        self.assertIn("7.0 min wall, 12.0 runner-minutes, at most 2 jobs at once", text)
        self.assertIn("queue time: 30 s", text)
        self.assertIn("Compile 65; Install 40; Set up 10", text)
        self.assertNotIn("Upload", text)

    def test_queue_time_only_with_the_creation_time(self):
        for value in (None, NOT_SET):
            run = {**example(), "createdAt": value}
            self.assertIsNone(self.measure(run)["queue_seconds"])
        del run["createdAt"]
        self.assertIsNone(self.measure(run)["queue_seconds"])
        self.assertNotIn("queue", self.text("measure", self.file("run.json", run)))

    def test_skipped_jobs_are_left_out(self):
        run = example()
        run["jobs"].append(job("Deploy", 5000, 9000, "skipped"))
        run["jobs"].append({"name": "Release", "conclusion": "skipped", "startedAt": NOT_SET, "completedAt": NOT_SET})
        found = self.measure(run)
        self.assertEqual((found["wall_minutes"], found["runner_minutes"]), (7, 12))
        self.assertEqual([item["name"] for item in found["jobs"]], ["API tests (1)", "API tests (2)", "Web build", "Report"])

    def test_three_slowest_steps(self):
        build = next(item for item in self.measure(example())["jobs"] if item["name"] == "Web build")
        self.assertEqual([(s["name"], s["seconds"]) for s in build["slowest_steps"]], [("Compile", 65), ("Install", 40), ("Set up", 10)])

    def test_steps_without_times_do_not_matter(self):
        run = example()
        run["jobs"][0]["steps"] += [{"name": "A"}, {"name": "B", "startedAt": NOT_SET, "completedAt": NOT_SET}, None, {"startedAt": 5}]
        run["jobs"][1]["steps"] = None
        self.assertEqual(self.measure(run)["runner_minutes"], 12)

    def test_failed_job_is_named(self):
        run = example()
        run["jobs"][3]["conclusion"] = "failure"
        self.assertEqual(self.measure(run)["not_green"], ["Report"])
        self.assertIn("NOT GREEN: Report", self.text("measure", self.file("run.json", run)))

    def test_rest_keys(self):
        names = {"startedAt": "started_at", "completedAt": "completed_at", "createdAt": "created_at"}
        rest = json.loads(json.dumps(example()), object_hook=lambda item: {names.get(k, k): v for k, v in item.items()})
        self.assertIn("started_at", rest["jobs"][0])
        self.assertEqual(self.measure(rest), self.measure(example()))

    def test_time_zones_and_fractions(self):
        run = {"jobs": [job("Web build", 0, 60)]}
        run["jobs"][0].update(startedAt="2026-01-05T09:00:00.5Z", completedAt="2026-01-05T11:01:00.5000000+02:00")
        self.assertEqual(self.measure(run)["wall_minutes"], 1)

    def test_jobs_with_the_same_name_all_count(self):
        run = {"jobs": [job("Lint", 0, 60), job("Lint", 0, 120)]}
        self.assertEqual(self.measure(run)["runner_minutes"], 3)
        found = self.simulate(run, runners=[1])
        self.assertEqual(found["simulated"][0]["runner_minutes"], 3)

    def test_job_without_duration(self):
        found = self.measure({"jobs": [job("Gate", 0, 0)]})
        self.assertEqual((found["wall_minutes"], found["max_concurrency"]), (0, 1))

    def test_file_encodings(self):
        text = json.dumps(example())
        for encoding in ("utf-8-sig", "utf-16"):  # Windows PowerShell writes UTF-16 with ">"
            with self.subTest(encoding):
                self.assertIn("7.0 min wall", self.text("measure", self.file("run.json", text.encode(encoding))))

    def test_name_the_console_cannot_show(self):
        path = self.file("run.json", {"jobs": [job("Pr\u00fcfung \u2713", 0, 60)]})
        self.assertIn("1.0 min wall", self.text("measure", path, PYTHONIOENCODING="ascii"))

    def test_several_files(self):
        one, two = self.file("one.json", example()), self.file("two.json", {"jobs": [job("Lint", 0, 60)]})
        document = json.loads(self.text("measure", one, two, "--json"))
        self.assertEqual(document["command"], "measure")
        self.assertEqual([(run["file"], run["wall_minutes"]) for run in document["runs"]], [(one, 7), (two, 1)])


def one_runner():
    """Four jobs one after another on one runner: 280 s of jobs, 400 s from the creation of the run to the end."""
    return {
        "createdAt": at(-10),
        "jobs": [job("plan", 0, 20), job("backend tests", 78, 198), job("browser tests", 200, 330), job("gate", 380, 390)],
    }


def late_runners():
    """Six runners, of which at most four work in the first 18 minutes. Times in minutes, counted from the trigger:

    minutes   running                                  waiting and ready                    unused runners
     0 to  6  web build, backend tests 1 to 3     = 4  backend tests 4 to 6            = 3  min(2, 3) = 2
     6 to 12  backend tests 4 to 6                = 3  browser tests 1 to 9            = 9  min(3, 9) = 3
    12 to 18  browser tests 1 to 4                = 4  browser tests 5 to 9            = 5  min(2, 5) = 2
    18 to 24  browser tests 1 and 5 to 9          = 6  none
    24 to 25  gate                                = 1  none

    Unused: 6 * 2 + 6 * 3 + 6 * 2 = 42 runner-minutes, all in one stretch of 18 minutes.
    """
    times = {"web build": (0, 6), "gate": (24, 25), "browser tests 1": (12, 24)}
    times.update({f"backend tests {i}": (0, 6) if i <= 3 else (6, 12) for i in range(1, 7)})
    times.update({f"browser tests {i}": (12, 18) if i <= 4 else (18, 24) for i in range(2, 10)})
    return {"createdAt": at(0), "jobs": [job(name, start * 60, end * 60) for name, (start, end) in times.items()]}


LATE_NEEDS = {"needs": {"^browser tests": ["^web build$"], "^gate$": ["tests"]}}


def rest(run, **created):
    """The same jobs as the REST API gives them: no time of the run, but the creation time of each job."""
    keys = {"startedAt": "started_at", "completedAt": "completed_at"}
    jobs = [{keys.get(key, key): value for key, value in item.items()} for item in run["jobs"]]
    for item in jobs:
        item["created_at"] = at(created[item["name"].replace(" ", "_")])
    return {"total_count": len(jobs), "jobs": jobs}


class TotalsTest(ScriptTest):
    def seconds(self, run):
        found = self.measure(run)
        return found["jobs_seconds"], found["trigger_to_end_seconds"], found["trigger_source"]

    def test_jobs_that_overlap(self):
        self.assertEqual(self.seconds(example()), (720, 450, "run_created"))

    def test_jobs_with_gaps(self):
        self.assertEqual(self.seconds(one_runner()), (280, 400, "run_created"))

    def test_totals_follow_the_timestamps_only(self):
        run = {**one_runner(), "duration": 5, "run_duration_ms": 5000, "trigger_to_end_seconds": 5}
        self.assertEqual(self.seconds(run), (280, 400, "run_created"))
        run["jobs"][3]["completedAt"] = at(400)
        self.assertEqual(self.seconds(run), (290, 410, "run_created"))

    def test_skipped_job_is_not_the_end(self):
        run = one_runner()
        run["jobs"].append(job("deploy", 900, 900, "skipped"))
        self.assertEqual(self.seconds(run), (280, 400, "run_created"))

    def test_start_time_of_the_run(self):
        for key in ("startedAt", "run_started_at"):
            with self.subTest(key):
                self.assertEqual(self.seconds({**one_runner(), "createdAt": at(-5000), key: at(-4)}), (280, 394, "run_started"))

    def test_time_of_the_run_after_the_first_job_start_is_not_the_trigger(self):
        self.assertEqual(self.seconds({**one_runner(), "startedAt": at(100)}), (280, 400, "run_created"))
        self.assertEqual(self.seconds({**one_runner(), "createdAt": at(100)}), (280, 390, "first_job_started"))

    def test_creation_of_the_first_job(self):
        run = rest(one_runner(), plan=-6, backend_tests=21, browser_tests=199, gate=331)
        self.assertEqual(self.seconds(run), (280, 396, "first_job_created"))
        self.assertIsNone(self.measure(run)["queue_seconds"])

    def test_without_creation_times(self):
        run = {"jobs": one_runner()["jobs"]}
        self.assertEqual(self.seconds(run), (280, 390, "first_job_started"))
        found = self.measure(run)
        self.assertEqual(found["idle_seconds"], 110)
        self.assertEqual([item["waited_seconds"] for item in found["jobs"]], [None] * 4)
        text = self.text("measure", self.file("run.json", run))
        self.assertIn("counted from the first job start (the file has no usable creation time)", text)
        self.assertNotIn("waited", text)

    def test_text(self):
        text = self.text("measure", self.file("run.json", one_runner()))
        self.assertIn("time of the jobs: 4.7 min (280 s); trigger to end: 6.7 min (400 s), counted from the creation of the run\n", text)

    def test_time_from_creation_to_start_of_each_job(self):
        run = rest(one_runner(), plan=-6, backend_tests=21, browser_tests=199, gate=331)
        del run["jobs"][2]["created_at"]
        waited = {item["name"]: item["waited_seconds"] for item in self.measure(run)["jobs"]}
        self.assertEqual(waited, {"plan": 6, "backend tests": 57, "browser tests": None, "gate": 49})
        lines = self.text("measure", self.file("run.json", run)).splitlines()
        self.assertTrue(next(line for line in lines if line.startswith("      10 s  gate")).endswith("  waited 49 s"), lines)
        self.assertTrue(next(line for line in lines if line.startswith("     130 s  browser")).endswith("browser tests"), lines)

    def test_wrong_times(self):
        run = one_runner()
        self.assert_bad(self.run_script("measure", self.file("run.json", {**run, "startedAt": "soon"})), "startedAt", "not a timestamp")
        run["jobs"][3]["created_at"] = "soon"
        self.assert_bad(self.run_script("measure", self.file("run.json", run)), '"gate"', "not a timestamp")


def with_runners(run, *names):
    """The run as the REST API gives it, each job with its creation time 0 s and the runner_name given in order."""
    found = rest(run, **{item["name"].replace(" ", "_"): 0 for item in run["jobs"]})
    for item, name in zip(found["jobs"], names):
        item["runner_name"] = name
    return found


class CapacityTest(ScriptTest):
    def test_different_runners_and_the_waited_time_of_all_jobs(self):
        found = self.measure(with_runners(one_runner(), "runner-1", "runner-2", "runner-1", "runner-3"))
        self.assertEqual(found["runners_used"], 3)
        self.assertEqual(found["jobs_without_runner_name"], [])
        self.assertEqual(found["waited_seconds_total"], 0 + 78 + 200 + 380)
        text = self.text("measure", self.file("run.json", with_runners(one_runner(), "a", "b", "a", "a")))
        self.assertIn("runners: 2; waited from creation to start, all jobs together: 11.0 min (658 s)", text)

    def test_fewer_runners_stand_beside_a_longer_wall_time(self):
        # Before: four jobs on four runners. After: every job shorter, but one runner, so the wall time grows.
        before = with_runners({"jobs": [job(f"part {i}", 0, 100) for i in range(4)]}, "a", "b", "c", "d")
        after = with_runners({"jobs": [job(f"part {i}", i * 80, i * 80 + 80) for i in range(4)]}, "a", "a", "a", "a")
        document = self.document("measure", self.file("before.json", before), self.file("after.json", after))
        found = [(run["wall_minutes"] * 60, run["runner_minutes"] * 60, run["runners_used"]) for run in document["runs"]]
        self.assertEqual([tuple(round(x) for x in item) for item in found], [(100, 400, 4), (320, 320, 1)])

    def test_a_job_without_a_runner_name_makes_the_count_unknown(self):
        for value in (None, "", "  ", 7, ["runner-1"]):
            with self.subTest(value=value):
                run = with_runners(one_runner(), "runner-1", "runner-2", "runner-1", "runner-2")
                run["jobs"][2]["runner_name"] = value
                found = self.measure(run)
                self.assertIsNone(found["runners_used"])
                self.assertEqual(found["jobs_without_runner_name"], ["browser tests"])
        del run["jobs"][2]["runner_name"]
        self.assertIsNone(self.measure(run)["runners_used"])
        text = self.text("measure", self.file("run.json", run))
        self.assertIn('runners: unknown, no runner_name for "browser tests"', text)
        self.assertNotIn("runners: 2", text)

    def test_a_file_of_gh_run_view_has_no_runner_names(self):
        found = self.measure(example())
        self.assertIsNone(found["runners_used"])
        self.assertEqual(found["jobs_without_runner_name"], ["Web build", "API tests (1)", "API tests (2)", "Report"])
        text = self.text("measure", self.file("run.json", example()))
        self.assertIn("runners: unknown, no job has a runner_name (gh run view does not write it", text)

    def test_skipped_jobs_do_not_count(self):
        run = with_runners(one_runner(), "a", "b", "a", "b")
        run["jobs"].append({"name": "deploy", "conclusion": "skipped", "started_at": NOT_SET, "completed_at": NOT_SET})
        self.assertEqual(self.measure(run)["runners_used"], 2)

    def test_a_job_without_a_creation_time_makes_the_waited_time_unknown(self):
        run = with_runners(one_runner(), "a", "b", "a", "b")
        del run["jobs"][3]["created_at"]
        found = self.measure(run)
        self.assertIsNone(found["waited_seconds_total"])
        self.assertEqual(found["jobs_without_creation_time"], ["gate"])
        self.assertEqual(found["runners_used"], 2)
        text = self.text("measure", self.file("run.json", run))
        self.assertIn('all jobs together: unknown, no creation time for "gate"', text)


class IdleTest(ScriptTest):
    def stretches(self, run):
        return [(s["seconds"], s["ended_before"], s["started_after"]) for s in self.measure(run)["idle_stretches"]]

    def test_stretches_and_the_jobs_around_them(self):
        found = self.stretches(one_runner())
        self.assertEqual(found, [(10, [], ["plan"]), (58, ["plan"], ["backend tests"]), (50, ["browser tests"], ["gate"])])

    def test_short_stretch_counts_but_is_not_listed(self):
        self.assertEqual(self.measure(one_runner())["idle_seconds"], 10 + 58 + 2 + 50)
        text = self.text("measure", self.file("run.json", one_runner()))
        self.assertIn("idle time: 120 s between trigger and end", text)
        self.assertIn("(stretches under 5 s are not listed)", text)
        self.assertIn('        10 s  after the trigger, until "plan" started', text)
        self.assertIn('        58 s  after "plan" ended, until "backend tests" started', text)
        self.assertNotIn('until "browser tests"', text)

    def test_five_seconds_are_listed(self):
        for gap, count in ((4, 0), (5, 1)):
            with self.subTest(gap):
                self.assertEqual(len(self.stretches({"jobs": [job("plan", 0, 20), job("gate", 20 + gap, 60)]})), count)

    def test_idle_time_and_running_time_make_the_whole(self):
        found = self.measure(one_runner())  # no two jobs overlap, so the sum of the jobs is the running time
        self.assertEqual(found["idle_seconds"] + found["jobs_seconds"], found["trigger_to_end_seconds"])

    def test_long_job_covers_the_gap_of_the_others(self):
        run = {"jobs": [job("web build", 0, 300), job("plan", 0, 20), job("backend tests", 100, 200), job("gate", 300, 310)]}
        found = self.measure(run)
        self.assertEqual((found["idle_seconds"], found["idle_stretches"]), (0, []))
        self.assertNotIn("not listed", self.text("measure", self.file("run.json", run)))

    def test_order_of_the_file_does_not_matter(self):
        run = one_runner()
        run["jobs"].reverse()
        self.assertEqual(self.stretches(run), self.stretches(one_runner()))

    def test_several_jobs_at_the_sides(self):
        run = {"jobs": [job("web build", 0, 60), job("plan", 30, 60), job("backend tests", 90, 99), job("browser tests", 90, 95)]}
        self.assertEqual(self.stretches(run), [(30, ["web build", "plan"], ["backend tests", "browser tests"])])


class HintTest(ScriptTest):
    def hint(self, run, plan=None):
        args = ["--plan", self.file("plan.json", plan)] if plan is not None else []
        return self.document("measure", self.file("run.json", run), *args)["runs"][0]["hint"]

    def waits(self, *args):
        found = self.hint(*args)
        return found and (found["basis"], [(wait["job"], wait["waited_for"], wait["seconds"]) for wait in found["waits"]])

    def test_inferred_from_the_timestamps(self):
        expected = ("timestamps", [("backend tests", ["plan"], 58), ("gate", ["browser tests"], 50)])
        self.assertEqual(self.waits(one_runner()), expected)
        self.assertEqual(self.waits(one_runner(), {}), expected)

    def test_text(self):
        text = " ".join(self.text("measure", self.file("run.json", one_runner())).split())
        self.assertIn(self.hint(one_runner())["text"], text)
        for part in (
            'hint: "backend tests", "gate": very likely',
            "inferred from the timestamps",
            "single self-hosted runner",
            "was observed to be accepted up to about a minute later (one project, a few observations, not a guarantee)",
            'belongs to "queueing"',
            "fewer jobs with parallel tasks inside",
        ):
            self.assertIn(part, text)

    def test_no_hint_when_jobs_overlap(self):
        self.assertIsNone(self.hint(example()))
        run = one_runner()
        run["jobs"].append(job("web build", 78, 150))  # two runners worked, the gaps are still there
        self.assertIsNone(self.hint(run))
        self.assertEqual(self.measure(run)["idle_seconds"], 120)
        self.assertNotIn("hint", self.text("measure", self.file("run.json", run)))

    def test_no_hint_for_a_gap_before_the_first_job_only(self):
        run = {"createdAt": at(-90), "jobs": [job("plan", 0, 20), job("backend tests", 21, 200)]}
        self.assertEqual(self.measure(run)["idle_stretches"], [{"seconds": 90, "ended_before": [], "started_after": ["plan"]}])
        self.assertIsNone(self.hint(run))

    def test_job_that_was_ready_earlier(self):
        """The creation time shows that the backend tests waited for the runner and not for the plan."""
        run = rest(one_runner(), plan=-6, backend_tests=-6, browser_tests=199, gate=331)
        self.assertEqual(self.waits(run), ("timestamps", [("gate", ["browser tests"], 50)]))

    def test_needs_of_a_plan_replace_the_guess(self):
        plan = {"needs": {"^gate$": ["tests$"], "^browser": ["^plan$"]}, "drop": ["^gate$"], "cut": 10}
        self.assertEqual(self.waits(one_runner(), plan), ("plan", [("gate", ["browser tests"], 50)]))
        text = self.hint(one_runner(), plan)["text"]
        self.assertIn("according to the `needs` of the plan", text)
        self.assertNotIn("inferred", text)
        self.assertIsNone(self.hint(one_runner(), {"needs": {"^gate$": ["^plan$"]}}))

    def test_plan_changes_nothing_else(self):
        plan = self.file("plan.json", {"needs": {"^gate$": ["^plan$"]}, "drop": ["^plan$"], "cut": 10})
        found = self.document("measure", self.file("run.json", one_runner()), "--plan", plan)["runs"][0]
        self.assertEqual(found, {**self.measure(one_runner()), "hint": None})

    def test_pattern_without_a_job_is_noted(self):
        path = self.file("plan.json", {"needs": {"^gate$": ["^unit tests"]}})
        text = self.text("measure", self.file("run.json", one_runner()), "--plan", path)
        self.assertIn('note: needs: no job matches "^unit tests"', text)

    def test_bad_plan(self):
        run = self.file("run.json", one_runner())
        self.assert_bad(self.run_script("measure", run, "--plan", self.folder / "none.json"), "none.json")
        circle = self.file("plan.json", {"needs": {"^gate$": ["^plan$"], "^plan$": ["^gate$"]}})
        self.assert_bad(self.run_script("measure", run, "--plan", circle), "run.json", "wait for each other")

    def test_json_has_the_new_fields(self):
        found = json.loads(self.text("measure", self.file("run.json", one_runner()), "--json"))["runs"][0]
        for key in ("jobs_seconds", "trigger_to_end_seconds", "trigger_source", "idle_seconds", "idle_stretches", "hint", "notes"):
            self.assertIn(key, found)
        self.assertEqual(set(found["idle_stretches"][0]), {"seconds", "ended_before", "started_after"})
        self.assertEqual(set(found["hint"]), {"basis", "waits", "text"})
        self.assertIn("waited_seconds", found["jobs"][0])


class AverageTest(ScriptTest):
    def average(self, *jobs, **run):
        return self.measure({**run, "jobs": list(jobs)})["average_concurrency"]

    def test_jobs_that_overlap(self):
        self.assertEqual(self.measure(example())["average_concurrency"], 1.7)  # 720 s of jobs in 420 s
        self.assertEqual(self.average(job("plan", 0, 60), job("web build", 0, 60), job("gate", 30, 60)), 2.5)

    def test_gaps_count_as_time_without_a_job(self):
        self.assertEqual(self.measure(one_runner())["average_concurrency"], 0.7)  # 280 s of jobs in 390 s

    def test_single_job(self):
        self.assertEqual(self.average(job("web build", 0, 60)), 1)

    def test_time_before_the_first_job_does_not_count(self):
        self.assertEqual(self.average(job("web build", 0, 60), createdAt=at(-600)), 1)

    def test_run_that_took_no_time(self):
        run = {"jobs": [job("gate", 0, 0)]}
        self.assertIsNone(self.measure(run)["average_concurrency"])
        self.assertNotIn("average", self.text("measure", self.file("run.json", run)))

    def test_text(self):
        self.assertIn(", at most 2 jobs at once, 1.7 on average\n", self.text("measure", self.file("run.json", example())))


class WaitingTest(ScriptTest):
    def args(self, run, plan, runners=None):
        args = ["measure", self.file("run.json", run), "--plan", self.file("plan.json", plan)]
        return args + ([] if runners is None else ["--runners", runners])

    def waiting(self, *args):
        return self.document(*self.args(*args))["waiting"][0]

    def notes(self, *args):
        return self.document(*self.args(*args))["runs"][0]["notes"]

    def flat(self, *args):
        """The text output without line breaks and indents."""
        return " ".join(self.text(*self.args(*args)).split())

    def test_runners_that_came_late(self):
        found = self.waiting(late_runners(), LATE_NEEDS, 6)
        self.assertEqual((found["runners"], found["runners_from"]), (6, "option"))
        self.assertEqual(found["unused_runner_minutes"], 6 * 2 + 6 * 3 + 6 * 2)
        self.assertEqual(
            found["longest_stretch"],
            {
                "seconds_after_trigger": 0,
                "seconds": 18 * 60,
                "min_running": 3,
                "max_running": 4,
                "min_waiting": 3,
                "max_waiting": 9,
                "unused_runner_minutes": 42,
            },
        )
        self.assertEqual(found["all_used_after_seconds"], 18 * 60)
        self.assertEqual(self.notes(late_runners(), LATE_NEEDS, 6), [])

    def test_text_of_runners_that_came_late(self):
        text = self.flat(late_runners(), LATE_NEEDS, 6)
        for part in (
            "ready jobs beside free runners, for 6 runners (given with --runners):",
            "unused: 42.0 runner-minutes while a ready job had not started and fewer than 6 jobs ran",
            "longest stretch: 18.0 min (1080 s), from 0.0 min (0 s) after the trigger; jobs running: 3 to 4; ready jobs waiting: 3 to 9",
            "6 jobs at once: for the first time 18.0 min (1080 s) after the trigger",
            "This is what the timestamps show. The reason is not known to this script.",
            "runners that were offline, runners that took jobs late",
        ):
            self.assertIn(part, text)
        self.assertNotIn("warning", text)

    def test_nothing_waits(self):
        run = {**example(), "createdAt": at(0)}
        for runners, after in ((2, 0), (3, None)):
            with self.subTest(runners):
                found = self.waiting(run, {"needs": NEEDS}, runners)
                self.assertEqual((found["unused_runner_minutes"], found["longest_stretch"]), (0, None))
                self.assertEqual(found["all_used_after_seconds"], after)
        text = self.flat(run, {"needs": NEEDS}, 3)
        self.assertIn("none: no ready job waited while fewer than 3 jobs ran 3 jobs at once: never in this run", text)
        self.assertNotIn("The reason", text)

    def test_job_that_waits_for_a_busy_runner_does_not_count(self):
        run = {"jobs": [job("backend tests", 0, 60), job("browser tests", 60, 180)]}
        self.assertEqual(self.waiting(run, {}, 1)["unused_runner_minutes"], 0)
        self.assertEqual(self.waiting(run, {}, 2)["unused_runner_minutes"], 1)

    def test_fewer_waiting_jobs_than_free_runners(self):
        run = {"jobs": [job("backend tests", 0, 600), job("browser tests", 240, 600)]}
        self.assertEqual(self.waiting(run, {}, 6)["unused_runner_minutes"], 4)  # one job waited 4 minutes, not 5 runners

    def test_longest_of_several_stretches(self):
        # The plan waits 60 s after the trigger. The gate waits from 360 s, when the last tests end, to 480 s.
        run = {
            "createdAt": at(-60),
            "jobs": [job("plan", 0, 60), job("backend tests", 60, 300), job("browser tests", 60, 180), job("gate", 420, 450)],
        }
        plan = {"needs": {"tests$": ["^plan$"], "^gate$": ["tests$"]}}
        found = self.waiting(run, plan, 2)
        self.assertEqual(found["unused_runner_minutes"], 1 + 2)
        longest = found["longest_stretch"]
        self.assertEqual((longest["seconds_after_trigger"], longest["seconds"], longest["unused_runner_minutes"]), (360, 120, 2))
        self.assertEqual((longest["max_running"], longest["max_waiting"]), (0, 1))
        self.assertEqual(found["all_used_after_seconds"], 120)
        self.assertIn("jobs running: 0; ready jobs waiting: 1", self.flat(run, plan, 2))

    def test_without_a_number_of_runners_the_peak_is_used(self):
        found = self.waiting(example(), {"needs": NEEDS})
        self.assertEqual((found["runners"], found["runners_from"]), (2, "peak"))
        self.assertEqual(found["unused_runner_minutes"], 1)  # two jobs, 30 s from the trigger to their start
        text = self.flat(example(), {"needs": NEEDS})
        self.assertIn("for 2 runners (the most jobs that ran at once, because --runners is not given;", text)

    def test_order_of_the_file_does_not_matter(self):
        run = late_runners()
        run["jobs"].reverse()
        self.assertEqual(self.waiting(run, LATE_NEEDS, 6), self.waiting(late_runners(), LATE_NEEDS, 6))

    def test_plan_without_needs(self):
        for plan in ({}, {"cut": 10}, {"needs": {"^gate$": []}}):
            with self.subTest(plan):
                notes = self.notes(one_runner(), plan)
                self.assertEqual(len(notes), 1)
                self.assertIn("Every job counts as ready from the trigger", notes[0])
                self.assertIn("warning: " + notes[0], self.flat(one_runner(), plan))
        self.assertEqual(self.notes(one_runner(), {"needs": {"^gate$": ["tests$"]}}), [])

    def test_plan_that_does_not_fit_the_run(self):
        notes = self.notes(one_runner(), {"needs": {"^plan$": ["^gate$"]}})
        self.assertEqual(len(notes), 1)
        self.assertIn('started before a job they wait for had ended: "plan"', notes[0])

    def test_more_jobs_at_once_than_runners(self):
        self.assertEqual(self.notes(example(), {"needs": NEEDS}, 1), ["--runners is 1, but 2 jobs ran at once: this run had more runners"])

    def test_json_fields(self):
        document = json.loads(self.text(*self.args(one_runner(), {"needs": {"^gate$": ["tests$"]}}), "--json"))
        self.assertEqual(set(document), {"command", "runs", "waiting"})
        self.assertIn("average_concurrency", document["runs"][0])
        self.assertEqual(
            set(document["waiting"][0]),
            {"file", "runners", "runners_from", "unused_runner_minutes", "longest_stretch", "all_used_after_seconds"},
        )
        self.assertEqual(document["waiting"][0]["file"], document["runs"][0]["file"])

    def test_without_a_plan(self):
        path = self.file("run.json", late_runners())
        self.assertIsNone(self.document("measure", path)["waiting"])
        self.assertNotIn("free runners", self.text("measure", path))

    def test_several_files(self):
        one, two = self.file("one.json", late_runners()), self.file("two.json", example())
        found = self.document("measure", one, two, "--plan", self.file("plan.json", LATE_NEEDS), "--runners", 6)
        self.assertEqual([item["file"] for item in found["waiting"]], [one, two])
        self.assertEqual(found["waiting"][0]["unused_runner_minutes"], 42)

    def test_bad_number_of_runners(self):
        args = self.args(example(), {"needs": NEEDS})
        self.assert_bad(self.run_script(*args, "--runners", 0), "--runners must be 1 or more, not 0")
        self.assert_bad(self.run_script(*args, "--runners", "many"), "--runners")
        self.assert_bad(self.run_script(*args[:2], "--runners", 6), "--runners needs --plan")


class SimulateTest(ScriptTest):
    def test_one_runner_takes_the_sum_of_the_jobs(self):
        self.assertEqual(self.numbers({}, 1), (720, 720))
        self.assertEqual(self.numbers({"needs": NEEDS}, 1), (720, 720))

    def test_many_runners_take_the_longest_chain(self):
        self.assertEqual(self.numbers({"needs": NEEDS}), (120 + 240 + 60, 720))

    def test_job_never_waits_for_itself(self):
        self.assertEqual(self.numbers({"needs": {"^API tests \\(2\\)": ["."]}}), (300 + 240, 720))

    def test_without_needs_every_job_starts_at_once(self):
        self.assertEqual(self.numbers({}), (300, 720))

    def test_present_state_comes_out_as_measured(self):
        found = self.simulate(example(), {"needs": NEEDS}, [2])
        self.assertEqual(found["simulated"][0]["wall_minutes"], found["measured"]["wall_minutes"])

    def test_measured_values_stand_beside_each_count(self):
        found = self.simulate(example(), {"cut": 30}, [1, 2, 3])
        self.assertEqual(found["measured"], {"wall_minutes": 7, "runner_minutes": 12, "max_concurrency": 2})
        self.assertEqual([item["runners"] for item in found["simulated"]], [1, 2, 3])
        for item in found["simulated"]:
            self.assertEqual((item["measured_wall_minutes"], item["measured_runner_minutes"]), (7, 12))
            self.assertEqual(item["runner_minutes"], 10)

    def test_text(self):
        lines = self.text("simulate", self.file("run.json", example()), "--runners", 1, 50).splitlines()
        self.assertIn("measured 7.0 min wall, 12.0 runner-minutes, at most 2 jobs at once", lines[0])
        self.assertIn("1 runners: 12.0 min wall, 12.0 runner-minutes (wall 10-90 %: 12.0-12.0)", lines[1])
        self.assertIn("50 runners: 5.0 min wall, 12.0 runner-minutes", lines[2])
        for line in lines[1:]:
            self.assertIn("measured: 7.0 min wall, 12.0 runner-minutes", line)

    def test_drop(self):
        self.assertEqual(self.numbers({"drop": ["^API tests"]}), (120, 180))

    def test_nothing_waits_for_a_dropped_job(self):
        self.assertEqual(self.numbers({"drop": ["^API tests"], "needs": NEEDS}), (120, 180))

    def test_cut(self):
        self.assertEqual(self.numbers({"cut": 30}), (270, 600))

    def test_cut_stops_at_five_seconds(self):
        self.assertEqual(self.numbers({"cut": 1000}), (5, 20))

    def test_short_job_keeps_its_time(self):
        run = {"jobs": [job("Gate", 0, 2)]}
        for plan in ({}, {"cut": 30}):
            found = self.simulate(run, plan)["simulated"][0]
            self.assertEqual(round(found["runner_minutes"] * 60, 1), 2)

    def test_split_into_equal_parts(self):
        # Tests: (300 - 60) + (240 - 60) = 420 s; three parts of 140 s, each with 60 s of setup.
        plan = {"split": {"^API tests": {"into": 3, "setup": 60}}}
        self.assertEqual(self.numbers(plan), (200, 120 + 60 + 3 * 200))

    def test_split_with_longest(self):
        plan = {"split": {"^API tests": {"into": 3, "setup": 60, "longest": 0.5}}}
        self.assertEqual(self.numbers(plan), (210 + 60, 120 + 60 + 3 * 200))

    def test_split_with_rounded_equal_share(self):
        plan = {"split": {"^API tests": {"into": 3, "setup": 60, "longest": 0.33}}}
        self.assertEqual(self.numbers(plan), (200, 780))

    def test_split_with_all_tests_in_one_part(self):
        plan = {"split": {"^API tests": {"into": 2, "setup": 60, "longest": 1}}}
        self.assertEqual(self.numbers(plan), (480, 120 + 60 + 480 + 60))

    def test_split_with_cut(self):
        # The cut shortens the setup of each part, and never the tests.
        self.assertEqual(self.numbers({"cut": 20, "split": {"^API tests": {"into": 3, "setup": 60}}}), (180, 100 + 40 + 540))
        self.assertEqual(self.numbers({"cut": 50, "split": {"^API tests": {"into": 3, "setup": 30}}}), (160, 70 + 10 + 480))

    def test_needs_reach_the_parts_of_a_split(self):
        split = {"^API tests": {"into": 3, "setup": 60}}
        for pattern in ("^API tests", "^API tests \\(2\\)$", "\\[2/3\\]$"):
            with self.subTest(pattern):
                self.assertEqual(self.numbers({"split": split, "needs": {"^Report$": [pattern]}})[0], 260)
        self.assertEqual(self.numbers({"split": split, "needs": {"^API tests \\(2\\)$": ["^Web build"]}})[0], 320)

    def test_add(self):
        self.assertEqual(self.numbers({"add": {"Smoke tests": {"seconds": 400}}}), (400, 1120))
        self.assertEqual(self.numbers({"add": {"Smoke tests": {"seconds": 400, "needs": ["^Web build"]}}}), (520, 1120))
        self.assertEqual(self.numbers({"add": {"Smoke tests": {"seconds": 400}}, "needs": {"^Smoke": ["^Web build"]}}), (520, 1120))

    def test_add_can_replace_a_dropped_job(self):
        self.assertEqual(self.numbers({"drop": ["^Report$"], "add": {"Report": {"seconds": 10}}}), (300, 670))

    def test_pattern_without_a_job_is_noted(self):
        plan = {"needs": {"^Report": ["^API test (1)"], "^Docs": ["^Web build"]}, "drop": ["^Lint"]}
        notes = self.simulate(example(), plan)["notes"]
        self.assertEqual(notes, ['drop: no job matches "^Lint"', 'needs: no job matches "^API test (1)"'])
        text = self.text("simulate", self.file("run.json", example()), "--plan", self.file("plan.json", plan))
        self.assertIn('note: drop: no job matches "^Lint"', text)

    def test_dropped_job_in_needs_is_not_noted(self):
        self.assertEqual(self.simulate(example(), {"needs": NEEDS, "drop": ["^Report"]})["notes"], [])


class RandomOrderTest(ScriptTest):
    """Three short jobs and a long one on two runners: the wall time depends on when the long one starts."""

    RUN = {"jobs": [job("Lint", 0, 60), job("Types", 0, 60), job("Licences", 0, 60), job("Web build", 0, 180)]}

    def test_same_seed_same_result(self):
        path = self.file("run.json", self.RUN)
        for extra in ([], ["--json"]):
            args = ["simulate", path, "--runners", 2, 3, "--rounds", 25, "--seed", 7, *extra]
            self.assertEqual(self.text(*args), self.text(*args))

    def test_seed_changes_the_order(self):
        found = {self.simulate(self.RUN, runners=[2], rounds=1, seed=seed)["simulated"][0]["wall_minutes"] for seed in range(12)}
        self.assertGreater(len(found), 1)

    def test_jobs_released_together_go_in_random_order(self):
        run = {"jobs": [job("Setup", 0, 60)] + self.RUN["jobs"]}
        plan = {"needs": {"^(Lint|Types|Licences|Web build)$": ["^Setup$"]}}
        found = {self.simulate(run, plan, [2], rounds=1, seed=seed)["simulated"][0]["wall_minutes"] for seed in range(12)}
        self.assertGreater(len(found), 1)

    def test_result_of_a_count_does_not_depend_on_the_other_counts(self):
        alone = self.simulate(self.RUN, runners=[2])["simulated"][0]
        self.assertEqual(self.simulate(self.RUN, runners=[1, 3, 2])["simulated"][2], alone)

    def test_percentiles_for_any_number_of_rounds(self):
        for rounds in (1, 2, 7, 500):
            with self.subTest(rounds=rounds):
                found = self.simulate(self.RUN, runners=[2], rounds=rounds)["simulated"][0]
                low, middle, high = found["wall_minutes_p10"], found["wall_minutes"], found["wall_minutes_p90"]
                self.assertTrue(3 <= low <= middle <= high <= 4, found)
                if rounds == 1:
                    self.assertEqual(low, high)
                if rounds == 500:
                    self.assertLess(low, high)

    def test_default_rounds_and_seed(self):
        document = json.loads(self.text("simulate", self.file("run.json", self.RUN), "--json"))
        self.assertEqual((document["command"], document["rounds"], document["seed"]), ("simulate", 300, 0))
        self.assertEqual([item["runners"] for item in document["runs"][0]["simulated"]], [2, 4, 6, 8])


class BadRunTest(ScriptTest):
    def check(self, content, *fragments):
        self.assert_bad(self.run_script("measure", self.file("bad.json", content)), "bad.json", *fragments)

    def changed(self, **values):
        run = example()
        run["jobs"][1].update(values)
        return run

    def test_missing_file(self):
        self.assert_bad(self.run_script("measure", self.folder / "none.json"), "none.json: cannot read the file")
        self.assert_bad(self.run_script("measure", self.folder), "cannot read the file")

    def test_every_command_and_format(self):
        path = self.file("bad.json", {})
        for args in (["measure", "--json"], ["simulate"], ["simulate", "--json"]):
            with self.subTest(args):
                self.assert_bad(self.run_script(*args, path), 'no "jobs" list')

    def test_good_file_before_a_bad_one_prints_nothing(self):
        self.assert_bad(self.run_script("measure", self.file("run.json", example()), self.folder / "none.json"), "none.json")

    def test_invalid_json(self):
        for content in ("", "{", "not json", b"\xff\xfe\xff", b"\x80abc", "[" * 200000):
            with self.subTest(content[:10]):
                self.check(content, "not valid JSON")

    def test_no_jobs_list(self):
        for content in ({}, [], "null", "5", {"jobs": None}, {"jobs": {}}):
            with self.subTest(content):
                self.check(content, 'no "jobs" list')

    def test_no_job_ran(self):
        self.check({"jobs": []}, "no job ran")
        self.check({"jobs": [job("Docs", 0, 0, "skipped")]}, "no job ran")

    def test_job_without_a_name(self):
        for item in (None, 5, {}, {"name": 5}):
            with self.subTest(item):
                self.check({"jobs": [item]}, "job 1 has no name")

    def test_unfinished_job(self):
        for values in (
            {"status": "in_progress", "conclusion": "", "completedAt": NOT_SET},
            {"status": "queued", "conclusion": None, "startedAt": None, "completedAt": None},
            {"status": None, "conclusion": "", "completedAt": NOT_SET},
        ):
            with self.subTest(values):
                self.check(self.changed(**values), 'not finished: "API tests (1)"')

    def test_job_without_times(self):
        for values in (
            {"startedAt": None, "completedAt": None},
            {"startedAt": NOT_SET, "completedAt": NOT_SET},
            {"startedAt": NOT_SET},
            {"completedAt": NOT_SET},
            {"completedAt": ""},
        ):
            with self.subTest(values):
                self.check(self.changed(**values), 'no start or end time: "API tests (1)"')

    def test_wrong_timestamp(self):
        for value in ("yesterday", 5, ["x"], "2026-13-01T00:00:00Z", "2026-01-05T09:00:00+99:00"):
            with self.subTest(value):
                self.check(self.changed(startedAt=value), "API tests (1)", "not a timestamp")
        self.check({**example(), "createdAt": "soon"}, "createdAt", "not a timestamp")

    def test_job_that_ends_before_it_starts(self):
        self.check(self.changed(completedAt=at(-5)), "ends before it starts")

    def test_incomplete_page_of_the_rest_api(self):
        self.check({**example(), "total_count": 45}, "holds 5 of the 45 jobs")


class BadPlanTest(ScriptTest):
    def check(self, plan, *fragments):
        path = self.file("plan.json", plan)
        self.assert_bad(self.run_script("simulate", self.file("run.json", example()), "--plan", path), *fragments)

    def test_missing_or_broken_file(self):
        run = self.file("run.json", example())
        self.assert_bad(self.run_script("simulate", run, "--plan", self.folder / "none.json"), "none.json")
        self.check("{", "plan.json: not valid JSON")
        self.check([], "must be an object")

    def test_unknown_keys(self):
        self.check({"need": {}}, 'unknown key "need"')
        self.check({"split": {"^API": {"into": 2, "setup": 1, "parts": 2}}}, 'unknown key "parts"')
        self.check({"add": {"Lint": {"minutes": 2}}}, 'unknown key "minutes"')

    def test_wrong_types(self):
        for plan in (
            {"needs": []},
            {"needs": {"^Report": "^API"}},
            {"needs": {"^Report": [5]}},
            {"drop": "^API"},
            {"drop": None},
            {"cut": "45"},
            {"cut": True},
            {"cut": -1},
            {"split": {"^API": 5}},
            {"split": {"^API": {"into": 2, "setup": None}}},
            {"add": ["Lint"]},
            {"add": {"Lint": {"seconds": 5, "needs": "^Web"}}},
        ):
            with self.subTest(plan):
                self.check(plan, "plan.json", "must be")
        self.check('{"cut": NaN}', "number of seconds")
        self.check('{"cut": 1e999}', "number of seconds")

    def test_missing_values(self):
        self.check({"split": {"^API": {"into": 2}}}, '"setup" is missing')
        self.check({"add": {"Lint": {}}}, '"seconds" is missing')

    def test_invalid_pattern(self):
        for plan in (
            {"drop": ["(API"]},
            {"needs": {"(API": []}},
            {"needs": {"^API": ["(Web"]}},
            {"split": {"(API": {"into": 2, "setup": 1}}},
            {"add": {"Lint": {"seconds": 5, "needs": ["(Web"]}}},
        ):
            with self.subTest(plan):
                self.check(plan, "invalid pattern")

    def test_split_into(self):
        for into in (0, -3, 1, 2.5, "3", True, None, 10**9):
            with self.subTest(into):
                self.check({"split": {"^API": {"into": into, "setup": 60}}}, '"into" must be a whole number from 2')
        self.check({"split": {"^API": {"into": 1, "setup": 60, "longest": 0.5}}}, '"into"')

    def test_split_longest(self):
        for longest in (0, -0.5, 1.01, "0.5", True):
            with self.subTest(longest):
                self.check({"split": {"^API": {"into": 3, "setup": 60, "longest": longest}}}, '"longest" must be a share')
        self.check({"split": {"^API": {"into": 3, "setup": 60, "longest": 0.1}}}, "at least 0.33")

    def test_split_that_matches_nothing(self):
        self.check({"split": {"^Browser": {"into": 3, "setup": 60}}}, 'no job matches "^Browser"')
        self.check({"drop": ["^API"], "split": {"^API": {"into": 3, "setup": 60}}}, 'no job matches "^API"')

    def test_split_that_does_not_fit_the_run(self):
        self.check({"split": {"^API": {"into": 3, "setup": 250}}}, "longer than the job", "API tests (2)")
        both = {"^API": {"into": 3, "setup": 60}, "tests": {"into": 2, "setup": 60}}
        self.check({"split": both}, "more than one pattern")

    def test_jobs_that_wait_for_each_other(self):
        self.check({"needs": {"^Web": ["^Report"], "^Report": ["^API"], "^API": ["^Web"]}}, "wait for each other", "Web build")
        self.check(
            {"needs": {"\\(1\\)": ["\\(2\\)"], "\\(2\\)": ["\\(1\\)"], "^Report": ["^API"]}},
            '"API tests (1)" -> "API tests (2)" -> "API tests (1)"',
        )

    def test_added_job_that_exists(self):
        self.check({"add": {"Report": {"seconds": 5}}}, 'already a job "Report"')

    def test_plan_that_leaves_no_job(self):
        self.check({"drop": ["."]}, "leaves no job")


class BadArgumentsTest(ScriptTest):
    def test_values(self):
        run = self.file("run.json", example())
        for args, fragment in (
            (["--runners", "0"], "--runners must be 1 or more"),
            (["--runners", "4", "-2"], "--runners must be 1 or more"),
            (["--runners", "many"], "--runners"),
            (["--rounds", "0"], "--rounds must be 1 or more"),
            (["--seed", "x"], "--seed"),
            (["--unknown"], "--unknown"),
        ):
            with self.subTest(args):
                self.assert_bad(self.run_script("simulate", run, *args), fragment)

    def test_command(self):
        self.assert_bad(self.run_script())
        self.assert_bad(self.run_script("measure"))
        self.assert_bad(self.run_script("guess", "run.json"), "guess")

    def test_help(self):
        self.assertIn("Simulate the present state first", self.text("--help"))
        self.assertIn("--rounds", self.text("simulate", "--help"))
        self.assertIn("ready jobs beside free runners", self.text("--help"))
        self.assertIn("--runners", self.text("measure", "--help"))


if __name__ == "__main__":
    unittest.main()
