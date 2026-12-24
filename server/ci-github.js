// GitHub's REST API for the CI modules: one small client that remembers how
// many requests are left this hour, so a caller can stop before a floor. An
// error with `stop` is about the credentials, not about what was asked for.
export function createGithubApi({ token = null, github = null, fetcher = fetch, clock = Date.now, rate = null }) {
  let left = rate;
  async function get(path, { floor = 0, missing } = {}) {
    if (left && left.remaining < floor && left.reset * 1000 > clock()) throw Object.assign(new Error('GitHub rate limit low; waiting for reset'), { stop: true });
    const auth = token ? `Bearer ${token}` : github ? `Basic ${Buffer.from(`${github.id}:${github.secret}`).toString('base64')}` : null;
    const r = await fetcher(`https://api.github.com${path}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dash-status', 'X-GitHub-Api-Version': '2022-11-28', ...(auth ? { Authorization: auth } : {}) },
      signal: AbortSignal.timeout(15_000),
    });
    const remaining = Number(r.headers.get('x-ratelimit-remaining') ?? NaN), reset = Number(r.headers.get('x-ratelimit-reset') ?? NaN);
    if (Number.isFinite(remaining) && Number.isFinite(reset)) left = { remaining, reset };
    if (missing !== undefined && [404, 410].includes(r.status)) return missing;
    if (!r.ok) throw Object.assign(new Error(`GitHub ${r.status} for ${path.split('?')[0]}`), { stop: [401, 429].includes(r.status) || (r.status === 403 && (r.headers.has('retry-after') || remaining === 0)) });
    return r.json();
  }
  return { get, rate: () => left };
}
