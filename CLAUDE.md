# glasshouse

Thompson's Station, TN government transparency stack (Compose on OpenShip). Plan: `TODO.md`.

- **Test:** `cd ingest && npm ci && npm run typecheck && npm test` (Node 22.24.0; the PDF tests need `pdftotext` from poppler-utils; fixtures are read from `docs/research/`, so run from a full checkout).
- **Build:** `docker build ingest` (the ingest image; web, pgsync and the rest come from their own images in `docker-compose.yml`).
- **Deploy path:** OpenShip project `glasshouse` (`proj_5AhrGz_cRgruBEi7`, branch `main`), `autoDeploy` off: merging deploys nothing. A deploy is a production write and needs Danny's go.
