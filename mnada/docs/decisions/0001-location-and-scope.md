# 0001 — Repository location and M0 scope

Date: 2026-11-29. Status: accepted (interim).

**Context.** The plan (§0) assumes an empty repository. The only repository reachable from this session
(`mcropsadhoc/comos`) already holds COMMOS, an unrelated Python/FastAPI product. The founder asked for a new repo.
No Mnada repository exists and this session cannot create one.

**Decision.** Mnada lives in a self-contained `mnada/` tree: own `package.json`, lockfile, CI, Dockerfile and
`.git`-ready layout. It imports nothing from COMOS (plan §13 default: build from scratch, copy no outside code).
To split it out: `git subtree split --prefix=mnada -b mnada-only`, push that branch to the new repo, and move
`.github/workflows/mnada-ci.yml` to the new repo's workflow folder (drop the `working-directory` and `paths`).

**Consequences.** Only M0 was built in this session, at the founder's request. M1 onward waits for review.
