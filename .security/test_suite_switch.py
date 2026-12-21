#!/usr/bin/env python3
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('gate_switch', Path(__file__).resolve().parent / 'local-gate.py')
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

SWITCH = {'said': 'no suites, ever', 'time': 'probe time', 'pointer': 'probe pointer'}
GIT = ['git', '-c', 'user.name=probe', '-c', 'user.email=probe@users.noreply.github.com', '-c', 'commit.gpgsign=false']


def git(root, *args):
    return subprocess.run(GIT + list(args), cwd=root, check=True, capture_output=True, text=True).stdout.strip()


@contextlib.contextmanager
def gh_calls_faked(fake):
    with contextlib.ExitStack() as stack:
        for name in ('out', 'send'):
            if hasattr(gate, name):
                stack.enter_context(mock.patch.object(gate, name, fake))
        yield


class Fixture:
    def __init__(self, temp, changed):
        self.root = Path(temp)
        self.tree = self.root / 'tree'
        self.tree.mkdir()
        self.marker = self.root / 'suite-started'
        self.switch = self.root / 'suites-deferred.json'
        fake = self.root / 'bin'
        fake.mkdir()
        for name in ('npm', 'node'):
            (fake / name).write_text('#!/bin/sh\ntouch "%s"\n' % self.marker)
            (fake / name).chmod(stat.S_IRWXU)
        git(self.tree, 'init', '-q', '-b', 'main')
        (self.tree / 'README').write_text('probe\n')
        git(self.tree, 'add', '.')
        git(self.tree, 'commit', '-q', '-m', 'base')
        base = git(self.tree, 'rev-parse', 'HEAD')
        for name, text in changed.items():
            (self.tree / name).write_text(text)
        git(self.tree, 'add', '.')
        git(self.tree, 'commit', '-q', '-m', 'change')
        self.env = dict(os.environ, PATH=str(fake) + os.pathsep + os.environ['PATH'], LOCAL_GATE_BASE=base)
        self.log = self.root / 'step.log'

    def run(self, args, on):
        if on:
            self.switch.write_text(json.dumps(SWITCH))
        with mock.patch.dict(os.environ, {'TOOLBOX_SUITES_DEFERRED_FILE': str(self.switch)}):
            return gate.run_step('Tests: ' + ' '.join(args), args, self.tree, self.log, self.env)


class SuiteSwitch(unittest.TestCase):
    def test_switch_on_does_not_start_the_suite_and_says_so(self):
        with tempfile.TemporaryDirectory() as temp:
            fixture = Fixture(temp, {'good.py': 'x = 1\n', 'good.json': '{}\n'})
            name, code = fixture.run(['npm', 'test'], on=True)
            self.assertEqual(code, 0)
            self.assertFalse(fixture.marker.exists())
            self.assertIn(gate.NOT_RUN_MARK, name)
            self.assertIn('changed files parse-checked', name)
            self.assertIn('parse-checked 2 changed file(s), 0 problem(s)', fixture.log.read_text())

    def test_switch_on_fails_a_changed_file_that_does_not_parse(self):
        with tempfile.TemporaryDirectory() as temp:
            fixture = Fixture(temp, {'bad.py': 'def broken(:\n', 'bad.json': '{', 'bad.sh': 'if then\n'})
            name, code = fixture.run(['npm', 'run', 'test:unit'], on=True)
            self.assertEqual(code, 1)
            self.assertFalse(fixture.marker.exists())
            report = fixture.log.read_text()
            for broken in ('bad.py', 'bad.json', 'bad.sh'):
                self.assertIn(broken, report)

    def test_unreadable_switch_file_counts_as_on(self):
        with tempfile.TemporaryDirectory() as temp:
            fixture = Fixture(temp, {'good.py': 'x = 1\n'})
            fixture.switch.write_text('not json')
            name, code = fixture.run(['npm', 'test'], on=False)
            self.assertEqual(code, 0)
            self.assertFalse(fixture.marker.exists())
            self.assertIn(gate.NOT_RUN_MARK, name)

    def test_switch_off_runs_the_suite_unchanged(self):
        with tempfile.TemporaryDirectory() as temp:
            fixture = Fixture(temp, {'bad.py': 'def broken(:\n'})
            name, code = fixture.run(['npm', 'test'], on=False)
            self.assertEqual(code, 0)
            self.assertTrue(fixture.marker.exists())
            self.assertEqual(name, 'Tests: npm test')

    def test_switch_on_still_runs_steps_that_are_not_suites(self):
        with tempfile.TemporaryDirectory() as temp:
            fixture = Fixture(temp, {'good.py': 'x = 1\n'})
            name, code = fixture.run(['npm', 'run', 'build'], on=True)
            self.assertEqual(code, 0)
            self.assertTrue(fixture.marker.exists())
            self.assertEqual(name, 'Tests: npm run build')

    def test_every_test_runner_form_is_a_suite_and_nothing_else_is(self):
        suites = [['npm', 'test'], ['npm', 'run', 'test:unit'], ['npm', 'run', 'test'], ['node', '--test'], ['python3', '-m', 'unittest', 'discover', '-s', 'tests'],
                  ['sh', 'scripts/nightscout-local-test.sh'], ['/bin/bash', 'tests/busy-checks.sh'], ['/bin/sh', 'tests/run-gate-tests.sh'], ['npx', 'vitest', 'run']]
        others = [['npm', 'ci'], ['npm', 'ci', '--ignore-scripts'], ['npm', 'run', 'typecheck'], ['npm', 'run', 'build'], ['npm', 'run', 'audit'],
                  ['/bin/bash', '-c', 'for f in tests/*.sh; do bash -n "$f" || exit 1; done'], ['python3', '.security/test_gates.py'], ['gitleaks', 'git'],
                  ['.githooks/pre-commit'], ['python3', '.security/lint.py', 'gate']]
        for args in suites:
            self.assertTrue(gate.runs_tests(args), args)
        for args in others:
            self.assertFalse(gate.runs_tests(args), args)

    def test_receipt_and_status_say_the_suite_was_not_run(self):
        sent = []

        def fake_out(args, *rest, **named):
            sent.append(args)
            if '--body-file' in args:
                sent.append(Path(args[args.index('--body-file') + 1]).read_text())
            return ''

        name = 'Tests: npm test (%s: test suite deferred by Peter (t; p): "s"; changed files parse-checked)' % 'NOT RUN'
        results = [('Gitleaks full history', True, 3), (name, True, 0)]
        with gh_calls_faked(fake_out):
            self.assertTrue(gate.record('owner/repo', 'a' * 40, '7', results, ('x', 'y')))
        status = next(args for args in sent if isinstance(args, list) and 'statuses' in ' '.join(args))
        description = next(part for part in status if part.startswith('description='))
        self.assertIn('test suite NOT RUN, deferred by Peter', description)
        body = next(part for part in sent if isinstance(part, str))
        self.assertIn(gate.SUITE_NOT_RUN, body)
        self.assertIn('NOT RUN (changed files parse)', body)
        sent.clear()
        with gh_calls_faked(fake_out):
            gate.record('owner/repo', 'b' * 40, '7', [('Gitleaks full history', True, 3), ('Tests: npm test', True, 9)], ('x', 'y'))
        description = next(part for part in next(args for args in sent if isinstance(args, list) and 'statuses' in ' '.join(args)) if part.startswith('description='))
        self.assertNotIn('NOT RUN', description)
        self.assertNotIn(gate.SUITE_NOT_RUN, next(part for part in sent if isinstance(part, str)))


if __name__ == '__main__':
    unittest.main()
