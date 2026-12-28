# Spec for runtime type hardening

Module `runtime-type-hardening` makes existing Neuton behavior pass the compiler and lint baseline. It depends on [compiler and static checks](SPEC-compiler-and-static-checks.md).

## Contracts

Treat request data, third-party responses, decoded JSON, and untyped persistence or worker payloads as unknown until narrowed. Use a named schema or a direct guard where it accurately validates the contract. Reuse existing validation and error mapping. Keep `response.json()` from widening typed callers and test assertions. Explicitly handle missing fields, indexed access, thrown errors, and rejected promises. Assign context to registered asynchronous work and route failures to existing logging or error handling. Await work when its result controls the current operation.

For example, a decoder can keep parsing local and typed while delegating failure to existing error mapping.

```ts
const parsed = MemberSchema.safeParse(payload);
if (!parsed.success) {
  return invalidResponse();
}
return parsed.data;
```

### Backend

Preserve Nest request and response status, error shape and message, cookies, and public contracts. Add or complete Zod decoders at the boundary where needed, starting with environment and existing DTOs, then untyped DB/Redis/queue, Paddle and Google responses, Scrapy and other upstream data. Reuse Drizzle-inferred results and typed clients where they cover database values. Use prepared or parameterized queries and preserve current transaction and retry ordering. Retain migration semantics and worker concurrency. Keep compatibility with previously stored records, queued jobs, and payload versions. Upgrade existing Zod schemas to v4 with regressions for transforms/defaults, missing vs. nullable values, coercion, and error mapping.

### Frontend

Preserve the Cloudflare Pages route and proxy's existing status/error handling, fixed configured upstream origin, manual redirects, cookies, cancellation, and sync streaming. Validate JSON where it enters the typed client or domain adapter. Keep existing route status and error behavior for malformed data and session recovery. A stream, upload, or opaque proxy response continues to be handled as its protocol requires. Validate untyped browser stores and worker messages before use and account for existing offline data. Preserve loading, SSR-independent browser behavior, navigation, and accessibility. Use synchronous React callbacks to initiate handled async work where the rules require it.

### Tests and cleanup

Keep ordinary prose in test files and test-only support. Use scoped `must` or typed JSON helpers where they reduce duplicated unsafe fixture access. Preserve existing test intent and assertions. Keep MSW, jsdom, React, Vite and other application tool upgrades limited to compiler/gate compatibility or audit remediation. Test macrotask behavior and return semantics where mocks change. Clear true formatting, lint and dead-code findings in small domain slices. Record expected externally used exports before removing them.

## Verification and acceptance

- [ ] Both repositories pass `npm run check:all`, `npm test`, and `npm run build`. Back also runs `npm run typecheck:test` and service-backed coverage. Front runs `npm run check:tokens` and app/proxy tests.
- [ ] Tests cover valid, missing, and malformed boundary data and preserve existing status codes, error payload mapping, session handling, proxy responses, and retry behavior. Existing valid and older supported payloads continue working.
- [ ] Independent `npm audit --audit-level=high` runs report zero high and critical findings. Major upgrades have focused regressions, including Back's Drizzle/Zod and Front's router/build/test library families if upgraded.
