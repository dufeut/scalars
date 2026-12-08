# Postgres columns with settings: design proposal

Status: proposal, not built. Written 2026-12-07 from the Schema Studio work
(`scalars-gui`). The owner will settle the open questions at the end.

## Why

Schema Studio (in `scalars-gui`) is getting a Postgres generator. It turns
a models file into tables and its history into migrations. The owner's rule
for it: **the catalogue is the source of truth.** The generator turns scalars'
semantics into columns and adds no meaning of its own.

That works for a field with no settings: its column is the type's domain,
`scalars.<type>`. It breaks for a field with settings (`length`, `precision`,
`scale`, `fractional_seconds`), for two reasons:

1. **Where a setting goes in the column type is only prose.** It lives in
   `$meta.params.*.description` ("Postgres: varchar(n)", "Postgres:
   numeric(precision, scale)", "Postgres: time(p), timestamp(p),
   timestamptz(p), interval(p)"). A generator can't read prose. It would
   have to hard-code the mapping, and each consumer would do it slightly
   differently.
2. **Postgres domains take no type modifiers.** The README already says so:
   "For a string with a length or a decimal with a precision, write
   `varchar(200)` or `numeric(12, 2)`". But following that advice **loses the
   domain's rule.** A `numeric(12, 2)` column accepts `NaN`, which
   `scalars.decimal` refuses. A `timestamptz(3)` column accepts `infinity`,
   which `scalars.date_time` refuses. Nothing in dist says to put the
   rule back.

Scope stays where AGENTS.md puts it. This proposal covers **one column's
type**, which scalars already describes (`postgres.type`, `domain`,
`domain_check`). Tables, keys, join tables, indexes and migrations stay out
of scalars; the Studio generator owns them.

## What dist already has

Checked against `dist/scalars.json` 0.10.0:

- `postgres.type`: the native type (`varchar`, `numeric`, `timestamptz`...).
- `postgres.domain`: `scalars.<type>` (every type except `enum`).
- `postgres.domain_check`: **the domain's full CHECK over `VALUE`, and
  absent when the domain has none.** For text types it's the generated
  `scalars.is_<type>(VALUE)`; for native types it's the extra rule
  (`VALUE NOT IN ('NaN', ...)`, `VALUE BETWEEN -128 AND 127`). 27 types
  have none, and their domain has no constraint. So "copy the domain's rule
  onto a column" is already possible. Nobody has written the rule down.
- `postgres.attr`: Postgres-only settings (`name` for enum, `fields` for
  duration).
- Types with settings that change the column type: `string` (`length`),
  `decimal`, `decimal128`, `uint64` (`precision`, `scale`), and `date_time`,
  `date_time_local`, `time`, `time_local`, `duration`
  (`fractional_seconds`). `enum` (`values`) is a separate case: its column is
  a named type created up front.

## Proposal

### 1. A `typmods` list on the Postgres block

The new key, in `src/targets/postgres.yaml` and `schema/postgres.schema.json`,
is copied to dist as `postgres.typmods`. It holds the type's setting names
in the order Postgres takes them as type modifiers:

```yaml
string:
  type: varchar
  typmods: [length]
decimal:
  type: numeric
  typmods: [precision, scale]
date_time:
  type: timestamptz
  typmods: [fractional_seconds]
```

The same applies to `decimal128` and `uint64` (`[precision, scale]`) and to
`date_time_local`, `time`, `time_local` and `duration`
(`[fractional_seconds]`).

**Rule:** the column type is `type(v1, v2, ...)`, using the settings the
field actually has, in list order, and stopping at the first one that's
missing. If none are present, there are no modifiers. This matches the
params as they're defined today:
- `scale` requires `precision`, so a field can never have `scale` alone.
- An omitted setting means "unlimited" or Postgres's own default
  (`numeric`, `varchar`, `timestamptz` = `timestamptz(6)`).

### 2. The column rule, written down once

Add this to the README (replacing the "Postgres domains take no settings"
paragraph) and to `$meta` if a machine-readable copy helps:

- **No settings in `typmods`:** the column is the domain, `scalars.<type>`.
- **At least one:** the column is `type(modifiers)`, plus
  `CHECK (<domain_check with VALUE replaced by the column>)` when the type
  has a `domain_check`. For example, `numeric(12, 2) CHECK ("total" NOT IN
  ('NaN', 'Infinity', '-Infinity'))`.
- **`enum`:** `CREATE TYPE <name> AS ENUM (<values>)`, where `<name>` is the
  existing `name` attr (the consumer picks it). Labels can be added later,
  never removed (already stated in `$meta.params.values`).
- **`nullable`:** `false` (the default) adds `NOT NULL`. This is already in
  `$meta.params.nullable`.

### 3. A test that no setting is left unmapped

A build test, `build.test.mjs`. For every type, each name in `params` must
be one of:
- listed in its `postgres.typmods`, or
- `values` on `enum`, or
- another format word handled by the rule above.

Then a new setting can't be added without someone deciding how it reaches
the column. The same test checks that every `typmods` entry is in the
type's `params`.

### 4. A PGlite test of the rule

Run in `postgres.test.mjs`, for a sample of each setting:
- a table with a column built by the rule, for example `varchar(5)`,
  `numeric(4, 1)` or `timestamptz(0)`, plus the copied check
- confirm it accepts the type's valid examples that fit the setting
- confirm it still refuses what the domain refuses, for example `NaN` with
  `precision` set
- pin the rounding behaviour the README already promises (extra fraction
  digits round, too many integer digits are refused)

## Alternatives considered

- **SQL templates per type** (`column: "varchar({length})"`). This is more
  flexible: it could place `interval DAY TO SECOND(3)`. But every consumer
  would need a small template parser, and optional parts
  (`numeric(p)` vs `numeric(p, s)`) need template syntax. `typmods` is data
  and covers every case the models file can express today.
- **Keep the domain and express settings as CHECKs**
  (`scalars.decimal CHECK (...)`). This keeps one domain per type, but some
  settings round instead of refusing. `numeric(p, s)` rounds extra fraction
  digits and `timestamptz(p)` rounds fractional seconds, and a CHECK can
  only refuse. The README defines the settings by what the Postgres column
  does, so this would change their meaning.
- **Leave it as prose.** Every consumer hard-codes the mapping, and the
  catalogue stops being the source of truth for columns.

## Open questions for the owner

1. **`varchar(n)` and trailing spaces.** Postgres doesn't refuse a value
   that is too long only because of trailing spaces. It silently truncates
   it to `n` (SQL standard behaviour). `validate` counts every character,
   and `string` has no normalize step (checked in 0.10.0), so this case is
   real. With `length: 3`, `validate("abc  ")` is `too_long`, but a
   `varchar(3)` column stores `"abc"`. That breaks the README's promise
   ("rejects what the matching Postgres column would refuse, no more") in
   the strict direction, and the column changes the value instead of
   refusing it. Options:
   - spell the column `varchar CHECK (char_length(col) <= n)`, which
     refuses exactly what `validate` refuses (my pick: the setting becomes a
     check, like the domain rules), or
   - keep `varchar(n)` and document the gap.

   If the first is picked, `length` leaves `string`'s `typmods` and the
   rule gains a check per setting. That could be a second list,
   `checks: { length: "char_length(VALUE) <= {length}" }`, which reopens
   the "templates" alternative for this one setting.
2. **`duration`'s `fields` attr.** It goes before the modifier
   (`interval DAY TO SECOND(3)`). The models file can't set `fields`, so the
   Studio won't use it. Leave it out of the rule for now, or define its
   placement too?
3. **A reference function.** AGENTS.md puts behaviour in the reference
   first. A `postgresColumn(type, settings, columnName)` in `dev/lib/`, with
   shared cases, would give every consumer identical output. Is that a
   column description (in scope) or storage (out)? Recommendation: in scope
   only if a second consumer appears; the dist data plus the README rule is
   enough for the Studio.

## Release

This is additive in dist (a new optional key) plus a README change, so a
minor release: 0.11.0, with a changelog entry. Per AGENTS.md, a
`docs(handoff)` commit records it afterwards, and this spec is removed in
that commit.
