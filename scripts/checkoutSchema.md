# Checkout database rehearsal

Run from the backend repository with dependencies installed. This standalone CLI uses the current checkout models. It never starts the server and has no application connection fallback. It does not run on startup or deployment.

## Plan and verify

Set CHECKOUT_SCHEMA_URI through a secure local environment or secret manager. Use read-only credentials with access to list collections and indexes and read the target data. Include a database name in the URI. Use one host or a MongoDB SRV address and provide the same host and database independently as the target. Never put credentials on the command line.

For a disposable database on loopback, with the URI already set, use

```sh
target=127.0.0.1:27195/cc496_rehearsal
node scripts/checkoutSchema.js "$target"
node scripts/checkoutSchema.js verify "$target"
```

The first command is a read-only plan. Verify is also read-only. Exit code 0 indicates an unblocked plan or successful verification. Code 1 means the check failed to run. Code 2 means a blocker. Code 3 means verification found unapplied additions. Never interpret an incomplete run as approval.

The plan checks session and cluster support, the two existing catalog collections, required fields, model validation, selected store, item and checkout references, duplicate unique keys and index options. It counts documents and reports paths and counts without printing individual records. Duplicate checks use the payment reference partial filter. Collection scans and aggregations can be expensive. Rehearse with a recent isolated restore before a maintenance window.

Scope is limited to store_inventories_v2, store_checkout_policies, checkoutgroups and supplier_orders. No supplier, item, permission, order, payment or stock records are imported or edited. A verified result does not establish that the target is the live database, that business data is correct or that the app can run in production.

## Create missing structures

Confirm the exact target, snapshot, rollback access and reviewed plan first. Production writes require separate owner approval. Use a dedicated migration identity with collection and index creation permissions only for the authorized target, plus the read permissions above. Pause concurrent schema and application writes. The loopback rehearsal command is

```sh
node scripts/checkoutSchema.js apply "$target" "--create-only=$target"
node scripts/checkoutSchema.js verify "$target"
```

Apply repeats the full preflight and stops before creation on any blocker. It creates missing collections and indexes only, then runs verification. It never drops or replaces existing indexes. Retain the initial plan, creation log and final verification.

DDL is not atomic. On interruption, keep writes paused, compare metadata with the initial plan, and re-run the read-only check. Prefer resuming the reviewed additive changes. If reversal is required, roll back the application first. Leave additive structures intact until the operator confirms ownership and absence of subsequent writes. Never automatically drop a collection or index. Use a separately reviewed recovery or restore plan for any destructive action.
