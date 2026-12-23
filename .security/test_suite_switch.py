#!/usr/bin/env python3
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


class SuiteSwitch(unittest.TestCase):
    def test_the_switch_parses_changed_files_instead_of_starting_a_suite(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            tree, marker, switch, log = root / 'tree', root / 'suite-started', root / 'suites-deferred.json', root / 'step.log'
            tree.mkdir()
            (root / 'bin').mkdir()
            for name in ('npm', 'node'):
                (root / 'bin' / name).write_text('#!/bin/sh\ntouch "%s"\n' % marker)
                (root / 'bin' / name).chmod(stat.S_IRWXU)
            git(tree, 'init', '-q', '-b', 'main')
            git(tree, 'commit', '-q', '--allow-empty', '-m', 'base')
            env = dict(os.environ, PATH=str(root / 'bin') + os.pathsep + os.environ['PATH'], LOCAL_GATE_BASE=git(tree, 'rev-parse', 'HEAD'))

            def step(files, args, setting):
                marker.unlink(missing_ok=True)
                switch.unlink(missing_ok=True)
                if setting:
                    switch.write_text(setting)
                for name, text in files.items():
                    (tree / name).write_text(text)
                git(tree, 'add', '.')
                git(tree, 'commit', '-q', '--allow-empty', '-m', 'change')
                with mock.patch.dict(os.environ, {'TOOLBOX_SUITES_DEFERRED_FILE': str(switch)}):
                    name, code = gate.run_step('Tests', args, tree, log, env)
                return code, marker.exists(), gate.NOT_RUN_MARK in name

            good = {'good.py': 'x = 1\n', 'good.json': '{}\n'}
            broken = {'bad.py': 'def broken(:\n', 'bad.json': '{', 'bad.sh': 'if then\n'}
            on = json.dumps(SWITCH)
            self.assertEqual(step(good, ['npm', 'test'], on), (0, False, True))
            self.assertEqual(step(good, ['npm', 'test'], 'not json'), (0, False, True))
            self.assertEqual(step(good, ['npm', 'run', 'build'], on), (0, True, False))
            self.assertEqual(step(broken, ['npm', 'test'], on), (1, False, True))
            report = log.read_text()
            for name in broken:
                self.assertIn(name, report)
            self.assertEqual(step(broken, ['npm', 'test'], None), (0, True, False))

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

    def test_the_recorded_pass_says_when_the_suite_was_not_run(self):
        for name, not_run in (('Tests: npm test ' + gate.NOT_RUN_MARK + ')', True), ('Tests: npm test', False)):
            sent = []

            def fake(args, *rest, **named):
                sent.extend(args)
                if '--body-file' in args:
                    sent.append(Path(args[args.index('--body-file') + 1]).read_text())
                return ''

            with mock.patch.object(gate, 'out', fake):
                self.assertTrue(gate.record('owner/repo', 'a' * 40, '7', [('Gitleaks full history', True, 3), (name, True, 0)], ('x', 'y')))
            status = next(part for part in sent if part.startswith('description='))
            self.assertEqual('NOT RUN' in status, not_run)
            self.assertIn('| %s | %s |' % (name, 'NOT RUN (changed files parse)' if not_run else 'PASS'), sent[-1])
            self.assertEqual(gate.SUITE_NOT_RUN in sent[-1], not_run)


if __name__ == '__main__':
    unittest.main()
