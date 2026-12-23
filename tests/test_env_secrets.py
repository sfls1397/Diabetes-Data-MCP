import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sync"))
import sync_from_nightscout as sync

ENV_URL = "http://env-fixture.invalid:1"
ENV_SECRET = "env-fixture-secret"
KC_URL = "http://keychain-fixture.invalid:2"
KC_SECRET = "keychain-fixture-secret"


class EnvFirstTests(unittest.TestCase):
    def load(self, env, keychain):
        calls = []

        def fake_keychain(service, account):
            calls.append(account)
            return keychain.get(account)

        clean = {k: v for k, v in os.environ.items() if k not in ("NIGHTSCOUT_URL", "NIGHTSCOUT_API_SECRET")}
        with patch.dict(os.environ, {**clean, **env}, clear=True), patch.object(sync, "keychain_get", fake_keychain):
            return sync.load_nightscout_auth.__wrapped__(), calls

    def test_each_value_comes_from_the_environment_first_and_else_from_the_keychain(self):
        saved = {"nightscout-url": KC_URL + "/", "api-secret": KC_SECRET}
        for env, result, reads in [
                ({"NIGHTSCOUT_URL": ENV_URL, "NIGHTSCOUT_API_SECRET": ENV_SECRET}, (ENV_URL, ENV_SECRET), []),
                ({"NIGHTSCOUT_API_SECRET": ENV_SECRET}, (KC_URL, ENV_SECRET), ["nightscout-url"]),
                ({"NIGHTSCOUT_URL": ENV_URL}, (ENV_URL, KC_SECRET), ["api-secret"]),
                ({}, (KC_URL, KC_SECRET), ["api-secret", "nightscout-url"]),
                ({"NIGHTSCOUT_URL": "", "NIGHTSCOUT_API_SECRET": "  "}, (KC_URL, KC_SECRET), ["api-secret", "nightscout-url"])]:
            found, calls = self.load(env, saved)
            self.assertEqual((found, sorted(calls)), (result, reads))
        with self.assertRaises(sync.MissingCredentials) as caught:
            self.load({"NIGHTSCOUT_URL": ENV_URL}, {})
        self.assertNotIn(ENV_URL, str(caught.exception))


if __name__ == "__main__":
    unittest.main()
