# Deploying the simulator to Vercel

`index.html` is the self-contained transfer simulator (mock money, sample rates; no server, no network calls). `vercel.json` adds security headers and a Content-Security-Policy that blocks everything except the page's own inline script and Google Fonts. The page is marked `noindex` so a mock never shows up in search as if it were a service.

Deploy it (the folder is the whole site; there is no build step):
```bash
cd deploy/vercel
npx vercel deploy --prod
```
Or in the Vercel dashboard: New Project, import the repository, set **Root Directory** to `mnada/deploy/vercel`, Framework Preset **Other**, leave build and output empty.

Note: Vercel Deployment Protection may put a login in front of the URL by default. Turn it off for this project (Settings, Deployment Protection) if you want the link to open for anyone.

## What this does NOT deploy
The real system (API, worker, Postgres, portal) is not a Vercel workload as it stands: the worker is a long-running process, the API holds database connections and an outbox loop, and the development identity provider lets any user id sign in, so it must never be exposed publicly. See `docs/deployment.md` for what a real staging environment needs.

`index.html` is generated from `docs/simulator/index.html`; if the simulator changes, regenerate it (the head and body are the same, with a standard document wrapper).
