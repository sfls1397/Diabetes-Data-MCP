#!/usr/bin/env python3
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent


def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


languages = module('language_checks', 'languages.py')
merge = module('verified_merge', 'merge-pr.py')
runner = module('local_gate', 'local-gate.py')


class Standard(unittest.TestCase):
    def test_a_private_commit_message_blocks_and_a_tool_trailer_passes(self):
        with tempfile.TemporaryDirectory() as temp:
            message = Path(temp) / 'message'
            for text, code in (('Fix parsing\n\nCo-authored-by: Tool <noreply@anthropic.com>', 0),
                               ('Contact: fixture@private.invalid-domain.org', 1),
                               ('Run on fixture' + '.' + 'lan', 1),
                               ('Saved to /Users/' + 'fixture-owner', 1)):
                message.write_text(text)
                result = subprocess.run([sys.executable, str(HERE / 'metadata.py'), 'message', str(message)], capture_output=True)
                self.assertEqual(result.returncode, code, text)

    def test_every_history_scan_reads_only_the_checked_commits_and_blocks_a_private_author(self):
        with tempfile.TemporaryDirectory() as temp:
            root, tools = Path(temp) / 'repo', Path(temp) / 'home/.local/bin'
            for folder in (root / '.githooks', root / '.security', tools):
                folder.mkdir(parents=True)
            shutil.copy(HERE.parent / '.githooks/pre-push', root / '.githooks')
            shutil.copy(HERE / 'metadata.py', root / '.security')
            (root / '.security/scan.py').write_text('import pathlib, sys\nsys.exit(pathlib.Path("unsafe").exists())\n')
            (root / '.mailmap').write_text('probe <probe@users.noreply.github.com> <probe@users.noreply.github.com.invalid>\n')
            env = dict(os.environ, HOME=str(Path(temp) / 'home'), PATH=str(tools) + os.pathsep + os.environ['PATH'],
                       GIT_COMMITTER_NAME='probe', GIT_COMMITTER_EMAIL='noreply@github.com')

            def run(args, lines=''):
                return subprocess.run(args, cwd=root, env=env, input=lines, capture_output=True, text=True)

            def commit(email):
                made = run(['git', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '--author', 'probe <%s>' % email, '-m', 'probe'])
                self.assertEqual(made.returncode, 0, made.stderr)
                return run(['git', 'rev-parse', 'HEAD']).stdout.strip()

            def push(*lines):
                return run(['sh', '.githooks/pre-push', 'origin', 'https://example.invalid/repo.git'], ''.join(lines))

            run(['git', 'init', '-q', '-b', 'main'])
            run(['git', 'add', '.'])
            checked = commit('probe@users.noreply.github.com')
            run(['git', 'checkout', '-q', '-b', 'scratch'])
            foreign = commit('probe@users.noreply.github.com.invalid')
            run(['git', 'checkout', '-q', 'main'])
            (tools / 'gitleaks').write_text('#!/bin/sh\nrange=--all\nfor arg in "$@"; do case "$arg" in --log-opts=*) range=${arg#--log-opts=} ;; esac; done\n'
                                            'if [ -f refuse ] || git rev-list $range | grep -q ' + foreign + '; then exit 1; fi\n')
            (tools / 'gitleaks').chmod(0o755)
            scans = [args for args in [step[1] for step in runner.STANDARD] + merge.full_gates()
                     if args[0] == 'gitleaks' or 'history' in args]
            self.assertEqual(len(scans), 4)
            for args in scans:
                result = run(args)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            zero = '0' * 40
            clean = 'refs/heads/main %s refs/heads/main %s\n' % (checked, zero)
            for lines in ([clean], ['(delete) %s refs/heads/old %s\n' % (zero, checked)]):
                result = push(*lines)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            blocked = push(clean, 'refs/heads/scratch %s refs/heads/scratch %s\n' % (foreign, zero))
            self.assertNotEqual(blocked.returncode, 0)
            self.assertIn(foreign[:12], blocked.stdout)
            (root / 'refuse').touch()
            self.assertNotEqual(push(clean).returncode, 0, 'a push gitleaks refuses')
            (root / 'unsafe').touch()
            self.assertNotEqual(push(clean).returncode, 0)
            run(['git', 'checkout', '-q', 'scratch'])
            for args in scans:
                self.assertNotEqual(run(args).returncode, 0, args)

    def test_extensionless_shell_is_checked(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'wrapper').write_text('#!/bin/sh\nPREFIX= cd /tmp\n')
            with self.assertRaises(RuntimeError):
                languages.check(root)

    def test_merge_requires_recorded_local_gate(self):
        def status(state, ident=1, login='owner', context='local-gate'):
            return {'context': context, 'id': ident, 'state': state, 'creator': {'login': login}}
        self.assertTrue(merge.gate_passed([status('success')], 'owner'))
        self.assertFalse(merge.gate_passed([], 'owner'))
        self.assertFalse(merge.gate_passed([status('pending')], 'owner'))
        self.assertFalse(merge.gate_passed([status('failure')], 'owner'))
        self.assertFalse(merge.gate_passed([status('success', login='someone-else')], 'owner'))
        self.assertFalse(merge.gate_passed([status('success', context='gitleaks')], 'owner'))
        self.assertFalse(merge.gate_passed([status('success'), status('failure', ident=2)], 'owner'))
        self.assertTrue(merge.gate_passed([status('failure'), status('success', ident=2)], 'owner'))

    def test_lint_runs_between_npm_ci_and_the_tests_and_a_malformed_list_stops_the_gate(self):
        with tempfile.TemporaryDirectory() as temp:
            config = Path(temp) / '.security/local-gate.json'
            config.parent.mkdir()
            config.write_text('{"tests": [["npm", "ci"], ["npm", "test"]]}')
            commands = [args for _, args in runner.steps(Path(temp))]
            order = [commands.index(args) for args in (['npm', 'ci'], ['python3', '.security/lint.py', 'gate'], ['npm', 'test'])]
            self.assertEqual(order, sorted(order))
            self.assertIn(['python3', '.security/scan.py', 'all'], commands)
            config.write_text('{"tests": ["npm test"]}')
            with self.assertRaises(runner.GateError):
                runner.steps(Path(temp))

    def test_the_gate_shows_a_step_s_own_warning_line(self):
        text = 'gate-warning: passed only on retry: carbs TEST-CARB-004\n  gate-warning: indented test output\nordinary gate-warning: mid-line\n'
        shown = runner.warning_lines(text)
        self.assertEqual(len(shown), 1)
        self.assertIn('passed only on retry: carbs TEST-CARB-004', shown[0])


if __name__ == '__main__':
    unittest.main()
