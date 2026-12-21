# MAXHINAL-13 — Neon two-port PHASELIFT foundation (review-only)

This branch is stacked on Human-Witness MAXHINAL-13 draft PR #5 (head 4f0143fcaf44dfe249ea7f2c769e7b39fed4dbfd). It does **not** replace, merge, or automatically deploy the existing Supabase protocol. N01 is the WITNESS node; N02 is the GATE node.

Two independent Neon PostgreSQL 17 projects are provisioned in aws-us-east-1:

- N01: `restless-mountain-61086157` (`MAXHINAL-13 — N01 Witness`)
- N02: `holy-boat-58905179` (`MAXHINAL-13 — N02 Gate`)

The SQL files below are derived from the original per-host contracts, selecting only the host tables and each port's six local tables. The sole deployment-time edit removes references to Supabase-only `anon` and `authenticated` roles from REVOKE statements. Both keep the original Supabase-specific peer host and ingress constraints deliberately, so peers **cannot yet register new Neon endpoints**. Altering those security boundaries requires a separately reviewed runtime adapter and pinned endpoint policy.

- `sql/neon/001_n01_witness.sql`
- `sql/neon/001_n02_gate.sql`

## Current claim ledger

- Two separate provisioned databases: yes, management API verified.
- Source-derived host + node schema: apply and inspect in each destination; do not conflate with transport.
- Fresh private signing identity or operator capabilities: **not created**.
- Cross-project authenticated HTTPS transport: **not wired or tested**.
- Signed HOLD, REFUSE, ADMIT, SINEW, PNEUMA and exact cold replay on Neon: **not earned**.
- Fileport content migration, bucket replication, or owner identity transfer: **not performed**.

## Next gates

1. Independently review differences from source SQL, confirm tables/constraints, and check zero rows and empty private key stores.
2. Adapt operator, store host bindings, peer endpoint allowlist, and HTTPS function deployment to Neon-backed service, retaining all original signature, constitutional disposition, admission and evidence constraints.
3. Generate fresh keys in each isolated runtime, not in a shared SQL console or repository. Bind each identity to its own project.
4. Test signed HOLD/REFUSE and independently fetched durable histories on both ports. Only then attempt a synthetic Fileport manifest with digest, provenance and local admission.
5. Test retrieval of actual bytes by storage provider; metadata alone cannot establish Fileport byte reconstruction. Preserve both original Fileport Neon projects and Supabase hosts unchanged.

SQL is additive, but applying it to a database is a persistent write. Neon project creation and schema application are separately recorded in the execution report. No signing secrets appear in git.
