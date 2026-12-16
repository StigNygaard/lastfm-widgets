 ## Internals
 
- **Method whitelisting** — The only "audioscrobbler methods" accepted are `user.getinfo` and `user.getrecenttracks`.
- **Error codes** — internal failures return proxy-specific JSON error codes rather than raw exceptions:
  - `{error: 3}` — Method not allowed (requested method is outside the whitelist).
  - `{error: 6}` — Invalid or missing parameter (method or user).
  - `{error: 8}` — API key missing from environment/secrets.
  - `{error: 16}` — Not ready; upstream fetch failed and no cached response exists yet to fall back on.
- **Hibernate mode** — triggered by Last.fm error `26` (suspended API key) or `29` (rate limit exceeded). While active, the proxy stops issuing upstream requests and serves cached data only, until the cooldown period elapses.
