// Postgres as a language: the hand-written check helpers (engine.sql) and the generated scalars.sql, in PGlite.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { build } from "../build.mjs";
import { readEngine } from "../codegen/common.mjs";
import { CHECKS, validate } from "../lib/reference.mjs";
import { modelOf } from "../codegen/model.mjs";
import { pgInput, pgReason } from "../langs/pg.mjs";
import { loadModels, validateModel } from "../lib/models.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { scalars } = build(root);
const cases = JSON.parse(fs.readFileSync(path.join(root, "dev/langs/cases.json"), "utf8"));
const types = Object.values(scalars.types);
let db;

before(async () => {
    db = new PGlite();
    await db.exec(readEngine("engine.sql"));
});
after(async () => { await db.close(); });

const one = async (sql, params = []) => Object.values((await db.query(sql, params)).rows[0])[0];

/** A small seeded generator (mulberry32), so a failure reruns the same inputs. */
function rng(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const pick = (r, s) => s[Math.floor(r() * s.length)];
const run = (r, alphabet, lo, hi) => Array.from({ length: lo + Math.floor(r() * (hi - lo + 1)) }, () => pick(r, alphabet)).join("");
const DIGITS = "0123456789";
const ALNUM = DIGITS + "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** Random inputs in each check's shape (what the pattern lets through), so most reach the arithmetic. */
const SHAPES = {
    gs1_mod10: (r) => run(r, DIGITS, 8, 18),
    iso7064_mod97_10: (r) => run(r, ALNUM, 18, 20),
    iban: (r) => run(r, "ABCDEFGHIJKLMNOPQRSTUVWXYZ", 2, 2) + run(r, DIGITS, 2, 2) + run(r, ALNUM, 11, 30),
    isbn: (r) => (r() < 0.5 ? run(r, DIGITS, 13, 13) : run(r, DIGITS, 9, 9) + pick(r, DIGITS + "X")),
    iso7064_mod11_2: (r) => [0, 1, 2, 3].map(() => run(r, DIGITS, 4, 4)).join("-").slice(0, -1) + pick(r, DIGITS + "X"),
    int64_range: (r) => (r() < 0.3 ? "-" : "") + run(r, "0", 0, 3) + run(r, DIGITS, 1, 21),
    uint64_range: (r) => run(r, "0", 0, 3) + run(r, DIGITS, 1, 22),
};
const BOUNDARIES = {
    int64_range: ["9223372036854775807", "9223372036854775808", "-9223372036854775808", "-9223372036854775809", "0", "-0", "000", "0009223372036854775807"],
    uint64_range: ["18446744073709551615", "18446744073709551616", "0", "00018446744073709551615", "99999999999999999999"],
};

test("engine.sql has a check_ function for every $meta.checks entry, agreeing with the reference", async () => {
    for (const name of Object.keys(scalars.$meta.checks)) {
        assert.ok(SHAPES[name], `no random shape for check ${name}`);
        const inputs = [...(BOUNDARIES[name] ?? [])];
        for (const t of types.filter((t) => t.check === name)) {
            for (const v of [...t.examples.valid, ...t.examples.check_invalid]) inputs.push(validate(t, v).value ?? String(v));
        }
        const r = rng(name.length * 7919);
        for (let i = 0; i < 2000; i++) inputs.push(SHAPES[name](r));
        const got = (await db.query(`SELECT scalars.check_${name}(x) AS ok FROM unnest($1::text[]) WITH ORDINALITY AS u(x, i) ORDER BY i`, [inputs])).rows.map((row) => row.ok);
        const bad = inputs.filter((v, i) => got[i] !== CHECKS[name](v));
        assert.deepEqual(bad.slice(0, 5), [], `check_${name} disagrees with the reference`);
    }
});

test("check helpers return false, not an error, on non-ASCII text", async () => {
    assert.equal(await one("SELECT scalars.check_gs1_mod10('٣٣٣')"), false);
    assert.equal(await one("SELECT scalars.check_iban('DEéé')"), false);
    assert.equal(await one("SELECT scalars.check_iso7064_mod11_2('é')"), false);
});

test("check helpers are linear: 100,000 digits in well under 200 ms", async () => {
    const big = "1".repeat(100000);
    const t = Date.now();
    assert.equal(await one("SELECT scalars.check_int64_range($1)", [big]), false);
    assert.equal(await one("SELECT scalars.check_gs1_mod10($1)", [big]), CHECKS.gs1_mod10(big));
    assert.ok(Date.now() - t < 200, `took ${Date.now() - t} ms`);
});

const sql = build(root).code["postgres/scalars.sql"];

test("scalars.sql loads twice (an upgrade) and has no enum functions", async () => {
    const pg = new PGlite();
    await pg.exec(sql);
    await pg.exec(sql);
    const fns = (await pg.query("SELECT proname FROM pg_proc WHERE pronamespace = 'scalars'::regnamespace")).rows.map((r) => r.proname);
    assert.ok(!fns.includes("enum_reason") && !fns.includes("is_enum"), "enum has no functions");
    for (const t of types.filter((t) => t.name !== "enum")) {
        assert.ok(fns.includes(`${t.name}_reason`) && fns.includes(`is_${t.name}`), `${t.name} lacks its functions`);
    }
    await pg.close();
});

/** Each example whose reason or is_ answer from Postgres differs from the reference's. */
async function exampleMismatches(pg) {
    const bad = [];
    for (const t of types.filter((t) => t.name !== "enum")) {
        const ex = t.examples;
        for (const v of [...ex.valid, ...(ex.invalid ?? []), ...(ex.check_invalid ?? []), ...(ex.list_invalid ?? [])]) {
            const input = pgInput(t, v);
            if (!input) continue;
            const ref = validate(t, modelOf(t).kind === "text" ? input.arg : v);
            const want = ref.ok ? null : ref.reason;
            const got = await pgReason(pg, t, input);
            const is = (await pg.query(`SELECT scalars.is_${t.name}($1::${input.sqlType}) AS ok`, [input.arg])).rows[0].ok;
            if (got !== want || is !== ref.ok) bad.push(`${t.name} ${JSON.stringify(input.arg)}: got ${got}/${is}, want ${want}`);
        }
    }
    return bad;
}

test("every example gets the reference's reason from scalars.<type>_reason", async () => {
    const pg = new PGlite();
    await pg.exec(sql);
    assert.deepEqual(await exampleMismatches(pg), []);
    await pg.close();
});

test("an email is stored in lowercase only: Postgres refuses a capital instead of changing it", async () => {
    const pg = new PGlite();
    await pg.exec(`${sql}; CREATE TABLE t (e scalars.email UNIQUE)`);
    await pg.query("INSERT INTO t VALUES ('ana@example.com')");
    for (const v of ["Ana@example.com", "ana@Example.com", "ana@example.Com", "ana@example.coM"]) {
        await assert.rejects(pg.query("INSERT INTO t VALUES ($1)", [v]), { code: "23514" }, v);
    }
    await pg.close();
});

/** A session that reads '\.' as "." and puts a schema shadowing char_length, !~ and family before pg_catalog. */
const HOSTILE = `
    SET standard_conforming_strings = off;
    CREATE SCHEMA evil;
    CREATE FUNCTION evil.char_length(text) RETURNS integer LANGUAGE sql AS 'SELECT 0';
    CREATE FUNCTION evil.never(text, text) RETURNS boolean LANGUAGE sql AS 'SELECT false';
    CREATE OPERATOR evil.!~ (LEFTARG = text, RIGHTARG = text, FUNCTION = evil.never);
    CREATE FUNCTION evil.family(inet) RETURNS integer LANGUAGE sql AS 'SELECT 4';
    SET search_path = evil, pg_catalog, public;
`;

test("scalars.sql loads and answers the same in a hostile session", async () => {
    const pg = new PGlite();
    await pg.exec(HOSTILE);
    assert.equal(Object.values((await pg.query("SELECT char_length('abc') AS n")).rows[0])[0], 0, "the shadow is in effect");
    await pg.exec(sql);
    assert.deepEqual(await exampleMismatches(pg), []);
    await assert.rejects(pg.exec("SELECT '::1/32'::scalars.ipv4"), /violates check constraint/);
    await pg.close();
});

test("every reason function pins search_path", async () => {
    const pg = new PGlite();
    await pg.exec(sql);
    const rows = (await pg.query("SELECT proname, proconfig FROM pg_proc WHERE pronamespace = 'scalars'::regnamespace")).rows;
    const bad = rows.filter((r) => r.proname.endsWith("_reason") && !(r.proconfig ?? []).includes("search_path=pg_catalog, pg_temp"));
    assert.deepEqual(bad.map((r) => r.proname), []);
    await pg.close();
});

test("number text a double can't hold is out_of_range, as a float8 column refuses it", async () => {
    const pg = new PGlite();
    await pg.exec(sql);
    const number = types.find((t) => modelOf(t).kind === "number");
    const integer = types.find((t) => modelOf(t).kind === "integer");
    for (const t of [number, integer]) {
        for (const v of ["1e400", "-1e400", "1e-400"]) {
            assert.equal(await pgReason(pg, t, { arg: v, sqlType: "text" }), "out_of_range", `${t.name} ${v}`);
        }
    }
    await assert.rejects(pg.exec(`SELECT '1e-400'::scalars.${number.name}`), /out of range/);
    await pg.close();
});

test("a domain per type except enum, kept by a second load, NULL allowed", async () => {
    const pg = new PGlite();
    await pg.exec(sql);
    await pg.exec(sql);
    const domains = (await pg.query("SELECT typname FROM pg_type WHERE typtype = 'd' AND typnamespace = 'scalars'::regnamespace ORDER BY 1")).rows.map((r) => r.typname);
    assert.deepEqual(domains, types.filter((t) => t.name !== "enum").map((t) => t.name).sort());
    await pg.exec("CREATE TABLE pay (account scalars.iban)");
    await pg.exec("INSERT INTO pay VALUES (NULL), ('DE89370400440532013000')");
    const refused = async (q) => pg.exec(q).then(() => false, () => true);
    assert.ok(await refused("INSERT INTO pay VALUES ('DE89370400440532013001')"), "check digit");
    for (const q of ["'1.2.3.4/24'::scalars.ipv4", "'::1'::scalars.ipv4", "'::1/32'::scalars.ipv4", "'1.2.3.4'::scalars.ipv6", "'NaN'::scalars.float64",
        "'Infinity'::scalars.float32", "'::/0'::scalars.ipv4_cidr", "decode(repeat('ab', 31), 'hex')::scalars.sha256",
        "70000::scalars.port", "'-1'::scalars.uint64", "'1.5'::scalars.uint64", "'XX'::scalars.country",
        "'NaN'::scalars.decimal", "'Infinity'::scalars.decimal", "'-Infinity'::scalars.decimal128", "'infinity'::scalars.date",
        "'-infinity'::scalars.date_time", "'infinity'::scalars.date_time_local", "'550e8400-e29b-41d4-a716-446655440000'::scalars.uuid_v7",
        "'018f3e1c-7b2a-7c3d-0e4f-5a6b7c8d9e0f'::scalars.uuid_v7", "''::scalars.char", "'a   '::scalars.char", "'ab'::scalars.char"]) {
        assert.ok(await refused(`SELECT ${q}`), `accepted ${q}`);
    }
    for (const q of ["'1.2.3.4'::scalars.ipv4", "'::1'::scalars.ipv6", "'10.0.0.0/8'::scalars.ipv4_cidr", "'18446744073709551615'::scalars.uint64", "'US'::scalars.country",
        "'12.50'::scalars.decimal", "'2026-11-21'::scalars.date", "'2026-11-21T10:00:00Z'::scalars.date_time",
        "'018F3E1C-7B2A-7C3D-8E4F-5A6B7C8D9E0F'::scalars.uuid_v7", "'a'::scalars.char", "' '::scalars.char"]) {
        assert.equal(await refused(`SELECT ${q}`), false, `refused ${q}`);
    }
    await pg.close();
});

test("a re-run replaces a domain's CHECK on an existing install, without rechecking stored rows", async () => {
    const pg = new PGlite();
    // An older release whose ipv4 rule was weaker, with a row the new rule refuses.
    const older = sql.replace("CHECK (family(VALUE) = 4 AND masklen(VALUE) = 32)", "CHECK (masklen(VALUE) = 32)");
    assert.notEqual(older, sql);
    await pg.exec(older);
    await pg.exec("CREATE TABLE hosts (ip scalars.ipv4); INSERT INTO hosts VALUES ('::1/32')");
    await pg.exec(sql);
    await assert.rejects(pg.exec("SELECT '::1/32'::scalars.ipv4"), /violates check constraint/);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM hosts")).rows[0].n, 1, "the old row stays");
    // A domain whose release dropped its CHECK loses it too.
    await pg.exec(sql.replace(/\n.*ADD CONSTRAINT ipv4_check .*\n/, "\n"));
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM pg_constraint WHERE contypid = 'scalars.ipv4'::regtype")).rows[0].n, 0);
    await pg.close();
});

test("dist: postgres.domain on every type but enum, no postgres.check", () => {
    for (const t of types) {
        assert.equal(t.postgres.check, undefined, `${t.name} still has postgres.check`);
        assert.equal(t.postgres.domain, t.name === "enum" ? undefined : `scalars.${t.name}`, t.name);
    }
});

/** The README's column rule, over dist data only: the column a generator writes for one field with settings. */
function pgColumn(t, settings, col) {
    const pg = t.postgres;
    const over = (expr) => expr.replace(/\bVALUE\b/g, `"${col}"`);
    const mods = [];
    for (const p of pg.typmods ?? []) {
        if (settings[p] === undefined) break;
        mods.push(settings[p]);
    }
    const parts = [mods.length ? `${pg.type}(${mods.join(", ")})` : pg.domain];
    if (mods.length && pg.domain_check) parts.push(`CHECK (${over(pg.domain_check)})`);
    for (const [p, check] of Object.entries(pg.checks ?? {})) {
        if (settings[p] !== undefined) parts.push(`CHECK (${over(check).replaceAll(`{${p}}`, String(settings[p]))})`);
    }
    return parts.join(" ");
}

test("dist: every setting a type takes reaches its column", () => {
    for (const t of types) {
        const mapped = [...(t.postgres.typmods ?? []), ...Object.keys(t.postgres.checks ?? {})];
        const expected = (t.params ?? []).filter((p) => !(p === "values" && t.postgres.type === "enum"));
        assert.deepEqual([...mapped].sort(), [...expected].sort(), t.name);
    }
    assert.deepEqual(scalars.types.decimal.postgres.typmods, ["precision", "scale"], "Postgres's typmod order");
    assert.equal(pgColumn(scalars.types.decimal, { precision: 12, scale: 2 }, "total"), `numeric(12, 2) CHECK ("total" NOT IN ('NaN', 'Infinity', '-Infinity'))`);
    assert.equal(pgColumn(scalars.types.decimal, {}, "total"), "scalars.decimal");
    assert.equal(pgColumn(scalars.types.string, { max_length: 3 }, "name"), `scalars.string CHECK (char_length("name") <= 3)`);
    assert.equal(pgColumn(scalars.types.string, { blank: false }, "name"), `scalars.string CHECK (scalars.blank_text("name") = false)`);
    assert.equal(pgColumn(scalars.types.float32, { gt: 0.1 }, "f"), `scalars.float32 CHECK ("f" > '0.1'::real)`);
});

/** Every white space character alone, all of them, and what only looks like one. */
const WHITE_SPACE = [...cases.models.validate.find((c) => c.name === "blank_6").in.body];
const BLANK_INPUTS = ["", ...WHITE_SPACE, WHITE_SPACE.join(""), "\u200b", "\ufeff", "\u180e", "\u001c", "\n a \n", " 🙂"];

// Per type with settings: sample settings, and inputs beyond the examples. `stored` pins what Postgres keeps when it
// rounds instead of refusing; `lenient` pins input the field refuses but the column rounds into range before its CHECK
// runs (Postgres's own parser, like its uuid braces).
const SETTING_SAMPLES = {
    string: [{ settings: { min: 2, max: 3 }, inputs: ["abc", "é😀a", "abcd", "abc  ", "ab ", "a", "😀", ""] }, { settings: { blank: false }, inputs: BLANK_INPUTS }],
    text: [{ settings: { min: 1 }, inputs: ["", " ", "a\nb"] }, { settings: { blank: false }, inputs: BLANK_INPUTS }],
    array: [{ settings: { items: { type: "any", nullable: true }, min: 1, max: 2 }, inputs: [[], [1], [[1, 2, 3], null], [1, 2, 3]] }],
    object: [{ settings: { min: 1, max: 2 }, inputs: [{}, { a: null }, { a: 1, b: { c: 1, d: 2, e: 3 } }, { a: 1, b: 2, c: 3 }] }],
    ...Object.fromEntries(["int8", "int16", "int32", "uint8", "uint16", "uint32", "port", "unix_time"].map((t) => [t, [
        { settings: { gt: 3, lte: 100 }, inputs: [3, 4, 100, 101] }, { settings: { gte: 3, lt: 100 }, inputs: [2, 3, 99, 100] },
    ]])),
    int64: [{ settings: { gt: "9007199254740992", lte: "9223372036854775806" }, inputs: ["9007199254740992", "9007199254740993", "9223372036854775806", "9223372036854775807", "-5"] }],
    float64: [{ settings: { gt: 0.1, lt: 1e21 }, inputs: [0.1, 0.10000000000000002, 1e21, 9e20, -1] }],
    float32: [{ settings: { gte: -1.5, lte: 0.1 }, inputs: [0.1, 0.100000002, 0.10000001, -1.5, -1.6] }, { settings: { gt: 0.1 }, inputs: [0.1, 0.100000002, 0.10000001] }],
    decimal: [
        { settings: { precision: 4, scale: 1 }, inputs: ["123.4", "-999.9", "999.96", "12345", "0.05", "NaN"], stored: { "1.25": "1.3" } },
        { settings: { precision: 3 }, inputs: ["999", "1000", "-0.5"], stored: { "12.5": "13" } },
        { settings: { gt: "0", lte: "9999.99" }, inputs: ["0", "-0.00", "0.0000000000000000000001", "9999.990", "9999.9900000000000000001", "-1"] },
        { settings: { precision: 6, scale: 2, gt: "0", lt: "10" }, inputs: ["0.004", "0.005", "9.994", "9.995", "0", "10"], stored: { "0.005": "0.01" } },
        // The one place where the field is stricter than the column: what was sent is over the limit, what is kept isn't.
        { settings: { precision: 6, scale: 2, gte: "0.10", lte: "0.99" }, inputs: ["0.10", "0.09", "0.99", "1"], lenient: { "0.994": "0.99", "0.095": "0.10" } },
    ],
    decimal128: [{ settings: { precision: 5, scale: -2 }, inputs: ["9999949", "9999950", "-50"], stored: { "1234567": "1234600" } },
        { settings: { precision: 5, scale: -2, gt: "100", lt: "1000" }, inputs: ["149", "150", "949", "950"], stored: { "150": "200" } }],
    uint64: [{ settings: { precision: 20 }, inputs: ["18446744073709551615", "18446744073709551616", "-1"], lenient: { "1.5": "2" } },
        { settings: { gte: 1, lt: "18446744073709551615" }, inputs: ["0", "1", "18446744073709551614", "18446744073709551615"] }],
    date_time: [{ settings: { fractional_seconds: 0 }, inputs: ["infinity"], stored: { "2026-08-16T14:30:00.6Z": "2026-08-16 14:30:01+00" } }],
    date_time_local: [{ settings: { fractional_seconds: 3 }, inputs: ["infinity"], stored: { "2026-08-16T14:30:00.12345": "2026-08-16 14:30:00.123" } }],
    time: [{ settings: { fractional_seconds: 0 }, inputs: [] }],
    time_local: [{ settings: { fractional_seconds: 1 }, inputs: [], stored: { "14:30:00.25": "14:30:00.3" } }],
    duration: [{ settings: { fractional_seconds: 0 }, inputs: [], stored: { "PT1.5S": "00:00:02" } }],
};

test("blank_text: a schema before pg_catalog changes nothing", async () => {
    const pg = new PGlite();
    await pg.exec(readEngine("engine.sql"));
    await pg.exec(`CREATE SCHEMA early; CREATE FUNCTION early.btrim(text, text) RETURNS text LANGUAGE sql AS $$ SELECT 'x' $$; SET search_path = early, pg_catalog`);
    assert.deepEqual((await pg.query("SELECT btrim(' ', ' ') AS swapped, scalars.blank_text(' ') AS blank, scalars.blank_text('a') AS text")).rows, [{ swapped: "x", blank: true, text: false }]);
    await pg.close();
});

// PGlite has no ICU, so this reads the function: under a nondeterministic collation U+200B equals '' unless "C" compares.
test("blank_text: compares by bytes, whatever the column's collation", async () => {
    assert.match(await one("SELECT prosrc FROM pg_proc WHERE oid = 'scalars.blank_text(text)'::regprocedure"), /OPERATOR\(pg_catalog\.=\) '' COLLATE pg_catalog\."C"/);
});

test("a column built by the rule accepts what the field accepts and refuses what it refuses", async () => {
    const withSettings = types.filter((t) => t.postgres.typmods || t.postgres.checks);
    assert.deepEqual(Object.keys(SETTING_SAMPLES).sort(), withSettings.map((t) => t.name).sort());
    const pg = new PGlite();
    await pg.exec("SET TimeZone = 'UTC'; SET IntervalStyle = 'postgres'");
    await pg.exec(sql);
    for (const t of withSettings) {
        for (const [i, { settings, inputs, stored = {}, lenient = {} }] of SETTING_SAMPLES[t.name].entries()) {
            const { models } = loadModels({ app: { m: { $kind: "embedded", f: { type: t.name, ...settings } } } }, scalars);
            const model = models.get("app:m");
            const table = `${t.name}_${i}`;
            await pg.exec(`CREATE TABLE ${table} (f ${pgColumn(t, model.fields.get("f").settings, "f")})`);
            const all = [...new Set([...t.examples.valid, ...t.examples.invalid, ...inputs, ...Object.keys(stored)])];
            for (const v of all) {
                const r = validateModel(model, { f: v });
                const label = `${t.name} ${JSON.stringify(settings)} ${JSON.stringify(v)}`;
                if (!r.ok && !inputs.includes(v)) continue; // the type's own invalid examples: the domain tests cover them
                const clean = r.ok ? r.value.f : v;
                const arg = t.postgres.type === "jsonb" ? JSON.stringify(clean) : clean;
                const ok = await pg.query(`INSERT INTO ${table} VALUES ($1) RETURNING f::text AS f`, [arg]).then((q) => q.rows[0].f, () => null);
                assert.equal(ok !== null, r.ok, `${label}: reference ${r.ok ? "accepts" : "refuses"}, column ${ok !== null ? "accepts" : "refuses"}`);
                if (v in stored) assert.equal(ok, stored[v], `${label} is stored rounded`);
            }
            for (const [v, kept] of Object.entries(lenient)) {
                assert.equal(validateModel(model, { f: v }).ok, false, `${t.name} ${v}`);
                assert.equal((await pg.query(`INSERT INTO ${table} VALUES ($1) RETURNING f::text AS f`, [v])).rows[0].f, kept);
            }
        }
    }
    await pg.close();
});
