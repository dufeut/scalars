# scalars 0.12.0: kinds of models, `$db`, lowercase emails

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `$kind` (`table`, `embedded`, `virtual`) replaces `$value`, models files with `$db` load, and an email is always lowercase, the same in every language.

**Architecture:** The JavaScript reference (`dev/lib/`) and the shared cases change first, then the four engines in `dev/codegen/models.*` follow. Emails change only in `src/`. Nothing in `dist/` is edited by hand.

**Tech Stack:** Node 22+, Python 3, Go, Rust, Postgres through PGlite; no new dependency.

**Spec:** `../scalars-db/docs/superpowers/specs/2026-12-28-access-and-unique-design.md`, sections "Kinds of models" and "`scalars`". The rest of that design is for other repositories.

## Global Constraints

- `AGENTS.md` and "Rules that are easy to break" in `docs/HANDOFF.md` apply to every task.
- `$kind` values, exactly: `table`, `embedded`, `virtual`. Absent means `table`; writing `"table"` is optional and the same.
- Error codes: `not_value` → `not_embedded`, `not_entity` → `not_table`; new: `virtual_stored`.
- `$db` is skipped on the file, a model and a written field, whatever it holds. Every other `$` name is refused as today, also `$db` inside `items` and in place of a model name.
- Storage stays out of scalars: `$db` is never read, reported or checked.
- No backward compatibility (the owner, 2026-12-28): nobody uses this yet. `$value` is gone from the code, and refused as `bad_name` like any unknown `$` name. No conversions, no help for old data.
- Patterns stay linear and portable. `validate` stays O(n), load stays O(file) and iterative.
- `npm test`, `npm run check:ts`, `npm run check:langs` pass before a push. Between Tasks 2 and 4 `check:langs` fails for engines not done yet; no push then.
- **No tag without asking the owner.**

## Review Focus

- `$db` beside a real mistake on the same model or field: the mistake is still reported (Task 2, case `db_beside_mistake`).
- A virtual field reached through a chain of copies or under `items` must not get into a table (Task 2, cases `virtual_copy_chain`, `virtual_in_items`).
- `$kind` with a wrong value must not cause a second problem where the model is used (Task 2, case `kind_bad`).
- A browser form must let a person type `Ana@X.io`, since the app makes it lowercase afterwards (Task 1).
- `İ@example.com` and `ΑΣ@example.com`: every language must give the same lowercase text (Task 1, shared cases).

---

### Task 1: Emails are lowercase

**Files:**
- Modify: `src/scalar.yaml:542` (`email`), `src/targets/html.yaml:90`, `schema/html.schema.json`, `dev/lib/derive.mjs:122`
- Test: `dev/langs/cases.json`, `dev/test/linear.test.mjs:70`, `dev/test/normalize.test.mjs`, `dev/test/derive.test.mjs`

**Interfaces:**
- Produces: an optional `typed_pattern` in a type's HTML block (source only, never in `dist/`): the pattern for what a person types, before `normalize`. `applyGenerated` uses it for `attrs.pattern` instead of the type's.

- [ ] **Step 1: Write the failing tests**

Shared `validate` cases, in the form of their neighbours:

| type | in | result |
| --- | --- | --- |
| `email` | `" Ana@Example.COM "` | ok, `ana@example.com` |
| `email` | `É@Example.com` | ok, `é@example.com` |
| `email` | `İ@example.com` | ok, `i̇@example.com` (i, U+0307) |
| `email` | `ΑΣ@example.com` | ok, what `normalize` gives in the reference; look it up there and write it out |

And one in `match`, or where raw patterns are checked for Postgres: `Ana@example.com` is refused with `pattern`.

`dev/test/linear.test.mjs`: the rewrite test becomes "accepts what the old pattern did, except A to Z": add `"A"` to the letters, and expect `before.test(s) && !/[A-Z]/.test(s)`. Keep it at 5 letters and lower the length to 7, so that it stays fast.

`dev/test/derive.test.mjs`:

```js
test("a form takes an email as people type it", () => {
    const p = new RegExp(`^(?:${types.email.html.attrs.pattern})$`, "v");
    for (const s of ["Ana@X.io", "ana@x.io", "用户@例子.广告"]) assert.ok(p.test(s), s);
    assert.ok(!p.test("ana@x"));
    assert.ok(!("typed_pattern" in types.email.html));
});
```

- [ ] **Step 2:** Run `npm test`. Expected: the new tests fail, all others pass.
- [ ] **Step 3:** In `src/scalar.yaml`: `pattern: '^[^@A-Z\x09-\x0D\x20]+@[^@A-Z\x09-\x0D\x20][^.@A-Z\x09-\x0D\x20]*\.[^@A-Z\x09-\x0D\x20]+$'`, `normalize: [trim, lowercase]`, a third invalid example `Ana@example.com`, and a sentence in `details`: always lowercase, so one address is one text. In `html.yaml`: `typed_pattern` with the old pattern. Allow the key in `html.schema.json`.
- [ ] **Step 4:** `npm run build && npm test && npm run check:langs`. Expected: all pass, Postgres included.
- [ ] **Step 5:** Commit `feat(types)!: an email is always lowercase`.

### Task 2: The reference: `$kind` and `$db`

**Files:**
- Modify: `dev/lib/models.mjs`, `src/scalar.yaml` (`$meta.errors`), `schema/models.schema.json`
- Test: `dev/langs/cases.json` (`models`), `dev/test/models.test.mjs`, `dev/test/build.test.mjs:48-51`, `dev/test/postgres.test.mjs:272`

**Interfaces:**
- Produces, from `dev/lib/models.mjs`: `KIND_KEY = "$kind"`, `KINDS = ["table", "embedded", "virtual"]`, `DB_KEY = "$db"`. `VALUE_KEY` goes, also from the code generators, which emit the new three instead; the engines may not build again until Tasks 3 and 4. A loaded model has `kind`, one of `KINDS`.
- In the shared load cases, an optional `kinds`: `{ "domain:model": kind }`, which every runner compares.

Messages, exactly:

```yaml
not_embedded: Only an embedded model can go inside another one; link to this one instead.
not_table: A link must point at a model that is a table.
virtual_stored: A virtual model is never stored, so only a virtual model can use it.
```

- [ ] **Step 1: Write the failing cases.** In the existing ones, `"$value": true` becomes `"$kind": "embedded"` and the codes change. New load cases (`T` a table, `E` embedded, `V` virtual, all in `app`):

| name | models | expected |
| --- | --- | --- |
| `kinds_ok` | `t {}`, `t2 {$kind: table}`, `e`, `v` with a field of `e`, of `v2`, a link to `t` and a copy of `t.x` | ok, `kinds` as written, `t2` equal to `table` |
| `kind_bad` | `a {$kind: "view"}`, used embedded by `b` and linked by `c` | one `bad_setting` at `/app/a/$kind` |
| `kind_not_text` | `$kind: true` | one `bad_setting` |
| `table_embedded` | `b.x: "t"` | `not_embedded` at `/app/b/x` |
| `virtual_in_table`, `virtual_in_embedded` | field `x: "v"` | `virtual_stored` at the field |
| `virtual_in_items` | `x: {type: array, items: "v"}` in a table | `virtual_stored` at `/app/b/x/items` |
| `virtual_in_items_virtual` | the same in a virtual model | ok |
| `virtual_copy` | table field `x: "v.y"` | `virtual_stored` at the field |
| `virtual_copy_chain` | `v.y: "t.x"`, `v2.z: "v.y"`, table `x: "v2.z"` | `virtual_stored` only at the table's |
| `link_to_embedded`, `link_to_virtual` | links | `not_table` at `/to` |
| `db_skipped` | `$db` on the file, on a model, on fields with a plain type, an array, a link and a copy; once `{}`, once `5`, once `{"unique": [["a"]]}` | ok; `fields` the same as without |
| `db_beside_mistake` | `$db` on a model with a field `Bad`, and on a field with an unknown setting | `bad_name` and `unknown_setting`, nothing about `$db` |
| `db_in_items` | `items: {type: string, $db: {}}` | `unknown_setting` |
| `db_as_model` | `{app: {$db: {}}}` | `bad_name` |

New `validate` cases: a virtual model has no `id` (sent: `unknown_field`), cleans a nested embedded one, and refuses an id of the wrong form. One `patch` on a virtual model.

- [ ] **Step 2:** `npm test`. Expected: the new cases fail.
- [ ] **Step 3: Implement.** A model node holds `kind`, or `null` after a refused `$kind`, which then counts as any kind. A field def reaches its model through its root def. In `resolve`, a reference to a virtual model or to a field of one, from a model of another known kind, is `virtual_stored`; otherwise embedding a table is `not_embedded`. Judge the direct reference only: a chain is caught where it leaves the virtual model. `$db` is skipped in the two name loops for the file and models, and among a written field's settings when the def isn't under `items`.
- [ ] **Step 4:** Update `schema/models.schema.json`: `$kind` as an enum, `$db: true` at the three places, no `$value`. In `models.test.mjs` the schema must accept every case that loads and `kinds_ok`, and refuse any other `$` name.
- [ ] **Step 5:** `npm run build && npm test`. Expected: pass. (`check:langs` fails for the engines.)
- [ ] **Step 6:** Plant a bug (judge `virtual_stored` for embedding, not for copies), see `virtual_copy` fail, take it out. Commit `feat(models)!: $kind, and files with $db load`.

### Task 3: TypeScript and Python

**Files:**
- Modify: `dev/codegen/models.ts`, `dev/codegen/ts.mjs`, `dev/codegen/models.py`, `dev/codegen/python.mjs`, `dev/langs/check.ts`, `dev/langs/check.py`
- Test: the shared cases; `dev/test/codegen.test.mjs`

**Interfaces:**
- Consumes: the constants of Task 2.
- Produces: `model.kind`, read-only. TypeScript: `readonly kind: ModelKind`, with `export type ModelKind = "table" | "embedded" | "virtual"`. Python: `kind`, typed `Literal["table", "embedded", "virtual"]`. The runners compare it with a case's `kinds`.

- [ ] **Step 1:** Add the comparison to both runners. `npm run check:langs`. Expected: `ts`, `js` and `python` fail.
- [ ] **Step 2:** Make each engine do what the reference does.
- [ ] **Step 3:** `npm run build && npm test && npm run check:ts && npm run check:langs`. Expected: `ts`, `js`, `python` and `postgres` pass; `go` and `rust` fail.
- [ ] **Step 4:** Plant one bug in each (Python: skip `$db` under `items` too; TypeScript: an unknown `$kind` read as `table`), see a shared case catch it, take it out. Commit `feat(models): $kind and $db in TypeScript and Python`.

### Task 4: Go and Rust

**Files:**
- Modify: `dev/codegen/models.go`, `dev/codegen/go.mjs`, `dev/codegen/models.rs`, `dev/codegen/rust.mjs`, `dev/langs/go/main.go`, `dev/langs/go/race_test.go:40`, `dev/langs/rust/src/main.rs`
- Test: the shared cases, `go test`

**Interfaces:**
- Produces: Go `type ModelKind string` with `KindTable`, `KindEmbedded`, `KindVirtual`, and `func (m *Model) Kind() ModelKind`. Rust `pub enum ModelKind { Table, Embedded, Virtual }` (`Debug, Clone, Copy, PartialEq, Eq`), `pub fn kind(&self) -> ModelKind`, and `ModelKind::as_str`. (`Kind` is taken in the Rust engine.)

- [ ] **Step 1:** Add the comparison to both runners; see them fail.
- [ ] **Step 2:** Make each engine do what the reference does. Go reads a map in random order, so `$kind` may come after the fields.
- [ ] **Step 3:** `npm run build && npm test && npm run check:ts && npm run check:langs`, and `gofmt -l dist/go dev/langs/go`. Expected: everything passes, nothing listed.
- [ ] **Step 4:** Plant one bug in each (Go: `$kind` read only when it comes before the fields; Rust: a copy of a virtual field accepted), see them caught, Go with `-count=20`. Commit `feat(models): $kind and $db in Go and Rust`.

### Task 5: Random models

**Files:**
- Modify: `dev/langs/fuzz.mjs`

- [ ] **Step 1:** Make models of all three kinds, with `"table"` written in some; put a `$db` with random contents on some files, models and fields. New mistakes: an unknown `$kind`, a virtual model or a copy of its field in a table. An `id` goes only into payloads of tables.
- [ ] **Step 2:** `npm run fuzz:models -- 1 200` and `-- 7 200`, at the same time. Expected: no differences between the engines.
- [ ] **Step 3:** Plant a bug that no shared case covers in one engine, and see the fuzzer find it. Take it out. Commit `test(langs): random models of every kind`.

### Task 6: Documents and the release commit

**Files:**
- Modify: `README.md`, `AGENTS.md:15`, `CHANGELOG.md`, `docs/HANDOFF.md`, `src/scalar.yaml:3`, `dev/test/build.test.mjs:24,59`

- [ ] **Step 1:** README: a table of the three kinds, with a sign-up form as the example of `virtual`; `kind` per language; that `$db` is for other tools and never read; the new codes. "entity" and "value" go, except once, for readers who know domain-driven design. `git grep -nE '\$value|not_value|not_entity'` finds only the changelog and the history.
- [ ] **Step 2:** Changelog `0.12.0`, "Changed (breaking)": `$kind`, with what to write instead of `$value`; the codes; emails.
- [ ] **Step 3:** Version `0.12.0` in the three places, README links to `v0.12.0`, `npm run build`, then all checks once more.
- [ ] **Step 4:** Commit `release: 0.12.0, kinds of models, $db, lowercase emails`, then a fresh review of the whole branch, and its fixes.
- [ ] **Step 5:** Remove this plan in the `docs(handoff)` commit, as the repository does. Merge into `main`, push, wait for CI. **Then ask the owner before tagging `v0.12.0`.**

## Not in this plan

`scalars-db` and `scalars-gui` pin their own copy of scalars, so nothing changes for them until they move. They move together, in the next plan, before "unique".
