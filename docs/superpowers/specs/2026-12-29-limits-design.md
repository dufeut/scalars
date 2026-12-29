# Limits on a field: `gt`, `gte`, `lt`, `lte`, `min`, `max`

Status: approved by the owner on 2026-12-29. Part 1, `scalars`, is built (0.13.0). Nothing here cares for files of earlier versions.

## Why

A number can't have a limit today, and text only a longest `length`. The owner's own apps have 17 limits in
their databases: 16 are a lowest number (`>= 0`, `>= 1`, `> 0`), one is a longest text. In `scalars-db` a limit that
doesn't exist, such as `"min": 1`, is even ignored without a word.

## What it looks like

```json
"price":    { "type": "decimal", "precision": 10, "scale": 2, "gt": "0", "lte": "9999.99" },
"quantity": { "type": "int32", "gte": 1 },
"title":    { "type": "string", "min": 1, "max": 80 },
"tags":     { "type": "array", "items": "string", "max": 10 },
"extra":    { "type": "object", "max": 20 }
```

| Fields | Settings | They limit |
| --- | --- | --- |
| numbers: `int8` to `uint64`, `float32`, `float64`, `decimal`, `decimal128`, `port`, `unix_time` | `gt`, `gte`, `lt`, `lte` | the value |
| `string`, `text` | `min`, `max` | how many characters (code points) |
| `array` | `min`, `max` | how many items |
| `object` | `min`, `max` | how many keys |

Two sets, as they answer two questions: which value, and how many. `gt` is "more than", `gte` "at least", as in the
filters of an API (`?price=gt.0`). A count is a whole number, so `min` and `max` need no second form.

- One lower and one upper limit at most: `gt` with `gte`, or `lt` with `lte`, is refused.
- Limits that no value can meet are refused, as is one outside the type's own range.
- A limit on a number is written as the field's values are: `"9999.99"` for a `decimal`, `1` for an `int32`. For types
  that write numbers as text, a whole number is taken too: `"gte": 1` on an `int64`.
- `null` in a nullable field passes. `"min": 1` on a text refuses `""`.
- A field that copies another takes its limits and can override each.
- A type that takes no such setting refuses it, as today. So a number that becomes a text can't keep a limit that then
  means something else: it must be chosen again.

**`length` goes.** `max` says the same. A file that has it is refused like any unknown setting.

## What people read

Inside, each limit has an exact name, and that is also the code of its problem:

| Code | Message |
| --- | --- |
| `gt`, `gte` | `Must be more than {limit}.`, `Must be at least {limit}.` |
| `lt`, `lte` | `Must be less than {limit}.`, `Must be at most {limit}.` |
| `min_length`, `max_length` | `At least {limit} characters.`, `At most {limit} characters.` |
| `min_items`, `max_items` | `At least {limit} items.`, `At most {limit} items.` |
| `min_keys`, `max_keys` | `At least {limit} keys.`, `At most {limit} keys.` |

What a type refuses by itself keeps its own codes (`too_long`, `out_of_range`). `fields()` gives the limits by these
exact names too, so a program that makes a form or a database needn't know which types count what. HTML gets `min`, `max`, `minlength` and `maxlength` where they
mean the same.

## What needs care

- **Big and exact numbers.** `int64`, `uint64` and `decimal` travel as text, since JavaScript rounds them. They are
  compared digit by digit, never as a floating-point number, in all five languages.
- **Decimals that Postgres rounds.** With `scale` 2 it keeps 0.994 as 0.99 and only then looks at the limit.
  `validate` looks at what was sent, so `lte: "0.99"` refuses 0.994. That is the one place where it is stricter than the
  database. `gt` and `lt` look at the rounded value: 0.001 is kept as 0.00, so it isn't more than 0. A limit with more places than `scale` is refused.
- **`float32`.** Postgres says that a stored 0.1 is more than 0.1 when it compares it with a more exact
  one. The limit is read as the field's own type, in the database and in `validate`.
- **Characters** are code points everywhere, but for HTML's `maxlength`, which counts an emoji as two. It stays as it
  is with `length`.

## In the database (`scalars-db`)

- Each limit is a check on the column. A list may be stored as `jsonb` or as an array, and each counts differently.
  Counting the keys of an object needs a small function in the `scalars` schema: Postgres takes no query in a check.
- **A stricter limit on a table with rows** is looked up before anything changes, as `unique` is: the run stops with the
  field and how many rows don't fit. Today a shorter `length` fails in the middle of a version.
- A `default` or `backfill` outside the limits is refused, by the check that is there already.
- **A setting that a field's type doesn't take is refused**, instead of ignored. This also finds a misspelled `nullable`.
- The bundle examples with `length` are made again.

## In Studio (`scalars-gui`)

It shows the settings that a type lists, so it needs new labels ("At least", "More than", "Most characters") and the
right input for a limit written as text. A type change drops the limits that no longer fit, and says which.

## Approaches

1. **Two sets: comparisons for values, `min`/`max` for counts (chosen by the owner).**
2. One pair, `min` and `max`, for everything. Fewer words, but no "more than 0", and `max: 100` changes its meaning with
   the type.
3. The four comparisons for everything. `"title": { "lte": 80 }` reads as if the title were compared with 80.
4. JSON Schema's names (`minimum`, `minLength`, `minItems`). Exact, but eight words to remember.

## Not in this

- Dates and times. The four words would fit; "not in the past" is another kind of rule.
- `many` links ("at least one tag"): they live in a table of their own, which a check can't count.
- Limits between two fields ("the end is after the start").
- Steps ("a multiple of 5"), and limits on other text types such as `slug` or `email`, which have their own.

## Order

1. `scalars`: a release, 0.13.0, as `length` goes. Its tag needs the owner's word.
2. `scalars-db`: takes it over, with the checks before a run.
3. `scalars-gui`: takes it over.

Each has its own plan.
