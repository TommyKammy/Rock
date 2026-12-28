# Third-party notices

Rock is MIT-licensed (see [LICENSE](LICENSE)). This file lists the third-party and separately authored open-source components bundled with or required by Rock. Full licence texts are included in the vendored packages or installed npm packages; the complete AccessKit distribution notice is kept at [vendor/accesskit/NOTICE](vendor/accesskit/NOTICE).

## Loopo (copied and adapted in this repository)

The design tokens in `apps/web/src/styles/loopo.css` and the look of the parts in `apps/web/src/ui/kit.tsx` are based on
[Loopo](https://github.com/jubayer910/Loopo), the open-source design system of Ingot UI.

```text
MIT License

Copyright (c) 2026 Ingot UI (ingotui.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Self-made OSS bundled from the author's projects

The following are packaged from separate repositories by Tomoaki Kawada and distributed under the MIT License. Pinned commits, tarball SHA-256 values and build notes are in [vendor/README.md](vendor/README.md), [vendor/draflow/README.md](vendor/draflow/README.md), and [apps/web/vendor/nobita/LICENSE](apps/web/vendor/nobita/LICENSE).

```text
MIT License

Copyright (c) 2026 Tomoaki Kawada

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

| Component | Upstream | Where in Rock |
|---|---|---|
| AccessKit 0.1.0 Developer Preview (`@accesskit/core`, `contract`, `provider-casl`, `protector-json`) | https://github.com/TommyKammy/AccessKit | `vendor/accesskit/` tarballs; runtime dependency of `apps/server` |
| TimelineKit 0.5.1 (`@timelinekit/core`, `@timelinekit/element`) | https://github.com/TommyKammy/TimelineKit | `vendor/timelinekit/` tarballs; runtime dependency of `apps/server` and `apps/web` |
| Nobita 0.1.1 (built core / element / react runtime) | https://github.com/TommyKammy/Nobita | `apps/web/vendor/nobita/` |
| Draflow 0.1.0 Developer Preview (`@draflow/core`, `nodes`, `human-task`, `runtime`, `storage`, `host-command` and the NodeHost build) | https://github.com/TommyKammy/Draflow | `vendor/draflow/` tarballs and `vendor/draflow/server/` |

### Dependencies/distributed notices of AccessKit

The AccessKit distribution notice at [vendor/accesskit/NOTICE](vendor/accesskit/NOTICE) includes the licences of build, peer, and bundled dependencies. Runtime-relevant ones used with Rock's AccessKit integration include:

| Package | Licence | Copyright / note |
|---|---|---|
| `@casl/ability` 7.1.3 | MIT | Copyright (c) 2017-2018 Sergii Stotskyi |
| `@sinclair/typebox` 0.34.52 | MIT | Copyright (c) 2017-2026 Haydn Paterson |
| `@ucast/core` 2.0.0, `@ucast/js` 4.0.1, `@ucast/mongo` 3.0.0, `@ucast/mongo2js` 2.0.0 | Apache-2.0 | Copyright 2020 Sergii Stotskyi; NOTICE and Apache licence text are reproduced in [vendor/accesskit/NOTICE](vendor/accesskit/NOTICE) |

Other entries in that notice belong to build/lint/test tooling of the upstream monorepo and are not installed into Rock's application bundle.

## Added npm runtime dependencies

These end up in the built server or web page. Their full licence texts are in the installed packages under `node_modules`.

| Package | Licence | Purpose |
|---|---|---|
| `openid-client` 6.9.1 (and `jose` 6.3.1, `oauth4webapi` 3.8.9) | MIT / MIT | OIDC Authorization Code + PKCE and token verification |
| `@node-saml/node-saml` 5.2.0 (and its XML/crypto transitive packages) | MIT | SAML SP-initiated response validation |
| `@sinclair/typebox` 0.34.52 | MIT | AccessKit schema runtime peer |
| `@casl/ability` 7.1.3, `@ucast/*` | MIT / Apache-2.0 | AccessKit provider-casl runtime |
| `@timelinekit/core`, `@timelinekit/element` 0.5.1 | MIT | Activity feed server contracts and web component |
| `@draflow/*` 0.1.0, `@js-temporal/polyfill` 0.5.1 | MIT / ISC | Draflow approval workflow runtime and NodeHost |
| `pg` 8.23.1 | MIT | PostgreSQL driver (also used by Draflow's optional PostgreSQL ledger) |
| `nodemailer` 11.4.1 | MIT-0 | SMTP email notification delivery (ships official TypeScript types; `@types/nodemailer` removed) |
| `@marcbachmann/cel-js` 8.0.1 | MIT | Safe CEL condition evaluation for automation rules (zero runtime dependencies, no `eval`/`Function`; replaced archived `cel-js`) |
| `exceljs` 4.4.0 (`unzipper` override `>=0.12.5`) | MIT | XLSX workbook export (write-only; formula-injection neutralized) |

## Installed as packages (not copied here)

These end up in the built web page. Their full licence texts are in the installed packages.

| Package | Licence |
|---|---|
| [Lucide](https://lucide.dev/) (`lucide-react`), icons | ISC, with parts from Feather under MIT |
| [Geist](https://vercel.com/font) (`@fontsource-variable/geist`), font | SIL Open Font License 1.1 |
| React, clsx, tailwind-merge | MIT |

## Used only for development and testing (not redistributed by Rock)

- **mock-idp** (https://github.com/ssojet/mock-idp), container image `ghcr.io/ssojet/mock-idp@sha256:d92068e81b94fe465953dc198080ce9005a53518a3e1637bb953349deab76f14`: external identity provider used only in tests/CI. Not bundled.
- **Playwright** and Chromium for browser acceptance runs; Vite, TypeScript, Tailwind CSS, drizzle-less custom SQL tooling, mise. Not part of Rock's runtime distribution.
