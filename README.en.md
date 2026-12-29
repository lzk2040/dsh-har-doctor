# dsh-har-doctor

**Zero-dependency HAR network autopsy & redacted debugging workbench for DeepSeek Harness (DSH).**

[简体中文](./README.md)

## Screenshots

![Workbench Overview & Redacted AI View](./docs/assets/workbench-overview.png)

![Structured Dual-Request Diff](./docs/assets/workbench-diff.png)

## Highlights

- **Consistent Local Redaction**: Replaces identical secrets with stable fingerprints (`<JWT#1>`, `<COOKIE#1>`, `<FIELD_SECRET#1>`) so DeepSeek can compare auth continuity across requests without ever seeing raw credentials. JWTs preserve safe diagnostic metadata (`alg`, `exp`, `expired`); `Set-Cookie` preserves `HttpOnly` / `SameSite` / `Secure` attributes.
- **Noise Folding & Payload Compaction**: Collapses successful static assets (while always keeping failed ones) and compacts oversized Base64 / long JSON arrays to protect context limits.
- **Zero-Token 8-Category Pre-Diagnosis**: Detects HTTP 4xx/5xx/0, pseudo-200 business errors, CORS preflight/header failures, expired JWTs & missing cookies, request storms, slow TTFB vs download bottlenecks, risky redirects, and concurrent write / out-of-order GET races.
- **Structural Entry Diff**: Compare a working request against a failing one across status, query params, Cookie/JWT fingerprints, headers, and JSON bodies.
- **Safe Redacted Repro Export**: Export redacted `curl`, `fetch`, `Playwright`, or `MSW v2` mock handlers in one click.
- **DSH Route Admission Compliant**: Every host HTTP route enforces `connection.admit()` fail-closed admission plus loopback, origin, and write-intent CSRF checks.

## Install

Requires Node.js `>= 20.0.0` and DeepSeek Harness `>= 0.2.3`.

```bash
dsh plugin add @qingfeng155/dsh-har-doctor
```

## Offline CLI

```bash
node ./src/cli/index.js inspect ./examples/demo-checkout-bug.har
node ./src/cli/index.js diff ./examples/demo-checkout-bug.har e2 e3
node ./src/cli/index.js export ./examples/demo-checkout-bug.har e3 --format playwright
```

## License

MIT
