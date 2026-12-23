#!/usr/bin/env python3
import importlib.util
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from contextlib import nullcontext, redirect_stderr
from io import BytesIO, StringIO

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from tconnectsync.api.tandemsource import TandemSourceApi
import diabetes_tconnectsync

spec = importlib.util.spec_from_file_location('dependency_audit', Path(__file__).with_name('audit.py'))
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


class FixtureApi(TandemSourceApi):
    TDC_OIDC_JWKS_URL = 'https://fixture.invalid/keys'
    TDC_OIDC_CLIENT_ID = 'fixture-client'
    TDC_OIDC_ISSUER = 'fixture-issuer'


class RuntimeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        logging.disable(logging.CRITICAL)
        cls.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.wrong_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    def api(self, *, issuer='fixture-issuer', key=None, expiration=4102444800):
        instance = FixtureApi.__new__(FixtureApi)
        claims = {'iss': issuer, 'aud': 'fixture-client', 'exp': expiration,
                  'pumperId': 'fixture-pumper', 'accountId': 'fixture-account'}
        instance.idToken = jwt.encode(claims, key or self.key, algorithm='RS256', headers={'kid': 'fixture-key'})
        jwk = jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key(), as_dict=True)
        jwk['kid'] = 'fixture-key'
        instance.loginSession = SimpleNamespace(get=lambda _: SimpleNamespace(json=lambda: {'keys': [jwk]}))
        return instance

    def test_a_tandem_token_is_accepted_only_with_the_right_signature_issuer_and_time(self):
        instance = self.api()
        instance.extract_jwt()
        self.assertEqual((instance.pumperId, instance.accountId), ('fixture-pumper', 'fixture-account'))
        for wrong, error in [({'key': self.wrong_key}, jwt.InvalidSignatureError),
                             ({'issuer': 'untrusted-fixture'}, jwt.InvalidIssuerError),
                             ({'expiration': 1}, jwt.ExpiredSignatureError)]:
            with self.assertRaises(error):
                self.api(**wrong).extract_jwt()

    def test_the_combo_mapping_is_applied_once_to_what_tconnectsync_uploads(self):
        from tconnectsync.sync.tandemsource.process_bolus import ProcessBolus
        entries = [{'eventType': 'Combo Bolus', 'insulin': 3.46, 'notes': '', 'pump_event_id': '100,102,103'},
                   {'eventType': 'Combo Bolus', 'insulin': 2.2, 'notes': 'Extended Bolus', 'pump_event_id': '140'}]
        events = [SimpleNamespace(NAME=name, seqNum=seq, bolusId=7, **fields) for name, seq, fields in [
            ('LID_BOLUS_COMPLETED', 100, {'insulinDelivered': 3.46}),
            ('LID_BOLUS_REQUESTED_MSG2', 102, {'standardPercent': 60, 'duration': 120}),
            ('LID_BOLUS_REQUESTED_MSG3', 103, {'totalBolusSize': 5.64}),
            ('LID_BOLEX_COMPLETED', 140, {'insulinDelivered': 2.2})]]
        with patch.object(ProcessBolus, 'process', lambda *_: entries):
            self.assertTrue(diabetes_tconnectsync.install())
            self.assertTrue(diabetes_tconnectsync.install())
            uploaded = ProcessBolus.process(None, events, None, None)
        self.assertEqual([(entry['insulin'], entry['enteredinsulin']) for entry in uploaded], [(3.46, 5.64)])

    def test_a_failure_in_each_stage_exits_nonzero_and_names_only_its_stage_and_kind(self):
        from tconnectsync.nightscout import NightscoutApi
        from tconnectsync.sync.tandemsource.process import ProcessTimeRange
        from tconnectsync.api.common import ApiException
        import requests

        cases = [(TandemSourceApi, 'login', 'Tandem auth', ApiException(401, 'fixture-private-token'), 'auth'),
                 (TandemSourceApi, '_get', 'Tandem fetch', requests.exceptions.Timeout('fixture-private-token'), 'timeout'),
                 (NightscoutApi, 'current_profile', 'Nightscout fetch', ApiException(503, 'fixture-private-token'), 'http_5xx'),
                 (NightscoutApi, 'upload_entry', 'Nightscout upload', ApiException(422, 'fixture-private-token'), 'http_4xx'),
                 (ProcessTimeRange, 'process', 'Tandem parse', ValueError('fixture-private-token'), 'parse')]
        for owner, method, stage, error, category in cases:
            with self.subTest(stage=stage):
                def fail(*args, **kwargs):
                    raise error

                with patch.object(owner, method, fail):
                    diabetes_tconnectsync.install_diagnostics()
                    output = StringIO()
                    with patch('sys.argv', ['fixture']), patch('tconnectsync.main',
                            side_effect=lambda: getattr(owner, method)('fixture-private-token', payload='fixture-private-token')):
                        with redirect_stderr(output):
                            self.assertEqual(diabetes_tconnectsync.main(), 1)
                    record = json.loads(output.getvalue())
                    self.assertEqual(set(record), {'timestamp', 'stage', 'category'})
                    self.assertEqual(record['stage'], stage)
                    self.assertEqual(record['category'], category)
                    self.assertNotIn('fixture-private-token', output.getvalue())

    def test_one_dropped_tandem_call_is_tried_once_more_and_nothing_else_is(self):
        import requests
        dropped = requests.exceptions.ConnectionError('fixture-private-token')
        answered = SimpleNamespace(status_code=200, json=lambda: {'pumps': []})
        forbidden = SimpleNamespace(status_code=403, text='fixture-private-token')
        for outcomes, result, calls in [([dropped, answered], 0, 2), ([dropped, dropped], 1, 2),
                                        ([forbidden], 1, 1)]:
            made = []

            def request(*args, **kwargs):
                made.append(args)
                answer = outcomes[min(len(made), len(outcomes)) - 1]
                if isinstance(answer, Exception):
                    raise answer
                return answer

            instance = self.api()
            instance.accessToken = 'fixture-private-token'
            instance.pumperId = 'fixture-pumper'
            instance._region_urls = {'SOURCE_URL': 'https://fixture.invalid/'}

            def sync():
                instance.get_pumper()
                raise SystemExit(0)

            output = StringIO()
            with patch('tconnectsync.api.tandemsource.base_session', lambda: SimpleNamespace(get=request)), \
                    patch('sys.argv', ['fixture']), patch.object(diabetes_tconnectsync.time, 'sleep'), \
                    patch('tconnectsync.main', side_effect=sync), redirect_stderr(output):
                try:
                    status = diabetes_tconnectsync.main(retries=1)
                except SystemExit as error:
                    status = error.code
            self.assertEqual((status, len(made)), (result, calls))
            self.assertNotIn('fixture-private-token', output.getvalue())

    def test_system_exit_codes_and_success_preserved(self):
        for code in [0, 1, 2]:
            output = StringIO()
            with patch('sys.argv', ['fixture']), patch('tconnectsync.main', side_effect=SystemExit(code)):
                with redirect_stderr(output), self.assertRaises(SystemExit) as result:
                    diabetes_tconnectsync.main()
            self.assertEqual(result.exception.code, code)
            if code:
                self.assertEqual(json.loads(output.getvalue())['stage'], 'sync completion')
            else:
                self.assertEqual(output.getvalue(), '')

    def test_real_import_validation_never_prints_configuration(self):
        for key in ['TCONNECT_REGION', 'PUMP_SERIAL_NUMBER']:
            env = {**os.environ, 'TCONNECT_EMAIL': 'fixture', 'TCONNECT_PASSWORD': 'fixture',
                   'NS_SECRET': 'fixture', 'TCONNECT_REGION': 'US', 'PUMP_SERIAL_NUMBER': '11111111',
                   key: 'fixture-private-token'}
            result = subprocess.run([sys.executable, str(Path(__file__).with_name('diabetes_tconnectsync.py')),
                                     '--combo-selftest'], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stdout, '')
            self.assertNotIn('fixture-private-token', result.stderr)
            record = json.loads(result.stderr)
            self.assertEqual(set(record), {'timestamp', 'category', 'stage'})
            self.assertEqual(record['stage'], 'startup')

    def run_sync_fixture(self, *, count=0, events_present=False, choose_error=None,
                         write_error=None, partial=None, args=(), supported=True, pumps=None):
        import arrow
        import requests
        from tconnectsync.nightscout import NightscoutApi
        from tconnectsync.sync.tandemsource.process import EventClass, ProcessTimeRange
        from tconnectsync.sync.tandemsource.update_profiles import UpdateProfiles
        from tconnectsync.domain.tandemsource.pump_settings import PumpSettings
        from tconnectsync.parser.nightscout import NightscoutEntry

        output = StringIO()
        logger = logging.getLogger('tconnectsync.sync.tandemsource.process')
        old_level, old_propagate = logger.level, logger.propagate
        handler = logging.StreamHandler(output)
        handler.setFormatter(logging.Formatter('2026-11-03 14:35:12 INFO %(message)s'))
        events = [SimpleNamespace(eventTimestamp=arrow.get('2026-11-03T20:00:00Z'), seqNum=42)] if events_present else []
        chooser = SimpleNamespace(choose=Mock(return_value={'assignmentId': 'fixture'}, side_effect=choose_error))
        processor = Mock()
        processor.write.return_value = count
        processor.write.side_effect = write_error
        nightscout = NightscoutApi('https://fixture.invalid', 'fixture', ignore_conn_errors=True)
        nightscout.current_profile = Mock(return_value={'defaultProfile': 'fixture', 'store': {'fixture': {}}})
        pump_settings = SimpleNamespace(profiles=SimpleNamespace(
            activeIdp=1, profile=[SimpleNamespace(name='fixture', idp=1)]))
        updater = Mock()

        def pump_events(*_, **__):
            if partial == 'nightscout':
                nightscout.last_uploaded_entry('fixture')
            return events

        def update_profile(_):
            logging.getLogger('tconnectsync.sync.tandemsource.update_profiles').error(
                'No current pump profile, so skipping profile update')
            return False

        def auto_update(tconnect, nightscout, pretend, features):
            import tconnectsync
            ProcessTimeRange(tconnect, nightscout, chooser.choose(), pretend, tconnectsync.secret, features).process(
                arrow.get('2026-11-03T19:00:00Z'), arrow.get('2026-11-03T21:00:00Z'))
            return 1

        updater.update.side_effect = update_profile
        updater_classes = [Mock(__name__='FixtureUpdater', return_value=updater)] if partial == 'profile' else []
        args = (*args, '--features', 'BASAL') if pumps is None and partial != 'profile' else args
        if pumps is not None:
            updater_classes = [UpdateProfiles]
        tandem = SimpleNamespace(pump_events=pump_events, get_pumper=lambda: {'pumps': pumps})
        version = nullcontext() if supported else patch('importlib.metadata.version', return_value='99.0.0')
        logger.addHandler(handler)
        logger.setLevel(logging.INFO)
        logger.propagate = False
        try:
            logging.disable(logging.NOTSET)
            with patch('sys.argv', ['fixture', *args]), redirect_stderr(output), version, \
                    patch('socket.socket.connect', side_effect=AssertionError('offline fixture')), \
                    patch('tconnectsync.nightscout.requests.get', side_effect=requests.ConnectionError('fixture-private-token')), \
                    patch('tconnectsync.TConnectApi', return_value=SimpleNamespace(tandemsource=tandem)), \
                    patch('tconnectsync.NightscoutApi', return_value=nightscout), \
                    patch('tconnectsync.TandemSourceChooseDevice', return_value=chooser), \
                    patch('tconnectsync.TandemSourceAutoupdate', return_value=SimpleNamespace(process=auto_update)), \
                    patch.object(PumpSettings, 'from_dict', return_value=pump_settings), \
                    patch.object(NightscoutEntry, 'tandemsource_profile_store', return_value={}), \
                    patch.object(EventClass, 'for_event', return_value=SimpleNamespace(name='FIXTURE')), \
                    patch.object(ProcessTimeRange, 'event_classes', {'FIXTURE': Mock(return_value=processor)}), \
                    patch.object(ProcessTimeRange, 'updater_classes', updater_classes):
                try:
                    status = diabetes_tconnectsync.main()
                except SystemExit as error:
                    status = error.code
        finally:
            logging.disable(logging.CRITICAL)
            logger.removeHandler(handler)
            logger.setLevel(old_level)
            logger.propagate = old_propagate
        return status, output.getvalue().splitlines()

    def test_one_shot_sync_completion_event_counts(self):
        for count, events_present, last in [(0, False, -1), (0, True, 42), (1, True, 42), (70, True, 42)]:
            with self.subTest(count=count, events_present=events_present):
                status, lines = self.run_sync_fixture(count=count, events_present=events_present)
                self.assertEqual(status, 0)
                self.assertFalse(any(line.startswith('{') for line in lines))
                self.assertEqual(lines[-1], f'2026-11-03 14:35:12 INFO Processed {count} events. Last event ID seen: {last}')

        status, lines = self.run_sync_fixture(pumps=[{'assignmentId': 'fixture', 'settings': {'details': {'fixture': True}}}])
        self.assertEqual((status, [line for line in lines if line.startswith('{')]), (0, []))

    def test_one_shot_sync_failures_are_not_empty_successes(self):
        from tconnectsync.api.common import ApiException, ApiLoginException

        cases = [({'choose_error': ApiLoginException(401, 'fixture-private-token')}, 'auth', False),
                 ({'events_present': True, 'write_error': ApiException(503, 'fixture-private-token')}, 'http_5xx', False),
                 ({'partial': 'nightscout', 'args': ('--verbose',)}, 'transport', True),
                 ({'partial': 'profile'}, 'unknown', True),
                 ({'pumps': []}, 'unknown', True),
                 ({'pumps': [{'assignmentId': 'fixture'}]}, 'unknown', True),
                 ({'args': ('--auto-u',)}, 'unknown', True),
                 ({'supported': False}, 'unknown', True)]
        for options, category, terminal in cases:
            with self.subTest(options=options):
                status, lines = self.run_sync_fixture(**options)
                self.assertEqual(status, 1)
                records = [json.loads(line) for line in lines if line.startswith('{')]
                self.assertIn(category, [record['category'] for record in records])
                self.assertEqual(any('Processed 0 events.' in line for line in lines), terminal)
                self.assertNotIn('fixture-private-token', '\n'.join(lines))

    def test_an_auto_update_retry_logs_only_its_stage_and_kind(self):
        import tconnectsync
        import tconnectsync.sync.tandemsource.autoupdate as autoupdate
        from tconnectsync.api.common import ApiException
        output = StringIO()
        logger = logging.getLogger(autoupdate.__name__)
        handler = logging.StreamHandler(output)
        logger.addHandler(handler)
        self.addCleanup(logger.removeHandler, handler)
        self.addCleanup(logging.disable, logging.CRITICAL)
        logging.disable(logging.NOTSET)
        instance = autoupdate.TandemSourceAutoupdate(SimpleNamespace(
            AUTOUPDATE_MAX_LOOP_INVOCATIONS=3, AUTOUPDATE_API_FAILURE_MINUTES=0, AUTOUPDATE_DEFAULT_SLEEP_SECONDS=300))
        api = TandemSourceApi.__new__(TandemSourceApi)

        def cycle():
            tconnectsync.parse_args()
            return instance.process(SimpleNamespace(tandemsource=api), None, False)
        with patch.object(TandemSourceApi, 'get_pumper', side_effect=ApiException(503, 'fixture-private-token')), \
                patch.object(autoupdate.time, 'sleep'), patch('tconnectsync.main', side_effect=cycle), \
                patch('sys.argv', ['fixture', '--auto-update']), redirect_stderr(output):
            self.assertEqual(diabetes_tconnectsync.main(), 0)
        self.assertNotIn('fixture-private-token', output.getvalue())
        records = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([(record['stage'], record['category']) for record in records], [('Tandem fetch', 'http_5xx')] * 3)

    def test_invalid_arguments_are_private_and_help_remains_available(self):
        for arguments in [['--days', 'fixture-private-token'], ['--fixture-private-token']]:
            result = subprocess.run([sys.executable, diabetes_tconnectsync.__file__, *arguments],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 2)
            self.assertNotIn('fixture-private-token', result.stdout + result.stderr)
            record = json.loads(result.stderr)
            self.assertEqual(set(record), {'timestamp', 'category', 'stage'})
            self.assertEqual((record['category'], record['stage']), ('parse', 'startup'))
        result = subprocess.run([sys.executable, diabetes_tconnectsync.__file__, '--help'], capture_output=True, text=True)
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        self.assertIn('--features', result.stdout)

    def test_a_dependency_audit_blocks_on_an_advisory_an_outage_or_an_incomplete_answer(self):
        def answer(**outcome):
            with patch.object(audit.urllib.request, 'urlopen', **outcome):
                return audit.findings({'pyjwt': '2.8.0'})
        with self.assertRaises(OSError):
            answer(side_effect=OSError('fixture outage'))
        for data in [{'results': []}, {'results': [{'error': 'fixture'}]}, {'results': [{'next_page_token': 'fixture'}]}]:
            with self.assertRaises(RuntimeError):
                answer(return_value=BytesIO(json.dumps(data).encode()))
        found = answer(return_value=BytesIO(b'{"results":[{"vulns":[{"id":"GHSA-fixture"}]}]}'))
        self.assertEqual(found, [('pyjwt', 'GHSA-fixture')])

    def catch_up(self, argv, rows):
        from tconnectsync import secret
        urls = []

        def get(url, **_):
            urls.append(url)
            event_type = 'Temp Basal' if 'Temp%20Basal' in url else 'Combo Bolus'
            row = rows.get(event_type)
            return SimpleNamespace(status_code=200, json=lambda: [row] if row else [])

        output = StringIO()
        with patch('tconnectsync.nightscout.requests.get', side_effect=get), \
                patch.object(secret, 'NS_URL', 'https://fixture.invalid/'), \
                patch.object(secret, 'NS_SECRET', 'fixture-private-token'), \
                patch.object(secret, 'TIMEZONE_NAME', 'America/Chicago'), \
                redirect_stderr(output):
            result = diabetes_tconnectsync.catch_up_arguments(argv)
        return result, output.getvalue(), urls

    def test_catch_up_arguments_heal_a_stalled_pump_and_stay_one_day_otherwise(self):
        import arrow
        features = ['--features', 'BASAL', 'BOLUS', 'PUMP_EVENTS', 'PROFILES']
        argv = ['fixture', '--catch-up'] + features
        recent = arrow.utcnow().shift(minutes=-50).isoformat()
        result, output, urls = self.catch_up(argv, {'Temp Basal': {'created_at': recent}})
        self.assertEqual(result[:-4], ['fixture'] + features)
        self.assertEqual(result[-4], '--start-date')
        self.assertEqual(result[-2], '--end-date')
        self.assertTrue(result[-3].endswith(('-06:00', '-05:00')))
        self.assertAlmostEqual((arrow.get(result[-1]) - arrow.get(result[-3])).total_seconds(), 86400)
        self.assertEqual(output, '')
        self.assertEqual(len(urls), 2)
        self.assertTrue(all('find[created_at][$gte]=' in url for url in urls))
        self.assertTrue(all('fixture-private-token' not in url for url in urls))

        basal = arrow.utcnow().shift(days=-3, hours=-13)
        bolus = basal.shift(hours=-2)
        result, output, _ = self.catch_up(argv, {'Temp Basal': {'created_at': basal.isoformat()},
                                                 'Combo Bolus': {'created_at': bolus.isoformat()}})
        self.assertEqual(result[:-4], ['fixture'] + features)
        self.assertEqual(result[-4], '--start-date')
        self.assertEqual(arrow.get(result[-3]), bolus)
        self.assertTrue(result[-3].endswith(('-06:00', '-05:00')))
        self.assertEqual(result[-2], '--end-date')
        self.assertLess(abs((arrow.get(result[-1]) - arrow.utcnow()).total_seconds()), 60)
        self.assertIn('Catching up', output)
        self.assertNotIn('fixture-private-token', output)

        result, _, _ = self.catch_up(argv, {})
        self.assertLess(abs((arrow.get(result[-3]) - arrow.utcnow().shift(days=-28)).total_seconds()), 60)

        result, output, urls = self.catch_up(['fixture', '--days', '1'], {})
        self.assertEqual((result, output, urls), (['fixture', '--days', '1'], '', []))

    def test_catch_up_starts_at_whichever_type_lags_and_keeps_utc_across_dst(self):
        import arrow
        for instant in ['2026-11-02T07:35:00Z', '2026-03-09T07:35:00Z']:
            now = arrow.get(instant)
            for lagging_type in ['Temp Basal', 'Combo Bolus']:
                rows = {kind: {'created_at': now.shift(hours=-2).isoformat()}
                        for kind in ['Temp Basal', 'Combo Bolus']}
                rows[lagging_type]['created_at'] = now.shift(days=-4).isoformat()
                with patch('arrow.utcnow', return_value=now):
                    result, _, _ = self.catch_up(['fixture', '--catch-up'], rows)
                self.assertEqual((arrow.get(result[-3]), arrow.get(result[-1])), (now.shift(days=-4), now))

    def test_login_and_pump_selection_logs_never_carry_a_token_serial_or_traceback(self):
        diabetes_tconnectsync.install()
        output = StringIO()
        handler = logging.StreamHandler(output)
        self.addCleanup(logging.disable, logging.CRITICAL)
        logging.disable(logging.NOTSET)
        for name in ['api.tandemsource', 'sync.tandemsource.choose_device', 'sync.tandemsource.process']:
            logger = logging.getLogger('tconnectsync.' + name)
            self.addCleanup(logger.setLevel, logger.level)
            self.addCleanup(logger.removeHandler, handler)
            logger.addHandler(handler)
            logger.setLevel(logging.INFO)
            if name.endswith('process'):
                logger.info('Processed 3 events')
                continue
            logger.info('Using pump with serial: %s', 'fixture-private-token')
            try:
                raise ValueError('fixture-private-token')
            except ValueError:
                logger.exception('login failed: %s', 'fixture-private-token')
        self.assertNotIn('fixture-private-token', output.getvalue())
        self.assertIn('Tandem authentication: error', output.getvalue())
        self.assertIn('Processed 3 events', output.getvalue())

    def test_a_failed_catch_up_lookup_stops_the_sync_even_when_connection_errors_are_ignored(self):
        import requests
        from tconnectsync import secret
        diabetes_tconnectsync.install_diagnostics()
        for outcome, category in [
                ({'side_effect': requests.exceptions.ConnectionError('fixture-private-token')}, 'transport'),
                ({'return_value': SimpleNamespace(status_code=503, text='fixture-private-token')}, 'http_5xx')]:
            output = StringIO()
            with patch('tconnectsync.nightscout.requests.get', **outcome), \
                    patch.object(secret, 'NS_IGNORE_CONN_ERRORS', True), \
                    patch.object(secret, 'NS_SECRET', 'fixture-private-token'), \
                    patch('sys.argv', ['fixture', '--catch-up']), \
                    patch('tconnectsync.main', side_effect=AssertionError('no 28-day window on a failed lookup')):
                with redirect_stderr(output):
                    self.assertEqual(diabetes_tconnectsync.main(), 1)
            record = json.loads(output.getvalue())
            self.assertEqual((record['stage'], record['category']), ('Nightscout fetch', category))
            self.assertNotIn('fixture-private-token', output.getvalue())


if __name__ == '__main__':
    unittest.main()
