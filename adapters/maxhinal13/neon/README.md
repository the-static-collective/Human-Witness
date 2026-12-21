# Max13 Neon adapter: first crossing

This is a private two-node pilot, not a replacement for the deployed Supabase mesh. The Supabase worker retains its existing URL pins. The Neon operator enrolls **one peer at a time**, using an operator-reviewed HTTPS endpoint and fingerprint separately from the public identity document. The source and destination each check their own registry against an explicit pin. A row with a different key, endpoint or revoked state cannot be silently overwritten; recovery/rotation is a separate operator ceremony.

The pilot reuses the existing signed envelope, mandatory HOLD, Gate constitution, durable Postgres store and cold replay. The first synthetic probe has no ancestry. The expected outcome is **successful transport, destination REFUSE**. It neither admits a file nor proves storage replication.

## Run on two isolated Neon branches

Use two separate projects/branches, each with an empty application schema, and a Node 22+ runtime per node. Start a private Gate process with its own database credentials; the Witness worker can reach it over HTTPS. The provided ingress binds to loopback only. Do not expose this pilot on the public internet. For a multi-machine test use an approved private ingress/reverse proxy with an exact pinned HTTPS route and a trusted certificate. Keep identities, DBs and pins separate; do not share private keys or use production objects.

1. Run `npm ci --ignore-scripts` from `adapters/maxhinal13`.
2. Set `MX13_DATABASE_URL` and the independently checked Neon branch compute hostname `MX13_DB_HOST` for **only the local node**. Check project and branch in the Neon console before running `node --experimental-strip-types neon/cli.ts init <node>`. The CLI creates only the corresponding schema, rejects a mismatched scope and prints only its public identity. It stores the local signing key in the pilot DB; DB owners can read it. Use disposable identities and tightly held test credentials.
3. On each side, create a private JSON pin file (`nodeId`, `ingressUrl`, `fingerprint`) out of band from the peer identity file. The URL must be exact HTTPS with path `/mx13-ingress`, no credentials or query. Set `MX13_PEER_PIN_FILE` and run `node --experimental-strip-types neon/cli.ts enroll <node> <peer-public-identity.json>`.
4. Start Gate using `node --experimental-strip-types neon/cli.ts serve mx13:02-gate`, with `MX13_LOCAL_ENDPOINT=https://127.0.0.1:<port>/mx13-ingress` and paths `MX13_TLS_CERT`, `MX13_TLS_KEY`. Configure Witness's CA trust with `NODE_EXTRA_CA_CERTS` if using a private CA. Do not disable TLS verification. For this one-way pilot Witness has no listening socket; its reviewed endpoint pin is reserved for a future reverse run.
5. Queue the synthetic probe using `node --experimental-strip-types neon/cli.ts queue mx13:01-witness`, then `node --experimental-strip-types neon/cli.ts pump mx13:01-witness <crossing_id>`. A transport win returns `ok:true`. A lost response can be retried by pumping that exact crossing again while pending.
6. Restart clients. With each node's own connection, run `node --experimental-strip-types neon/cli.ts trace <node> <crossing_id>` to collect two independent histories. Assemble `{expected:{crossing_id,source_node,destination_node,particular},source,destination,pins:[witnessPin,gatePin]}`, taking pins from the separately reviewed config, and run `node --experimental-strip-types neon/cli.ts replay <evidence.json>`. Compare the HOLD and disposition IDs and check `signed_disposition.kind` is `MX13_REFUSE` on both. Replay verifies receipts without inferring live transport. Never treat an HTTP 200 or a signed HOLD as admission.

## Regression test

`npm test` exercises refusal of unknown or substituted peers, exact endpoint binding, the old Supabase endpoint guard, plus a real TLS connection between separate on-disk local Postgres-compatible (PGlite) stores. The integration test verifies the content address, rejects an altered signed envelope, rejects a database pin replacement, retries without creating duplicate destination rows, reopens both databases, then verifies receipts in a separate process. The local test does not certify a hosted Neon crossing.

## Not in this milestone

No enrollment of the other eleven nodes, production services, GitHub secrets, custody replication, repair, FILEPORT changes, or MoonKarp distribution.
