"""Check the public static site without sending invitations or contacting stores.

Run with python3 tests/site_links.py. Includes the preferred URL contract from #48.
"""
import json
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parent.parent
ORIGIN = "https://playleh.com/"
# Invitations are app routes, not sitemap landing pages.
ALIASES = {"index.html": "", "joinLobby.html": "joinLobby"}


class Page(HTMLParser):
    def __init__(self, file):
        super().__init__()
        self.name = file.name
        self.url = ORIGIN + ALIASES.get(self.name, self.name)
        self.in_head = False
        self.canonicals = []
        self.ids = set()
        self.links = []
        self.feed(file.read_text(encoding="utf-8"))
        self.close()
        assert self.canonicals == [self.url], (self.name, self.canonicals)

    def handle_endtag(self, tag):
        if tag == "head":
            self.in_head = False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "head":
            self.in_head = True
        if "id" in a:
            assert a["id"] not in self.ids, (self.name, "duplicate id", a["id"])
            self.ids.add(a["id"])
        if tag == "link" and "canonical" in a.get("rel", "").lower().split():
            assert self.in_head, self.name
            self.canonicals.append(a["href"])
        if tag == "meta":
            if a.get("property") == "og:url":
                assert a["content"] == self.url, self.name
            if a.get("property") == "og:image":
                self.links.append(a["content"])
            if a.get("name", "").lower() in {"robots", "googlebot"} and self.name != "joinLobby.html":
                assert not {"noindex", "none"} & set(a["content"].lower().replace(",", " ").split()), self.name
        self.links.extend(a[key] for key in ("href", "src", "action") if key in a)


def check():
    pages = {p.name: Page(p) for p in ROOT.glob("*.html")}
    assert {"about", "back-top"} <= pages["index.html"].ids
    paths = {urlsplit(page.url).path: name for name, page in pages.items()}
    links = fragments = 0
    for page in pages.values():
        for ref in page.links:
            url = urlsplit(urljoin(page.url, ref))
            if url.hostname != "playleh.com":
                continue
            assert url.scheme == "https", (page.name, ref)
            dest = paths.get(url.path, unquote(url.path).lstrip("/"))
            assert (ROOT / dest).is_file(), (page.name, ref)
            if dest in pages:
                assert url.path == urlsplit(pages[dest].url).path, (page.name, ref)
                if url.fragment:
                    assert unquote(url.fragment) in pages[dest].ids, (page.name, ref)
                    fragments += 1
            links += 1

    for icon in json.loads((ROOT / "site.webmanifest").read_text())["icons"]:
        assert (ROOT / icon["src"].lstrip("/")).is_file(), icon
    locations = ElementTree.parse(ROOT / "sitemap.xml").findall(
        ".//{http://www.sitemaps.org/schemas/sitemap/0.9}loc"
    )
    expected = [page.url for page in pages.values() if page.name != "joinLobby.html"]
    assert sorted(loc.text for loc in locations) == sorted(expected)
    robots = (ROOT / "robots.txt").read_text().splitlines()
    assert "Sitemap: " + ORIGIN + "sitemap.xml" in robots
    assert "User-agent: *" in robots and "Allow: /" in robots
    assert not any(line.lower().startswith("disallow:") and line.split(":", 1)[1].strip() for line in robots)
    print(f"{len(pages)} pages, {links} local references, {fragments} fragments, {len(expected)} sitemap entries passed")


if __name__ == "__main__":
    check()
