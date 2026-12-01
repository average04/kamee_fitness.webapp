# Coaching portal production release

December 1, 2026. Netlify published the coaching portal at 13:51:58 Manila time. The published deployment is ready on `main` in the `production` context, and the Next.js plugin reports success. [Production website](https://kamee.fit) · [Netlify deploy](https://app.netlify.com/projects/kameefitness/deploys/6b0e6019b82702d0a192775e)

## Source and release scope

- Published source `ca0ec7815a9a28998ab384665199fd5708434d9d`. GitHub `main` advanced from `83b3af115e7a8160693b2f03a56040039023156d` by fast-forward, and Netlify's public site metadata verified the exact published commit. [Source commit](https://github.com/average04/kamee_fitness.webapp/commit/ca0ec7815a9a28998ab384665199fd5708434d9d)
- Human coaching conversations and proposals now use the explicit Netlify production build opt-in. The Clients list and conversation detail still require a verified coaching account, and participant RPCs enforce active authority and consent. This release also includes role-aware portal sign-in and navigation, admin-only coach account email, optional gallery and introduction video authoring.
- The five-file activation patch is byte-identical to the frozen review artifact, SHA-256 `d82348e0c8569f9b1b7134f0b31b8cbdcd2090e0ee4bb2ea3e7d6112f7eb2638` and 7,611 bytes. Claude cleared the web production exposure in Collidr thread `01M8R1WS009AY571NY9N0TXY7B`, comment `01M8R2BSZBW4RCTHBDFZVA0WK0`.

## Verification

- The focused exposure, route, and runtime tests passed all 46 cases after reproducing the two missing production behaviors. Full Vitest passed 1,585 tests in 114 files with eight existing opt-in skips. Node 20 TypeScript, strict lint on changed TypeScript, and the production-context webpack build passed. A local Node 20 run of the optimized output passed ten anonymous route and disabled-gateway checks.
- All 14 live HTTP probes passed. The home page, sign-in, coach terms, and deletion entry returned 200. Anonymous Profile, Clients, conversation detail, legacy admin sign-in, and member records requests redirected to the expected login destinations with deep links and applicable query parameters preserved. The five checkout, order, content, reconciliation, and webhook routes returned the sanitized 404 JSON response with `Cache-Control: no-store`.
- The live webpack gate chunk and participant transport chunk matched the inspected local build byte-for-byte. The gate exports `true`, and the transport contains the participant conversation-list RPC. Gate chunk SHA-256 `d0dc6041ed426b3cc10678e46ce0b2898616003415c1c68506b7db6e9f3492c5` and transport chunk SHA-256 `9e7d46c9f86b019228ac72480c533202c4d6198694ec6eabdc9b23974c3220f0`. [Gate chunk](https://kamee.fit/_next/static/chunks/9896-f685a85e376e6e11.js) · [Participant transport](https://kamee.fit/_next/static/chunks/348-e9c9e74bb00f0bdb.js)
- Signed-in hosted member, coach, and admin acceptance remains unverified. The release smoke used anonymous requests and public assets. Per-page chunk names differ between the local and hosted builds, so the asset comparison covers the shared gate and participant transport.

## Previous deployment

Netlify previously served ready production deploy `6ae0cd2c17ff7ae0ed7e0de3` from `83b3af115e7a8160693b2f03a56040039023156d`. [Previous Netlify deploy](https://app.netlify.com/projects/kameefitness/deploys/6ae0cd2c17ff7ae0ed7e0de3)
