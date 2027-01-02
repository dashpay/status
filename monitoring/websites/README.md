# Website performance and page checks

The public `/websites` tab and `/api/websites` expose synthetic HTTPS homepage
checks of **dash.dev** and **dash.org**, collected on the existing AWS status host
(us-west-2). No browser visitor, AI job, or API request triggers a probe.
The same collector checks that the pages of dash.org and of Yappr are still what
they should be ("Page checks" below); a page that is not becomes a fault in monitoring.

## Measurements and history

- The systemd timer runs once every five minutes; one request per site plus up to
  four HTTPS redirects restricted to the site's apex or www hostname. No auth,
  cookies, persisted sessions, or third-party asset requests. IPv4 and normal TLS
  validation; curl negotiates HTTP/2 and compression when supported.
- Fresh connections each hop. TTFB = completed redirect duration plus final-hop
  first byte. Total response = all hop durations through final HTML download.
  DNS/TCP/TLS/wait/download phases are summed over hops; server wait includes RTT.
  Tiny request/protocol setup time may not appear in the phase totals.
- Seven days of timestamped samples persist atomically in
  `/srv/dash-status/data/websites/report.json`, bounded to 2,200 samples per site.
  Errors are samples, never zero-latency successes. Missed intervals are not
  backfilled. Graph lines break at failed checks or gaps over ten minutes.
- Median/p95 are nearest-rank over successful checks in the last 24 hours. Check
  success is successes/attempts, **not uptime**. Missing intervals do not count as
  successful or failed requests. Fewer samples mean less representative stats.
- Data older than twelve minutes (or over one minute in the future) is marked
  stale. The last report remains available across failed collections/restarts.
- Recommendations derive from measured timing, redirect, compression, cache and
  HTML tag evidence. These are not browser render metrics or Core Web Vitals.

## Page checks

The same run then reads a list of pages of **dash.org** (`SHAPE_PAGES` in
`probe.py`: the homepage, downloads, DashPay, buy, masternodes, developers,
Evolution, community, blog and the forum) and four of **Yappr** (below) and says
for each whether it still is the page it should be. dash.dev is not checked. One
request per page and run, and up to two more where the site redirects (one for
Yappr), after the timing probes so that they are not in the measurements.

A page is in order when all of this holds:

| Check | Reported as |
|---|---|
| It answers, with HTTP 2xx, inside the site, with HTML of at most 1 MiB that can be read within ten seconds | `unreachable`, `status` |
| The answer is HTML | `not_html` |
| It ends at its own address. dash.org answers a page that does not exist with a redirect to the homepage, so HTTP 200 alone proves nothing | `moved` |
| At least 1,000 characters of visible text | `short` |
| Its title and a phrase or two of its own text are there (not the menu, which every page carries) | `title`, `phrase` |
| No defacement marker (`hacked by`, `defaced`, `pwned`, `h4ck…`). Not searched on the forum and the blog, whose pages are headlines: a post about an exchange "hacked by" someone is news | `defaced` |
| Downloads page only: every link to an installer or archive is a release file of ours on GitHub (plain HTTPS, `github.com/dashpay/<repository>/releases/download/…`, no step back up the path), and there is at least one | `download_link`, `no_downloads` |
| Its words are alike enough to those of its last good reading: the words both have, over the words either has, at least 0.6. Two different pages of the site score up to 0.5 | `changed` |

### Yappr

| Page | Network it must name |
|---|---|
| `https://yap.pr/` | mainnet |
| `https://yap.pr/testing/` | testnet |
| `https://yap.pr/staging/` | testnet |
| `https://yappr.pages.dev/` (the Cloudflare mirror of `https://yap.pr/`) | mainnet |

Yappr is an app the browser draws. The only text in its HTML is the word
"Yappr", so a least length, phrases and a comparison with the last good reading
have nothing to work on and are left out. Reachability, HTML, address, title and
defacement markers are checked as on any page (the address with its host: a page
that ends at `www.` is reported as `moved`), and two things more:

| Check | Reported as |
|---|---|
| The page's `yappr-contract-config` meta tag, which the build writes from its effective settings, names the network above | `app_network` |
| At least one script is the app's own, on the page's own host below the page's own path (`/testing/_next/static/…`). This tells `/testing/` from `/staging/` | `no_app` |

A rollback of Yappr to a build from before mainnet, or from before that meta tag,
reports `app_network` on the pages built from it for as long as it lasts: file it
as known on the Remediation page.

These pages are timed nowhere: the response time graphs are of dash.dev and
dash.org only.

Left to Yappr's own monitoring workflow (`scripts/monitoring` in dashpay/yappr),
because each needs more than one page of HTML:

- whether the deployed `buildId`, contract ids, topologies and version pins are
  the expected ones, and whether the mirror follows production: these are
  compared with a deployment artifact and the commit history on GitHub, and the
  collector has no GitHub token;
- whether every script bundle loads and contains the configured contract ids: a
  page whose HTML is right and whose bundles are gone is in order here;
- everything on chain (`chain.mjs`: contracts, App Connect group, nodes, maker
  balances, moderation, activity): it needs the Platform SDK and proved reads.

### How it is judged

- **The baseline moves by itself.** Every reading that is in order becomes what
  the next one is compared with, so edits never add up to a change. Below 0.6
  is, for example, a quarter of the words replaced by others at once, or four
  in ten removed. Such a page is reported for 24 hours and then taken as it is,
  unless something else is wrong with it too; the fault then ends as "taken as
  it is", not as recovered. A last good reading older than seven days is not
  compared with. Nobody resets anything.
- **Nothing the page says is reported, and nothing it links or leads to.** A
  problem is a code from the list above with a detail in our words: the phrase
  from our list that is missing, a count ("2 of 10 download links"), "the
  homepage" or "another page" for where it leads. No host name, no address, no
  text of the page. A defaced page cannot put words in front of whoever reads
  the fault, person or agent. The console drops a detail that does not have
  the form of its code.
- **One failed reading is not a fault.** The collector keeps two counts for a
  page: the readings in a row on which it was not in order (`failures`, since
  `since`), and the last of those in a row on which it did not answer
  (`unreachable`). Monitoring files "unreachable" when it did not answer twice
  in a row, and "not what it should be" when it answers wrongly and was not in
  order on the reading before either. So one timeout on a page that has been
  wrong for an hour files nothing, and a page that goes from no answer to a
  maintenance page and back stays a fault. Triage counts a fault three minutes
  later (`deploy/INCIDENTS.md`, `deploy/TRIAGE.md`): a page that is wrong is
  somebody's news within about a quarter of an hour, and a single timeout is
  nobody's.
- **HTML is never parsed in the collector's own process**, the two homepages
  of the timing probes included. Python's parser takes minutes over a few
  kilobytes of a certain broken markup and hundreds of megabytes over one
  megabyte of another. Each page is read in a child process with six seconds
  of processor time and 128 MiB, two at a time, and the unit has
  `OOMPolicy=continue`. A page that overruns is "could not be read", and the
  others are read as usual; a homepage that overruns is timed all the same and
  goes without its tag counts. A child still running after ten seconds is
  judged by the processor time it got: three seconds or more, and the page is
  what took the time; less, or a child that did not start, and the host was
  too busy, which says nothing about a page. Then that run's page checks fail
  as a whole rather than call every page of a busy host unreachable.
- **The timings are written before the page checks start**, with the checks'
  last result. If the checks fail as a whole, or the run is stopped, that
  result goes stale and is filed as stale. The longest a run can take is 260
  seconds of the unit's 280.
- The latest result of each page is `shape` in `report.json`. The baselines and
  counters are in `shape-state.json` beside it (mode 0600: word lists of public
  pages; nothing serves it). Deleting that file starts every baseline again
  from the next good reading.
- **A Cloudflare challenge is a page not checked, not a page that is down.**
  Cloudflare is in front of dash.org and of Yappr. Where it answers the collector with a
  challenge instead of the page (`cf-mitigated: challenge`: a rule for
  addresses like the status host's, as on the forum in November 2026, or
  "Under Attack" mode for the whole site), visitors may see the page as ever
  and the collector saw nothing of it. Such a reading counts neither way and
  files no fault of the page; the Websites page says "not checked". One of
  them between two failed readings does not break their row. From the second
  in a row the page is one that cannot be checked from here: its counts start
  again (a timeout today and one next week are not two in a row), monitoring
  closes the page's open faults as "cannot be checked" (not as recovered) and
  keeps one entry of information for the page, which wakes nobody. When most
  pages of the site are in that state at once, monitoring has gone blind
  there, and that is one warning for the site (for the mirror, a site of one
  page, that page is enough). To have a page checked, let the
  status host's address through at Cloudflare for its path.
- **Not noticed:** a page that is not in order on every other reading and in
  order in between (never two in a row); a download offered through a link that does not
  end in a file extension; a defacement that keeps the title, the phrases and
  most of the words and uses none of the marker words; anything a browser would
  only show after running the page's scripts.
- `/api/websites` gives everyone the pages, whether each is in order and the
  codes; the details are in the fault, for administrators.
- **When a page's text is changed on purpose** and a phrase is gone, the fault
  says which. Change the phrase in `SHAPE_PAGES` (a pull request; the collector
  follows the deployed revision, below). Until then the fault can be filed as
  known on the Remediation page.

## Faucet balance

The same run reads the public status API of the faucets in `FAUCETS`
(`probe.py`), now `https://faucet.thepasta.org/api/status`, and files the
result beside the pages, with the faucet as its own site: its own incident, and
its own row (`website:faucet.thepasta.org`) on the Remediation page.

- `low_balance`: it holds less than `minBalance` (4,000 tDASH). Named also when
  the API answers with an HTTP error because of it. The detail is the balance in
  whole tDASH and the limit.
- `no_balance`: it answers, but not with a balance on testnet.
- `unreachable`, `status`, `challenged`: as for a page.

Two readings in a row make a fault, a warning (`critical` when it does not
answer), and the first reading in order ends it. The check only reads. The
address to pay a top-up to is not taken from the answer or shown in the fault:
whoever tops the faucet up uses the one on record, not one a changed site names.

## Status-host installation

Requires Python 3, curl with `%{json}` and systemd. Keep this separate from the
public web process and privileged network agents. The shipped service runs as
the existing status-data owner (`ubuntu`) with no capabilities, read-only system/home protection, resource limits,
and only the report directory writable. Use CPU weight, not a hard CPU quota:
quota throttling can inflate TLS and first-byte timings. Web reads it using its existing `/data`
mount; no cloud credentials or additional container privileges are needed.

1. Make `/opt/dash-status/websites` a symlink to `monitoring/websites` in the
   checkout that `deploy/deploy.sh` keeps at the deployed revision
   (`/opt/dash-status/src`), so the collector and the console that reads its
   report are always of one revision. Create `/srv/dash-status/data/websites`, owner `ubuntu:ubuntu`, explicitly chmod 0755 (do not rely on umask).
2. Install the service/timer files in `/etc/systemd/system/`, verify them, then
   `systemctl daemon-reload` and `systemctl start dash-status-websites.service`.
   They are copies: `probe.py` follows the checkout, the unit files do not, so
   install them again when a deploy changes them.
3. Verify successful real reports and the public API, then enable/start the timer.
4. Check `systemctl status dash-status-websites.timer` and subsequent sample times.
   The report retains no raw HTML, cookies, credentials or server IP addresses.

Before editing a running collector, stop its timer and wait for the oneshot to
finish. Stage/validate immutable replacement source before repointing the link.
For rollback disable the new timer and restore the prior web image, retaining
collected history. Do not restore unrelated network/CI state.

## Focused validation

```
python3 -m unittest discover -s monitoring/websites -p 'test_*.py'
node --test server/websites.test.js server/website-issues.test.js server/web.test.js server/ci.test.js server/ci-queue.test.js
npm run build
```

Browser QA must cover actual graph windows, metric selection, hover/keyboard/touch
inspection, mobile layout, navigation and live measurements. Use test fixtures only
in local tests, never publish artificial history to the production collector.
