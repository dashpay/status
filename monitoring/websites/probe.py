#!/usr/bin/env python3
"""Bounded, unauthenticated website probes. Run only on the status host.

Two things are measured. How fast the homepages answer (`probe`, for the
Websites page), and whether a list of pages still are the pages they are
supposed to be (`check_page`, "page checks": monitoring files a fault when one
is not, see README.md beside this file).
"""
import argparse
import concurrent.futures
import datetime
import fcntl
from html.parser import HTMLParser
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urljoin, urlsplit

SITES = ('dash.dev', 'dash.org')
INTERVAL = 300
RETENTION = 7 * 86400
MAX_BYTES = 4 * 1024 * 1024
REQUEST_SECONDS = 25
PROBE_REQUESTS = 5

# Faucets read through their public status API, one request a run. `minBalance`
# (tDASH): below it the faucet is not in order and wants a top-up. Its own site,
# so that it has its own incident and its own row on the Remediation page.
FAUCETS = (dict(site='faucet.thepasta.org', path='/api/status', network='testnet', minBalance=4000),)
FAUCET_BYTES = 64 * 1024

# Page checks. Each page is asked for at https://www.<site><path> (or at the
# `host` it names) and must be that page: the address it ends at, its title, and a phrase or two of its own
# text. The phrases are the page's content, not the menu every page carries.
# `markers` off: the page shows headlines (forum thread titles, blog posts),
# where a word such as "hacked" is news or conversation. `downloads`: every link
# to an installer or archive on the page must be this (host and path, matched
# whole), and there must be at least one.
SHAPE_SITE = 'dash.org'
RELEASE_ASSET = r'github\.com/dashpay/[A-Za-z0-9._-]+/releases/download/[A-Za-z0-9._+/-]+'
SHAPE_PAGES = (
    dict(path='/', title='Dash is Digital Cash', phrases=('Download Wallet', 'Integrate Dash payments')),
    dict(path='/download/', title='Download Dash', phrases=('Mobile Wallets', 'DashPay'), downloads=RELEASE_ASSET),
    dict(path='/dashpay/', title='DashPay', phrases=('The most secure way to hold and use Dash',)),
    dict(path='/buy/', title='Buy Dash', phrases=('Buying Dash online',)),
    dict(path='/masternodes/', title='Masternodes', phrases=('How Masternodes Work',)),
    dict(path='/developers/', title='Build Next Generation Apps', phrases=('Dash Developer Portal',)),
    dict(path='/evolution/', title='Evolution', phrases=('Dash Evolution Changes Everything',)),
    dict(path='/community/', title='Connect, Learn', phrases=('Engage with the community',)),
    dict(path='/blog/', title='Blog', phrases=('Read Article',), markers=False),
    dict(path='/forum/', title='Dash Forum', phrases=('Forum statistics', 'XenForo'), markers=False),
    # Yappr is an app the browser draws: "Yappr" is all the text its HTML has, so there is nothing to measure or
    # compare. `app` is the network the page must name in its own configuration, and its scripts must be those of its
    # own path, which is what tells /testing/ from /staging/. `hops`: see the longest run, below.
    dict(site='yap.pr', host='yap.pr', path='/', title='Yappr', app='mainnet', hops=1),
    dict(site='yap.pr', host='yap.pr', path='/testing/', title='Yappr', app='testnet', hops=1),
    dict(site='yap.pr', host='yap.pr', path='/staging/', title='Yappr', app='testnet', hops=1),
    dict(site='yappr.pages.dev', host='yappr.pages.dev', path='/', title='Yappr', app='mainnet', hops=1),
)
APP_CONFIG = 'yappr-contract-config'  # the <meta> a Yappr build writes its effective settings into
MIN_TEXT = 1000  # characters of visible text; an error page or an empty shell has fewer
# Words a defaced page carries and these pages do not. The name is what is reported, never the page's text.
MARKERS = (('hacked by', re.compile(r'\bhacked\s+by\b', re.I)), ('defaced', re.compile(r'\bdefaced\b', re.I)),
           ('pwned', re.compile(r'\b(?:pwn(?:e)?d|0wned)\b', re.I)), ('h4ck', re.compile(r'\bh4ck', re.I)))
DOWNLOAD = re.compile(r'\.(?:apk|aab|ipa|dmg|pkg|exe|msi|zip|gz|tgz|xz|bz2|deb|rpm|appimage|asc|sig)$', re.I)
# How alike the words of a page are to those of its last good reading: the
# words both have, over the words either has. Two different pages of dash.org
# score up to 0.5, the same page read twice 1.0. Below 0.6 is, for example, a
# quarter of the words replaced by others, or four in ten removed.
SIMILARITY_MIN = 0.6
# A page that changed that much at once is reported for this long, and then the
# new text is taken as what the page says now: nobody has to reset anything.
ACCEPT_AFTER = 24 * 3600
# A last good reading older than this is not compared with: after a long gap
# (the collector off, the page wrong for a week) a page with news on it has
# moved on by itself.
BASELINE_MAX_AGE = 7 * 86400
MAX_TOKENS = 4000
SHAPE_HOPS = 2
PLAIN_ERROR = re.compile(r'^[A-Za-z0-9 ().,-]{1,80}$')
# HTML is never parsed in the collector's own process, the homepages of the
# timing probes included. It is read in a child process with limits of its own:
# Python's parser takes minutes over a few kilobytes of a certain malformed
# markup, and hundreds of megabytes over one megabyte of another, and whoever
# controls a page controls its markup. A page that is too large, or takes too
# much processor time or memory, is "could not be read", and the other pages
# are unaffected.
JUDGE_BYTES = 1024 * 1024
JUDGE_SECONDS = 10  # wall clock; a child that had the processor is stopped by the next limit first
JUDGE_CPU_SECONDS = 6
JUDGE_MEMORY = 128 * 1024 * 1024
JUDGE = [sys.executable, '-I', '-B', os.path.abspath(__file__), '--judge']
JUDGES = 2
JUDGING = threading.BoundedSemaphore(JUDGES)
# Memory: two children of 128 MiB, the collector itself, and up to fifteen curl
# processes stay under the unit's 512 MiB; the unit also has OOMPolicy=continue,
# so that a child the kernel kills is one page not read and not the end of the run.
# The longest a run can take: the two timing probes side by side (5 requests of
# 25 s, then their homepages read: 10 s), then every page at once (3 requests
# of 25 s), then the reading, two pages at a time (5 rounds of 10 s): 260 s.
# The unit allows 280. The four pages with `hops=1` add nothing to that: they
# are fetched after 2 requests, and read (2 rounds) before the third is over.


class CollectorTrouble(Exception):
    """The collector could not do its work, whatever the page is like: no verdict on the page."""


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def allowed(url, site):
    u = urlsplit(url)
    return (u.scheme == 'https' and u.hostname in (site, 'www.' + site)
            and u.port in (None, 443) and not u.username and not u.password)


class PageHints(HTMLParser):
    def __init__(self):
        super().__init__()
        self.counts = dict(scripts=0, blockingScripts=0, stylesheets=0, images=0, imagesWithoutDimensions=0)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == 'script' and a.get('src'):
            self.counts['scripts'] += 1
            if not any(k in a for k in ('async', 'defer')) and a.get('type', '').lower() != 'module':
                self.counts['blockingScripts'] += 1
        if tag == 'link' and 'stylesheet' in a.get('rel', '').lower().split():
            self.counts['stylesheets'] += 1
        if tag == 'img':
            self.counts['images'] += 1
            if not a.get('width') or not a.get('height'):
                self.counts['imagesWithoutDimensions'] += 1


def fetch_hop(url, directory):
    body, headers = Path(directory) / 'body', Path(directory) / 'headers'
    p = subprocess.run(['curl', '--disable', '--silent', '--show-error', '--noproxy', '*',
                        '--ipv4', '--compressed', '--proto', '=https', '--max-time', '20',
                        '--connect-timeout', '8', '--max-filesize', str(MAX_BYTES),
                        '--user-agent', 'DashStatusWebsiteProbe/1.0', '--dump-header', str(headers),
                        '--output', str(body), '--write-out', '%{json}', url],
                       capture_output=True, text=True, timeout=REQUEST_SECONDS)
    if p.returncode:
        # Do not publish raw curl diagnostics, headers, addresses, or cookies.
        codes = {6: 'DNS lookup failed', 7: 'Connection failed', 28: 'Request timed out',
                 60: 'TLS certificate validation failed', 63: 'HTML exceeds the 4 MiB probe limit'}
        raise ValueError(codes.get(p.returncode, 'HTTPS probe failed (curl %d)' % p.returncode))
    metrics = json.loads(p.stdout)
    selected = {}
    for line in headers.read_text(errors='replace').splitlines():
        if line.startswith('HTTP/'):
            selected = {}
        elif ':' in line:
            key, value = line.split(':', 1)
            if key.lower() in ('location', 'content-type', 'content-encoding', 'cache-control', 'age', 'cf-cache-status', 'x-cache', 'cf-mitigated'):
                selected[key.lower()] = value.strip()[:300]
    return metrics, selected, body.read_bytes()[:MAX_BYTES]


def probe(site, fetch=fetch_hop):
    result = {'site': site, 'at': stamp(), 'ok': False}
    url = 'https://' + site + '/'
    hops = []
    try:
        with tempfile.TemporaryDirectory() as directory:
            for _ in range(PROBE_REQUESTS):
                if not allowed(url, site):
                    raise ValueError('Redirect outside the approved HTTPS website')
                m, h, body = fetch(url, directory)
                code = int(m['http_code'])
                t = lambda key: float(m.get('time_' + key, 0)) * 1000
                hop = {'status': code, 'dnsMs': t('namelookup'),
                       'tcpMs': max(0, t('connect') - t('namelookup')),
                       'tlsMs': max(0, t('appconnect') - t('connect')),
                       'waitMs': max(0, t('starttransfer') - t('pretransfer')),
                       'ttfbMs': t('starttransfer'), 'totalMs': t('total'),
                       'downloadMs': max(0, t('total') - t('starttransfer'))}
                hops.append(hop)
                if code in (301, 302, 303, 307, 308):
                    if not h.get('location'):
                        raise ValueError('Redirect has no destination')
                    url = urljoin(url, h['location'])
                    continue
                result.update(status=code, finalUrl=urlsplit(url)._replace(query='', fragment='').geturl(),
                              redirects=len(hops) - 1, httpVersion=str(m.get('http_version', 'unknown')),
                              transferBytes=int(m.get('size_download', 0)), htmlBytes=len(body),
                              encoding=h.get('content-encoding', 'none'), cacheControl=h.get('cache-control', 'not sent'),
                              cacheStatus=h.get('cf-cache-status', h.get('x-cache', 'not reported')), age=h.get('age'),
                              redirectMs=round(sum(x['totalMs'] for x in hops[:-1]), 1),
                              ttfbMs=round(sum(x['totalMs'] for x in hops[:-1]) + hop['ttfbMs'], 1),
                              totalMs=round(sum(x['totalMs'] for x in hops), 1),
                              phases={k: round(sum(x[k] for x in hops), 1) for k in ('dnsMs', 'tcpMs', 'tlsMs', 'waitMs', 'downloadMs')})
                if not 200 <= code < 300:
                    raise ValueError('Homepage returned HTTP %d' % code)
                if 'text/html' not in h.get('content-type', '').lower():
                    raise ValueError('Homepage did not return HTML')
                # The tag counts are advice for the Websites page; a homepage that cannot be read goes without.
                try:
                    counted = read_in_child({'hints': True}, body)
                except CollectorTrouble:
                    counted = None
                result.update(ok=True, **({'hints': counted['hints']} if counted and isinstance(counted.get('hints'), dict) else {}))
                return result
            raise ValueError('Too many redirects (maximum four followed)')
    except (ValueError, OSError, subprocess.TimeoutExpired) as e:
        result['error'] = str(e) if isinstance(e, ValueError) else 'Probe could not complete'
    return result


class PageText(HTMLParser):
    """The text a visitor reads, the document's title and where its links go."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.title_parts, self.links, self.scripts, self.metas = [], [], [], [], {}
        self.base = None   # the first <base href>: a browser resolves every address on the page against it
        self._hidden = self._titles = 0
        self._in_title = False

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'):
            self._hidden += 1
            src = dict(attrs).get('src')
            if tag == 'script' and src:
                self.scripts.append(src)
        elif tag == 'base' and self.base is None:
            self.base = dict(attrs).get('href')
        elif tag == 'meta':
            a = dict(attrs)
            if a.get('name'):
                self.metas.setdefault(a['name'], a.get('content') or '')
        elif tag == 'title':
            # The document's title is the first one; an inline SVG has titles of its own.
            self._titles += 1
            self._in_title = self._titles == 1
        elif tag == 'a':
            href = dict(attrs).get('href')
            if href:
                self.links.append(href)

    def handle_endtag(self, tag):
        if tag in ('script', 'style'):
            self._hidden = max(0, self._hidden - 1)
        elif tag == 'title':
            self._in_title = False

    def handle_data(self, data):
        if self._hidden:
            return
        if self._in_title:
            self.title_parts.append(data)
        self.parts.append(data)

    @property
    def text(self):
        return ' '.join(' '.join(self.parts).split())

    @property
    def title(self):
        return ' '.join(' '.join(self.title_parts).split())


def words(text):
    return sorted(set(w for w in re.split(r'[^a-z0-9]+', text.lower()) if len(w) >= 4))[:MAX_TOKENS]


def alike(a, b):
    a, b = set(a), set(b)
    return len(a & b) / len(a | b) if a and b else 0.0


def seconds_since(at, now):
    try:
        return now - datetime.datetime.fromisoformat(at).timestamp()
    except (TypeError, ValueError):
        return None


def fetch_page(url, site, fetch, hops=SHAPE_HOPS):
    """Follow redirects inside the site. Returns (status, final URL, content type, Cloudflare's `cf-mitigated`, body)."""
    with tempfile.TemporaryDirectory() as directory:
        for _ in range(hops + 1):
            if not allowed(url, site):
                raise ValueError('Redirect outside the approved HTTPS website')
            m, h, body = fetch(url, directory)
            code = int(m['http_code'])
            if code in (301, 302, 303, 307, 308):
                if not h.get('location'):
                    raise ValueError('Redirect has no destination')
                url = urljoin(url, h['location'])
                continue
            return code, url, h.get('content-type', '').lower(), h.get('cf-mitigated', '').strip().lower(), body
    raise ValueError('Too many redirects (maximum %d followed)' % hops)


def same_page(final_url, path):
    return (urlsplit(final_url).path.rstrip('/') or '/') == (path.rstrip('/') or '/')


def app_network(page):
    """The network a Yappr page says it was built for, or None."""
    try:
        return json.loads(page.metas[APP_CONFIG])['$network']['network']
    except (KeyError, TypeError, ValueError):
        return None


def own_script(src, final_url, spec, site, base=None):
    try:
        url = urljoin(urljoin(final_url, (base or '').strip()), src.strip())
        host, path = urlsplit(url).hostname, urlsplit(url).path
        # Plain characters and no step back up the path, written out or encoded: a browser would leave the page's own path by it.
        # The host is the page's own too: the same path at `www.` can be another deployment.
        return (allowed(url, site) and host == urlsplit(final_url).hostname and re.fullmatch(re.escape(spec['path']) + r'_next/static/[A-Za-z0-9._/-]+', path) is not None
                and '..' not in path.split('/'))
    except ValueError:
        return False


def content_problems(spec, site, final_url, body):
    """What is wrong with a page that answered with HTML, and its words.

    Nothing the page says is reported, and nothing it links or leads to: a
    detail is a phrase or a name from the list above, or a number. Whoever reads
    a fault (a person, an agent) reads our words, not the page's.
    """
    problems = []

    def add(code, detail=None):
        problems.append({'code': code, **({'detail': detail} if detail else {})})

    if not same_page(final_url, spec['path']):
        add('moved', 'the homepage' if same_page(final_url, '/') else 'another page')
    elif spec.get('host') and urlsplit(final_url).hostname != spec['host']:
        add('moved', 'another host')  # a page that names its host is that host's: `www.` in front of it is another address
    page = PageText()
    page.feed(body.decode('utf-8', errors='replace'))
    page.close()
    text, lowered = page.text, page.text.casefold()
    if not spec.get('app') and len(text) < spec.get('minText', MIN_TEXT):
        add('short', '%d characters' % len(text))
    if spec['title'].casefold() not in page.title.casefold():
        add('title', spec['title'])
    for phrase in spec.get('phrases', ()):
        if phrase.casefold() not in lowered:
            add('phrase', phrase)
    if spec.get('markers', True):
        for name, pattern in MARKERS:
            if pattern.search(text):
                add('defaced', name)
    if spec.get('downloads'):
        files = foreign = 0
        for href in page.links:
            href = href.strip()  # as a browser reads it
            try:
                u = urlsplit(urljoin(final_url, href))
                path, host, plain = u.path, (u.hostname or '').lower(), u.scheme == 'https' and not u.username and u.port in (None, 443)
            except ValueError:  # an address that cannot be read is not the expected one
                path, host, plain = href.split('?')[0].split('#')[0], '', False
            if not DOWNLOAD.search(path):
                continue
            files += 1
            # Matched whole, and no step back up the path: /dashpay/../someone-else/ is not below /dashpay/.
            # An encoded step (%2e%2e) has a character the expected form does not allow.
            if not plain or not re.fullmatch(spec['downloads'], host + path) or any(part in ('', '.', '..') for part in path.split('/')[1:]):
                foreign += 1
        if foreign:
            add('download_link', '%d of %d download links' % (foreign, files))
        if not files:
            add('no_downloads')
    if spec.get('app'):
        if app_network(page) != spec['app']:
            add('app_network', spec['app'])
        if not any(own_script(src, final_url, spec, site, page.base) for src in page.scripts):
            add('no_app')
        return problems, []  # no words: nothing to compare the next reading with
    return problems, words(text)


def limit_child():
    """In the child that reads a page: no more processor time or memory than a real page needs."""
    import resource
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))  # stopped for processor time is expected here, not a crash to keep
    resource.setrlimit(resource.RLIMIT_CPU, (JUDGE_CPU_SECONDS, JUDGE_CPU_SECONDS + 1))
    resource.setrlimit(resource.RLIMIT_AS, (JUDGE_MEMORY, JUDGE_MEMORY))


def judge_child(argument):
    """`probe.py --judge <json>`: a page's HTML on standard input, what was asked about it on standard output."""
    limit_child()
    asked, body = json.loads(argument), sys.stdin.buffer.read(JUDGE_BYTES + 1)
    if asked.get('hints'):
        hints = PageHints()
        hints.feed(body.decode('utf-8', errors='replace'))
        said = {'hints': hints.counts}
    else:
        problems, tokens = content_problems(asked['spec'], asked['site'], asked['final'], body)
        said = {'problems': problems, 'tokens': tokens}
    sys.stdout.write(json.dumps(said))


def read_in_child(asked, body):
    """Have a child read a page's HTML. None when the page could not be read within the limits.

    A child that had the processor and did not finish is stopped by its
    processor limit, and that is the page's. One that is still running when the
    wall clock runs out is judged by the processor time it got: half its
    allowance or more, and the page is what took the time; less, and this host
    was too busy to read anything, which says nothing about the page and is
    CollectorTrouble. So is a child that did not start.
    """
    if len(body) > JUDGE_BYTES:
        return None
    with JUDGING:
        try:
            child = subprocess.Popen(JUDGE + [json.dumps(asked)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        except OSError as e:
            raise CollectorTrouble('the reader did not start: %s' % type(e).__name__) from None
        try:
            out, _ = child.communicate(body, timeout=JUDGE_SECONDS)
        except subprocess.TimeoutExpired:
            # Not child.kill(): that reaps a child that has just exited, and its processor time with it.
            try:
                os.kill(child.pid, signal.SIGKILL)
            except OSError:
                pass
            try:
                _, _, usage = os.wait4(child.pid, 0)
                used = usage.ru_utime + usage.ru_stime
            except OSError:
                used = 0.0
            child.returncode = -9  # reaped above; nothing is left for Popen to wait for
            for pipe in (child.stdin, child.stdout):
                try:
                    pipe.close()
                except OSError:
                    pass
            if used >= JUDGE_CPU_SECONDS / 2:
                return None
            raise CollectorTrouble('a page was not read in %d s, with %.1f s of processor time' % (JUDGE_SECONDS, used)) from None
    if child.returncode:
        return None
    try:
        said = json.loads(out)
    except ValueError:
        return None
    return said if isinstance(said, dict) else None


def judge(spec, site, final_url, body):
    """What is wrong with a page's HTML, and its words; None when it could not be read within the limits."""
    said = read_in_child({'spec': spec, 'site': site, 'final': final_url}, body)
    if not said or not isinstance(said.get('problems'), list) or not isinstance(said.get('tokens'), list):
        return None
    return said['problems'], said['tokens']


def kept(previous):
    """What the last run kept for a page, with anything of the wrong type left out."""
    p, out = previous if isinstance(previous, dict) else {}, {}
    if isinstance(p.get('baseline'), list) and p['baseline'] and all(isinstance(w, str) for w in p['baseline']):
        out['baseline'] = p['baseline'][:MAX_TOKENS]
    for k in ('baselineAt', 'changedSince'):
        if isinstance(p.get(k), str):
            out[k] = p[k]
    count = lambda v: v if type(v) is int and v > 0 else 0
    if count(p.get('failures')) and isinstance(p.get('since'), str):
        out.update(failures=p['failures'], since=p['since'], unreachable=min(count(p.get('unreachable')), p['failures']))
    if count(p.get('challenged')):
        out['challenged'] = p['challenged']
    return out


def check_page(site, spec, previous, fetch=fetch_hop, now=None):
    """One page check. `previous` is what the last run kept for this page; returns (page, what to keep)."""
    now = time.time() if now is None else now
    at = datetime.datetime.fromtimestamp(now, datetime.timezone.utc).isoformat()
    previous = kept(previous)
    page = {'site': site, 'path': spec['path'], 'at': at, 'ok': False, 'reachable': False, 'problems': []}
    keep = {k: previous[k] for k in ('baseline', 'baselineAt', 'changedSince') if k in previous}
    age = seconds_since(keep.get('baselineAt'), now)
    if 'baseline' in keep and (age is None or age > BASELINE_MAX_AGE):
        keep = {}
    try:
        status, final_url, content_type, mitigated, body = fetch_page('https://%s%s' % (spec.get('host', 'www.' + site), spec['path']), site, fetch, spec.get('hops', SHAPE_HOPS))
    except (ValueError, OSError, subprocess.TimeoutExpired) as e:
        # Our own sentences only: an error text that carries anything else is not passed on.
        said = str(e) if isinstance(e, ValueError) and PLAIN_ERROR.match(str(e)) else 'Probe could not complete'
        page['problems'] = [{'code': 'unreachable', 'detail': said}]
    else:
        page['status'] = status
        html = 200 <= status < 300 and 'text/html' in content_type
        judged = judge(spec, site, final_url, body) if html else None
        if mitigated == 'challenge' and not 200 <= status < 300:
            # Cloudflare, in front of the site, asked this collector to prove it is a browser and
            # showed it nothing of the page (a rule for addresses like this host's, or "Under
            # Attack" mode for everyone). Visitors may see the page as ever: it was not checked.
            page.update(challenged=True, problems=[{'code': 'challenged'}])
        elif not 200 <= status < 300:
            page['problems'] = [{'code': 'status', 'detail': 'HTTP %d' % status}]
        elif not html:
            page['reachable'] = True
            page['problems'] = [{'code': 'not_html'}]
        elif judged is None:
            # Not in order, and not proven reachable as the page it should be either.
            page['problems'] = [{'code': 'unreachable', 'detail': 'Page could not be read'}]
        else:
            page['reachable'] = True
            problems, tokens = judged
            baseline, changed_since = keep.get('baseline'), keep.pop('changedSince', None)
            if baseline:
                page['similarity'] = round(alike(tokens, baseline), 3)
                if page['similarity'] < SIMILARITY_MIN:
                    since = changed_since or at
                    waited = seconds_since(since, now)
                    if problems or waited is None or waited < ACCEPT_AFTER:
                        keep['changedSince'] = since
                        problems.append({'code': 'changed', 'detail': 'similarity %.2f' % page['similarity']})
                    else:
                        page['accepted'] = True  # said once, so that the fault ends as "taken as it is", not as recovered
            if not problems:
                # What the page says now is what it is compared with next time.
                keep = {'baseline': tokens, 'baselineAt': at}
            page['problems'] = problems
    return counted(page, keep, previous, at)


def counted(page, keep, previous, at):
    """Whether a reading is in order, and how many in a row were not. Returns (page, what to keep)."""
    page['ok'] = not page['problems']
    # One failed reading is not a fault yet. Two counts, for monitoring to file by:
    # `failures`, the readings in a row on which the page was not in order, and
    # `unreachable`, the last of those in a row on which it did not answer. A
    # page that was wrong and now times out once is not in order for the nth
    # time and unreachable for the first.
    # A reading that was not allowed to see the page counts neither way, and such
    # readings in a row are counted on their own. One of them between two failed
    # readings does not break their row: the counts stay as they were. From the
    # second in a row the page is one that cannot be checked from here, and the
    # row is over: a timeout today and one next week are not two in a row.
    if page.get('challenged'):
        keep['challenged'] = previous.get('challenged', 0) + 1
        if keep['challenged'] < 2:
            keep.update({k: previous[k] for k in ('failures', 'since', 'unreachable') if k in previous})
        page.update(challengedReadings=keep['challenged'], **{k: keep[k] for k in ('failures', 'since', 'unreachable') if k in keep})
    elif not page['ok']:
        keep.update(failures=previous.get('failures', 0) + 1, since=previous.get('since', at),
                    unreachable=0 if page['reachable'] else previous.get('unreachable', 0) + 1)
        page.update(failures=keep['failures'], since=keep['since'], unreachable=keep['unreachable'])
    return page, keep


def faucet_balance(spec, body):
    """The balance a faucet's status answer gives for the network it should serve, or None."""
    if len(body) > FAUCET_BYTES:
        return None
    try:
        said = json.loads(body)
    except (ValueError, RecursionError):
        return None
    if not isinstance(said, dict) or said.get('network') != spec['network']:
        return None
    balance = said.get('balance')
    return balance if type(balance) in (int, float) and math.isfinite(balance) and 0 <= balance < 1e9 else None


def check_faucet(spec, previous, fetch=fetch_hop, now=None):
    """One faucet's public status: does it answer, and does it hold enough. Returns (page, what to keep), as check_page."""
    now = time.time() if now is None else now
    at = datetime.datetime.fromtimestamp(now, datetime.timezone.utc).isoformat()
    previous = kept(previous)
    page = {'site': spec['site'], 'path': spec['path'], 'at': at, 'ok': False, 'reachable': False, 'problems': []}
    try:
        status, _, _, mitigated, body = fetch_page('https://%s%s' % (spec['site'], spec['path']), spec['site'], fetch)
    except (ValueError, OSError, subprocess.TimeoutExpired) as e:
        said = str(e) if isinstance(e, ValueError) and PLAIN_ERROR.match(str(e)) else 'Probe could not complete'
        page['problems'] = [{'code': 'unreachable', 'detail': said}]
    else:
        page['status'] = status
        good = 200 <= status < 300
        balance = faucet_balance(spec, body)
        if mitigated == 'challenge' and not good:
            page.update(challenged=True, problems=[{'code': 'challenged'}])
        elif balance is not None and balance < spec['minBalance']:
            # Also with an HTTP error: a faucet may answer 503 because it ran low, and that is the cause to name.
            page['reachable'] = True
            page['problems'] = [{'code': 'low_balance', 'detail': '%d tDASH, below %d' % (balance, spec['minBalance'])}]
        elif not good:
            page['problems'] = [{'code': 'status', 'detail': 'HTTP %d' % status}]
        else:
            page['reachable'] = True
            page['problems'] = [] if balance is not None else [{'code': 'no_balance'}]
    return counted(page, {}, previous, at)


def check_pages(state, pages=SHAPE_PAGES, faucets=FAUCETS, fetch=fetch_hop, now=None):
    """All page and faucet checks. Returns (the report's `shape` section, the state to keep)."""
    old = state.get('pages', {}) if isinstance(state, dict) and isinstance(state.get('pages'), dict) else {}
    site = lambda spec: spec.get('site', SHAPE_SITE)
    key = lambda spec: site(spec) + spec['path']
    one = lambda spec: (check_faucet(spec, old.get(key(spec)), fetch, now) if 'minBalance' in spec
                        else check_page(site(spec), spec, old.get(key(spec)), fetch, now))
    specs = (*pages, *faucets)
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, len(specs))) as pool:
        results = list(pool.map(one, specs))
    return ({'at': stamp(), 'pages': [page for page, _ in results]},
            {'schemaVersion': 1, 'pages': {key(spec): keep for spec, (_, keep) in zip(specs, results)}})


def write_private(path, value):
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(value, separators=(',', ':')))
    temporary.chmod(0o600)
    os.replace(temporary, path)


def percentile(values, q):
    return sorted(values)[max(0, math.ceil(len(values) * q) - 1)] if values else None


def summarize(samples, now):
    recent = [s for s in samples if datetime.datetime.fromisoformat(s['at']).timestamp() >= now - 86400]
    good = [s for s in recent if s['ok']]
    return dict(samples=len(recent), successes=len(good),
                successPercent=round(100 * len(good) / len(recent), 1) if recent else None,
                ttfbP50Ms=percentile([s['ttfbMs'] for s in good], .5),
                ttfbP95Ms=percentile([s['ttfbMs'] for s in good], .95),
                totalP50Ms=percentile([s['totalMs'] for s in good], .5))


def collect(output):
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    with (output.parent / '.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            previous = json.loads(output.read_text())
        except (OSError, ValueError):
            previous = {}
        if not isinstance(previous, dict):
            previous = {}
        now = time.time()
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            latest = list(pool.map(probe, SITES))
        sites = []
        for item in latest:
            old = next((s.get('history', []) for s in previous.get('sites', []) if s.get('site') == item['site']), [])
            history = [s for s in old if datetime.datetime.fromisoformat(s['at']).timestamp() > now - RETENTION]
            history = (history + [item])[-2200:]
            sites.append(dict(site=item['site'], latest=item, history=history, summary24h=summarize(history, now)))
        def write(shape):
            report = dict(schemaVersion=1, generatedAt=stamp(), intervalSeconds=INTERVAL,
                          location='AWS us-west-2 · Oregon · status host', sites=sites, **({'shape': shape} if isinstance(shape, dict) else {}))
            temporary = output.with_suffix('.tmp')
            temporary.write_text(json.dumps(report, separators=(',', ':')))
            temporary.chmod(0o644)
            os.replace(temporary, output)
            return report

        # The timings are written before the page checks start, with the page
        # checks' last result and its time. Whatever happens to the checks after
        # this (an error, the unit's time limit), the timings are kept and the
        # checks go stale and are filed as stale: leaving them out would read as
        # a collector that checks no pages. With no last result to keep, the
        # section says that nothing was checked yet.
        report = write(previous['shape'] if isinstance(previous.get('shape'), dict) else {'at': None, 'pages': []})
        # After the timing probes, so that these requests are not in their measurements.
        state_file = output.parent / 'shape-state.json'
        try:
            state = json.loads(state_file.read_text())
        except (OSError, ValueError):
            state = {}
        failed = shape = None
        try:
            shape, state = check_pages(state)
            write_private(state_file, state)
            report = write(shape)
        except Exception as e:
            failed = e
        print(json.dumps({'generatedAt': report['generatedAt'], 'sites': [{'site': s['site'], 'ok': s['latest']['ok'], 'ttfbMs': s['latest'].get('ttfbMs'), 'error': s['latest'].get('error')} for s in sites],
                          'pages': {'failed': type(failed).__name__} if failed else {'checked': len(shape['pages']), 'wrong': {p['site'] + p['path']: [x['code'] for x in p['problems']] for p in shape['pages'] if not p['ok']}}}))
        if failed:
            raise failed  # the unit fails and the journal has the trace


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output')
    parser.add_argument('--judge', help='internal: read one page from standard input')
    arguments = parser.parse_args()
    if arguments.judge is not None:
        judge_child(arguments.judge)
    elif arguments.output:
        collect(arguments.output)
    else:
        parser.error('--output is required')
