"""Run with python3 _tests/first_bite.py. Static route contract, independent of live OS caches."""

import json
import unittest
from fnmatch import fnmatchcase
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EVENT = "/events/first-bite-week"
WEB = EVENT + ".html"


class FirstBiteLinks(unittest.TestCase):
    def test_apple_routes(self):
        association = json.loads((ROOT / ".well-known/apple-app-site-association").read_text())
        app, = (entry for entry in association["applinks"]["details"]
                if entry["appID"] == "7XC6678JB7.Play.MahjongLeh.Preview")
        # Apple's first match wins. Guard both nonempty suffixes before the exact event.
        # The .html recovery path must remain outside every native inclusion.
        rules = [
            {k: v for k, v in rule.items() if k != "comment"}
            for rule in app["components"]
            if any(fnmatchcase(path, rule.get("/", "*")) for path in [EVENT, WEB, "/joinLobby"])
        ]
        self.assertEqual(rules, [
            {"#": "no_universal_links", "exclude": True},
            {"/": EVENT, "?": "?*", "exclude": True},
            {"/": EVENT, "#": "?*", "exclude": True},
            {"/": EVENT},
            {"/": "/joinLobby", "?": {"code": "??????"}},
        ])

    def test_browser_handoff(self):
        page = (ROOT / WEB.lstrip("/")).read_text()
        self.assertIn(f'rel="canonical" href="https://playleh.com{WEB}"', page)
        self.assertIn(f'property="og:url" content="https://playleh.com{WEB}"', page)
        self.assertIn('href="mahjongleh://events/first-bite-week"', page)
        self.assertIn('href="https://apps.apple.com/app/mahjongleh/id1546705439"', page)
        self.assertIn('href="https://play.google.com/store/apps/details?id=com.playleh.mahjongleh"', page)
        self.assertNotIn('http-equiv="refresh"', page.lower())
        for action in ["Open MahjongLeh", "打开 MahjongLeh", "Buka MahjongLeh"]:
            with self.subTest(action=action):
                self.assertTrue(any("1.55" in line and action in line for line in page.splitlines()))


if __name__ == "__main__":
    unittest.main()
