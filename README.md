# RAZ BOT

RAZ BOT is split into a Vercel dashboard/API gateway and a persistent WhatsApp worker.

## Included systems

- WhatsApp phone-number pairing and connection status.
- AI Auto Reply with selected groups, Hindi/Hinglish/English, style, eligibility filtering, duplicate protection, a per-group cooldown, and a 0–100% reply chance applied only after the AI decides a message deserves a reply.
- API Manager for Gemini and OpenAI keys, verification, status, and deletion.

The reference repository `Djpradeep123/PRADEEP-KMT-123` was used only for behavior reference. This repository is the only repository changed.

## Architecture

- Vercel serves `public/` and the authenticated serverless gateway in `api/[...path].js`.
- The persistent worker in `worker/` owns the Baileys socket, pairing session, API keys, and Auto Reply processing.
- The worker needs a persistent volume mounted at `/data`. Do not run the WhatsApp socket in a Vercel serverless function.

## Deploy the worker

Deploy this repository as a service on a persistent Node.js host (Railway is configured in `worker/railway.json`).

Set the service root directory to `/worker`, use Node.js 20+, and attach a persistent volume at `/data`.

Worker environment variables:

| Variable | Value |
| --- | --- |
| `PORT` | `8080` (or the host-provided port) |
| `DATA_DIR` | `/data` |
| `WORKER_API_SECRET` | A long random secret; keep private |
| `GEMINI_MODEL` | `gemini-2.5-flash` |
| `OPENAI_MODEL` | `gpt-4o-mini` |

Expose the worker on HTTPS and note its public base URL. The `/health` endpoint is public for host health checks; all other worker routes require `x-raz-worker-secret`.

## Deploy the dashboard to Vercel

Import `Djpradeep123/Raz-` into Vercel, with the repository root as the project root.

Add these Vercel environment variables:

| Variable | Value |
| --- | --- |
| `DASHBOARD_PASSWORD` | A strong dashboard password |
| `WORKER_URL` | The worker's HTTPS base URL, without a trailing slash |
| `WORKER_API_SECRET` | Exactly the same secret configured on the worker |

Deploy the project. Open the Vercel URL and sign in using `DASHBOARD_PASSWORD`.

## Security and storage

- Never commit API keys, WhatsApp session files, passwords, or worker secrets.
- API keys and WhatsApp session credentials are stored only in the worker's persistent `/data` volume.
- Keep the worker secret private. Do not put it in browser JavaScript or public repository files.
- Pair only a WhatsApp account you own or are authorized to manage.
- WhatsApp account availability and enforcement are controlled by WhatsApp; no unofficial integration can guarantee uninterrupted access.

## Local worker checks

From the `worker/` directory:

```bash
npm install
npm run check
npm start
```

The Vercel dashboard can be deployed independently after the worker is reachable.
