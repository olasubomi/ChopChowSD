# Item lifecycle and access audit

Approved states: Draft (unfinished), Private (complete personal item), Pending (submitted), Public (approved), Rejected (reviewed). Status alone determines lifecycle. Keep legacy status_note for compatibility, not authorization. Preserve rejection reasons.

## Findings on staging-main
- GET /items/:page accepts omitted status or all and can return nonpublic items. Admin and owner callers must move to authorized scoped reads before tightening this endpoint.
- GET /items/filter/:name previously applied Public only to name matches, not ingredient matches; this PR fixes both and restricts query filters.
- GET /items/user/:name and /items/item/:id use unrestricted getOneUserItem; store/category reads also lack public status constraints.
- GET /items/user-items/:page is unauthenticated and accepts userId. GET /items/users/:userId requires a token but does not check ownership in the controller.
- POST /items/item-control and DELETE /items/delete/:itemId verify a token but do not enforce reviewer or owner permissions in the inspected controller/service/repository. Create/update accepts body user and update target; verify ownership before media uploads.
- Token middleware sets req.decoded; inspect token issuance and authoritative roles before implementing permissions.
- Meal/product/utensil create and edit reset status to Draft and note Pending Approval. Generated ingredient items also receive these values. Approval writes status and note, and assumes first status entry exists.
- Schema requires item_name and item_type; incomplete autosave needs dedicated validation and must not run submission side effects. Preserve committed items when editing.

## Production read-only baseline
428 items: 248 Public, 133 Draft, 7 Pending, 4 Rejected, 36 empty/missing status. 392 have one status entry, 36 zero. Pending Approval note occurs on 247 Public and all Draft/Pending/Rejected records. Do not use it to infer historical intent.

## Release gates
1. Fix all public read paths and enforce server-derived owner/reviewer permissions; audit frontend admin/owner callers and other item references (inventory, grocery lists, similar items).
2. Implement explicit authorized transitions and incomplete draft persistence in items, revision checks, no side effects, preserve existing public version on edits.
3. Implement frontend account-scoped autosave, Private and Pending actions; verify two devices, account isolation, review queue and no media uploads for autosave.
4. Review legacy migration separately; no production changes without approval.

This PR only addresses public search and documents remaining findings. Do not enable Private or account drafts until access-control gates pass.

## Access guard implementation (PR #234)
- Database-backed admin role (user_type includes admin), verified token identity for create, scoped list/detail/user reads, public-only store/category reads and public search. Public user population limited to profile fields. Existing admin list and explicit creator filter retained.
- Creator-only edits of Draft/Private/Rejected guarded before uploads and at update; ordinary edits preserve status. Public/Pending edits temporarily return conflict until revision support is implemented. Admin deletion remains allowed; creator deletion scoped to Draft/Private/Rejected. Missing-status legacy items need separate review.
- Unit tests and syntax checks run in dedicated PR workflow. Integration tests still required; no merge until review of compatibility and full release gates. Current moderation status guard preserves legacy admin workflow; it is not yet the final consent/transition policy. Related catalog entities, inventory/grocery references, token issuance/refresh, public nested dependencies, personal search, draft sync and revisions remain open. No production changes.
