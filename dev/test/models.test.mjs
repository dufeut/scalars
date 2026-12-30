// The reference models loader passes the shared load cases every language runner checks (dev/langs/cases.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../build.mjs";
import { ID_FIELD, ID_TYPE, KINDS, NAME, REF, compareNumbers, compareText, fieldsOf, fitsNumeric, isValidModel, loadModels, nextUnit, patchModel, problem, sortProblems, toUnits, validateModel } from "../lib/models.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { scalars } = build(root);
const cases = JSON.parse(fs.readFileSync(path.join(root, "dev/langs/cases.json"), "utf8"));
const caseNamed = (name) => cases.models.load.find((c) => c.name === name);

test("load cases", async (t) => {
    for (const c of cases.models.load) {
        await t.test(c.name, () => {
            const r = loadModels(c.data, scalars);
            assert.equal(r.ok, c.ok, JSON.stringify(r.problems ?? r.models?.all));
            if (c.ok) assert.deepEqual(r.models.all, c.all);
            if (c.kinds) assert.deepEqual(Object.fromEntries(r.models.all.map((name) => [name, r.models.get(name).kind])), c.kinds);
            else assert.deepEqual(r.problems, c.problems);
        });
    }
});

test("load case names are unique", () => {
    const names = cases.models.load.map((c) => c.name);
    assert.deepEqual(names, [...new Set(names)]);
});

test("fields of the load cases", async (t) => {
    const withFields = cases.models.load.filter((c) => c.fields);
    assert.ok(withFields.length >= 1);
    for (const c of withFields) {
        await t.test(c.name, () => {
            const { models } = loadModels(c.data, scalars);
            assert.deepEqual(Object.keys(c.fields).sort(compareText), c.all);
            for (const name of c.all) {
                const got = fieldsOf(models.get(name));
                assert.deepEqual(got, c.fields[name]);
                assert.deepEqual(Object.keys(got), Object.keys(got).sort(compareText));
            }
        });
    }
});

test("fields are fresh data, however deep", () => {
    const { models } = loadModels(caseNamed("fields_every_shape").data, scalars);
    const order = models.get("app:order");
    fieldsOf(order).status.settings.values.push("void");
    assert.deepEqual(fieldsOf(order).status.settings.values, ["draft", "paid"]);
    const deep = loadModels(caseNamed("items_depth_64_ok").data, scalars).models;
    let levels = 0;
    for (const name of deep.all) {
        for (const field of Object.values(fieldsOf(deep.get(name)))) {
            let n = 0;
            for (let f = field; f; f = f.items) n++;
            levels = Math.max(levels, n);
        }
    }
    assert.ok(levels >= 60, `only ${levels} levels came back`);
});

test("get takes the exact full name only", () => {
    const { models } = loadModels(caseNamed("ok_spec_example").data, scalars);
    assert.ok(models.get("shop:order"));
    assert.equal(models.get("shop:order").name, "shop:order");
    assert.equal(models.get("order"), null);
    assert.equal(models.get("shop:Order"), null);
    assert.equal(models.get("constructor"), null);
});

test("fields resolve where they are written", () => {
    const { models } = loadModels(caseNamed("ok_spec_example").data, scalars);
    const order = models.get("shop:order").fields;
    assert.deepEqual(order.get("bill_to"), { kind: "model", model: "billing:address", nullable: false });
    assert.deepEqual(order.get("items"), { kind: "array", items: { kind: "model", model: "shop:line_item", nullable: false }, settings: {}, nullable: false });
    assert.deepEqual(order.get("status"), { kind: "type", type: "enum", settings: { values: ["draft", "sent", "paid"] }, nullable: false });
    const copied = loadModels(caseNamed("copied_ref_home_domain").data, scalars).models;
    assert.deepEqual(copied.get("shop:order").fields.get("x"), { kind: "model", model: "billing:address", nullable: false });
    const over = loadModels(caseNamed("override_setting").data, scalars).models;
    assert.deepEqual(over.get("shop:order").fields.get("n"), { kind: "type", type: "text", settings: {}, nullable: false });
    assert.equal(over.get("billing:invoice").fields.get("note").nullable, true);
});

test("links and ids resolve to their shapes", () => {
    const { models } = loadModels(caseNamed("ok_links").data, scalars);
    const order = models.get("shop:order").fields;
    assert.deepEqual([...order.keys()], ["id", "customer", "ship_to", "items", "tags"]);
    assert.deepEqual(order.get(ID_FIELD), { kind: "type", type: ID_TYPE, settings: {}, nullable: true });
    assert.deepEqual(order.get("customer"), { kind: "link", to: "auth:user", many: false, one: false, nullable: false });
    assert.equal(order.get("tags").many, true);
    assert.equal(order.get("tags").to, "shop:tag");
    assert.equal(models.get("auth:profile").fields.get("user").one, true);
    assert.equal(models.get("shop:address").fields.has(ID_FIELD), false);
});

test("a copied link keeps its home-domain target", () => {
    const r = loadModels({ a: { user: {}, o: { l: { type: "link", to: "user" } } }, b: { user: {}, p: { m: "a:o.l" } } }, scalars);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.models.get("b:p").fields.get("m").to, "a:user");
});

test("a 50,000-id many list validates in linear time", () => {
    const m = loadModels(caseNamed("ok_links").data, scalars).models.get("shop:order");
    const best = (n) => {
        const payload = HOSTILE.wide_many(n);
        let ms = Infinity;
        for (let i = 0; i < 3; i++) {
            const start = performance.now();
            assert.equal(validateModel(m, payload).ok, true);
            ms = Math.min(ms, performance.now() - start);
        }
        return ms;
    };
    const small = best(50000);
    const large = best(100000);
    assert.ok(large < 3 * small, `50,000 ids: ${small.toFixed(1)} ms, 100,000: ${large.toFixed(1)} ms`);
});

test("a 5,000-long field-reference chain loads without recursion", () => {
    const user = {};
    for (let i = 0; i < 5000; i++) user[`f${i}`] = `user.f${i + 1}`;
    user.f5000 = "string";
    const r = loadModels({ app: { user } }, scalars);
    assert.equal(r.ok, true);
    assert.equal(r.models.get("app:user").fields.get("f0").type, "string");
});

test("a 20,000-deep items chain is refused at each field holding it, and a problem at its bottom has the full pointer", () => {
    const nest = (leaf) => { let def = leaf; for (let i = 0; i < 20000; i++) def = { type: "array", items: def }; return def; };
    const r = loadModels({ app: { a: { x: nest("string"), y: "a.x" } } }, scalars);
    assert.deepEqual(r.problems.map((p) => [p.pointer, p.code]), [["/app/a/x", "too_deep"], ["/app/a/y", "too_deep"]]);
    const bad = loadModels({ app: { a: { x: nest("nope") } } }, scalars);
    assert.deepEqual(bad.problems.map((p) => p.pointer), ["/app/a/x" + "/items".repeat(20000)]);
});

test("a 5,000-long model chain is refused once, at the outermost model", () => {
    const app = {};
    for (let i = 0; i < 5000; i++) app[`m${i}`] = { $kind: "embedded", n: `m${i + 1}` };
    app.m5000 = { $kind: "embedded", n: "string" };
    const r = loadModels({ app }, scalars);
    assert.deepEqual(r.problems.map((p) => p.pointer), ["/app/m0/n"]);
});

test("problem renders the pointer and the message", () => {
    const p = problem(["a/b~c", 2], "alias", { canonical: "decimal" }, scalars.$meta);
    assert.deepEqual(p, { pointer: "/a~1b~0c/2", code: "alias", params: { canonical: "decimal" }, message: 'This is an alias; write "decimal".' });
    assert.equal(problem([], "not_object", {}, scalars.$meta).pointer, "");
    assert.equal(problem(["x"], "not_allowed", { values: ["a", "b"] }, scalars.$meta).message, "Must be one of: a, b.");
    assert.equal(problem(["x"], "too_long", { max: 10 }, scalars.$meta).message, "At most 10 characters.");
});

test("problem takes the message for a code without a template, and only then", () => {
    const p = problem(["n"], "pattern", { type: "int32" }, scalars.$meta, "Use a whole number.");
    assert.deepEqual(p, { pointer: "/n", code: "pattern", params: { type: "int32" }, message: "Use a whole number." });
    assert.throws(() => problem(["n"], "pattern", { type: "int32" }, scalars.$meta), /needs a message/);
    assert.equal(problem(["n"], "required", {}, scalars.$meta, "ignored").message, "Required.");
    assert.throws(() => problem(["n"], "too_long", {}, scalars.$meta), /needs param "max"/);
});

test("sortProblems refuses problems not built with problem()", () => {
    const fake = { pointer: "/a", code: "required", params: {}, message: "Required." };
    assert.throws(() => sortProblems([fake, problem(["b"], "required", {}, scalars.$meta)]), /problem\(\)/);
});

test("sortProblems orders by decoded segments", () => {
    const at = (...segments) => problem(segments, "required", {}, scalars.$meta);
    const sorted = sortProblems([
        at("😀"), at("￿"), at("a", 10), at("a", 9), at("a"), at("b~"), at("b/"), at("10"), at("9"),
    ]).map((p) => p.pointer);
    assert.deepEqual(sorted, ["/10", "/9", "/a", "/a/9", "/a/10", "/b~1", "/b~0", "/￿", "/😀"]);
});

const modelOfCase = (c) => {
    const r = loadModels(caseNamed(c.load).data, scalars);
    assert.equal(r.ok, true, `${c.name}: load case "${c.load}" must load`);
    const m = r.models.get(c.model);
    assert.ok(m, `${c.name}: no model "${c.model}"`);
    return m;
};

test("validate cases", async (t) => {
    for (const c of cases.models.validate) {
        await t.test(c.name, () => {
            const m = modelOfCase(c);
            // A case marked patch checks patchModel, which has no is_valid.
            const r = (c.patch ? patchModel : validateModel)(m, c.in);
            assert.equal(r.ok, c.ok, JSON.stringify(r.problems ?? r.value));
            if (c.ok) assert.deepEqual(r.value, c.out);
            else assert.deepEqual(r.problems, c.problems);
            if (!c.patch) assert.equal(isValidModel(m, c.in), c.ok, "is_valid agrees with ok");
        });
    }
});

test("no problem has code invalid: a field failing its type reports the reason", () => {
    for (const c of cases.models.validate) {
        const r = (c.patch ? patchModel : validateModel)(modelOfCase(c), c.in);
        for (const p of r.problems ?? []) assert.notEqual(p.code, "invalid", `${c.name} ${p.pointer}`);
    }
});

test("validate case names are unique", () => {
    const names = cases.models.validate.map((c) => c.name);
    assert.deepEqual(names, [...new Set(names)]);
});

test("a payload __proto__ key never reaches the output, and a field named constructor is an own key", () => {
    const m = modelOfCase({ name: "proto", load: "proto_model", model: "app:p" });
    const r = validateModel(m, JSON.parse('{"constructor":"a"}'));
    assert.equal(Object.getPrototypeOf(r.value), Object.prototype);
    assert.ok(Object.hasOwn(r.value, "constructor"));
    const bad = validateModel(m, JSON.parse('{"constructor":"a","__proto__":{"polluted":true}}'));
    assert.deepEqual(bad.problems.map((p) => p.pointer), ["/__proto__"]);
    assert.equal({}.polluted, undefined);
});

test("loaded settings don't alias the caller's data", () => {
    const data = { app: { a: { s: { type: "enum", values: ["x", "y"] } } } };
    const { models } = loadModels(data, scalars);
    data.app.a.s.values.push("z");
    data.app.a.s.values[0] = "w";
    const m = models.get("app:a");
    assert.deepEqual(m.fields.get("s").settings.values, ["x", "y"]);
    assert.equal(validateModel(m, { s: "x" }).ok, true);
    assert.equal(validateModel(m, { s: "z" }).ok, false);
});

/** The hostile model payloads, built as every runner builds them from a case's kind and count. */
const ADDRESS = { street: "a", country: "US" };
const HOSTILE = {
    wide_list: (n) => ({ bill_to: ADDRESS, items: Array.from({ length: n }, () => ({ sku: "0614141000036", qty: 1 })), status: "draft" }),
    many_unknown: (n) => { const p = { ...ADDRESS }; for (let i = 0; i < n; i++) p[`k${i}`] = 1; return p; },
    long_decimal: (n) => ({ to: ADDRESS, status: "draft", total: "1" + "0".repeat(n) }),
    ref_chain: (n) => { const p = {}; for (let i = 0; i < n; i++) p[`f${i}`] = "a"; return p; },
    wide_many: (n) => ({
        customer: "018f4b2c-9c1e-7a3b-8f2d-1a2b3c4d5e6f",
        ship_to: ADDRESS,
        items: [],
        tags: Array.from({ length: n }, (_, i) => "018f4b2c-9c1e-7a3b-8f2d-" + i.toString(16).padStart(12, "0")),
    }),
};
/** Hostile kinds without a load case build their models file from the count. */
const HOSTILE_MODELS = {
    ref_chain: (n) => { const c = {}; for (let i = 0; i < n - 1; i++) c[`f${i}`] = `c.f${i + 1}`; c[`f${n - 1}`] = "string"; return { app: { c } }; },
};

test("hostile model cases", async (t) => {
    assert.deepEqual(cases.models.hostile.map((c) => c.kind).sort(), Object.keys(HOSTILE).sort());
    for (const c of cases.models.hostile) {
        await t.test(c.kind, () => {
            const data = c.load ? caseNamed(c.load).data : HOSTILE_MODELS[c.kind](c.count);
            const payload = HOSTILE[c.kind](c.count);
            const start = performance.now(); // load and validate
            const loaded = loadModels(data, scalars);
            assert.equal(loaded.ok, true);
            const r = validateModel(loaded.models.get(c.model), payload);
            const ms = performance.now() - start;
            assert.equal(r.ok, c.ok, c.kind);
            if (!c.ok) {
                assert.equal(r.problems.length, c.problem_count);
                assert.deepEqual([r.problems[0].code, r.problems[0].pointer], [c.code, c.pointer]);
            }
            assert.ok(ms < 2000, `${c.kind} took ${Math.round(ms)} ms`);
        });
    }
});

/** numeric(p, s) by exact arithmetic: round half away from zero to s digits, then |R| < 10^p. */
function fitsByBigInt(text, p, s) {
    const neg = text[0] === "-";
    const [i, f = ""] = (neg ? text.slice(1) : text).split(".");
    let digits = BigInt(i + f); // value = digits / 10^f.length
    const shift = s - f.length; // R = round(digits * 10^shift)
    let r;
    if (shift >= 0) r = digits * 10n ** BigInt(shift);
    else {
        const d = 10n ** BigInt(-shift);
        r = digits / d;
        if ((digits % d) * 2n >= d) r += 1n;
    }
    return r < 10n ** BigInt(p);
}

test("fitsNumeric agrees with exact arithmetic", () => {
    let seed = 7;
    const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const pick = "0000059999123456789";
    for (let k = 0; k < 20000; k++) {
        let t = rand(3) === 0 ? "-" : "";
        const il = 1 + rand(6);
        for (let i = 0; i < il; i++) t += pick[rand(pick.length)];
        if (rand(2)) { t += "."; const fl = 1 + rand(6); for (let i = 0; i < fl; i++) t += pick[rand(pick.length)]; }
        const p = 1 + rand(6);
        const s = rand(13) - 6;
        assert.equal(fitsNumeric(t, p, s), fitsByBigInt(t, p, s), `${t} numeric(${p}, ${s})`);
    }
});

test("compareNumbers, toUnits and nextUnit agree with exact arithmetic", () => {
    let seed = 11;
    const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 1024) % n; };
    const digits = (n) => Array.from({ length: n }, () => "00099123456789"[rand(14)]).join("");
    const number = () => (rand(3) ? "" : "-") + digits(1 + rand(4)) + (rand(2) ? "." + digits(1 + rand(4)) : "");
    const exact = (t) => { const [i, f = ""] = t.replace("-", "").split("."); return (t[0] === "-" ? -1n : 1n) * BigInt((i + f).padEnd(i.length + 6, "0")); }; // in units of 10^-6
    for (let k = 0; k < 20000; k++) {
        const [a, b] = [number(), number()];
        assert.equal(compareNumbers(a, b), exact(a) < exact(b) ? -1 : exact(a) > exact(b) ? 1 : 0, `${a} ${b}`);
        const s = rand(9) - 3;
        const unit = 10n ** BigInt(6 - s);
        const size = exact(a) < 0n ? -exact(a) : exact(a);
        const r = (exact(a) < 0n ? -1n : 1n) * ((size * 2n + unit) / (unit * 2n));
        assert.equal(toUnits(a, s), String(r), `${a} to scale ${s}`);
        for (const up of [true, false]) assert.equal(nextUnit(String(r), up), String(r + (up ? 1n : -1n)), `after ${r}, ${up}`);
    }
});

// The JSON Schema for models files checks shape and names only: what a type takes is the loader's job.
const modelsSchema = JSON.parse(fs.readFileSync(path.join(root, "schema/models.schema.json"), "utf8"));
const validateFile = async () => {
    const { default: Ajv2020 } = await import("ajv/dist/2020.js");
    return new Ajv2020({ allErrors: true, strict: true, validateFormats: false }).compile(modelsSchema);
};

test("schema accepts every loadable shared case", async () => {
    const validate = await validateFile();
    for (const c of cases.models.load.filter((x) => x.ok)) assert.ok(validate(c.data), `${c.name}: ${JSON.stringify(validate.errors?.slice(0, 3))}`);
});

test("schema refuses bad names and unknown settings", async () => {
    const validate = await validateFile();
    for (const name of ["bad_domain_name", "dollar_key", "bad_field_name"]) assert.ok(!validate(caseNamed(name).data), name);
    assert.ok(!validate({ app: { user: { x: { type: "string", lenght: 3 } } } }), "a setting no type has");
    assert.ok(!validate({ app: { user: { x: { type: "string", $note: 1 } } } }), "a $ key in a field");
    assert.ok(!validate({ app: { user: { x: { max: 3 } } } }), "no type");
    assert.ok(!validate({ app: { user: { x: { type: "string", max: "3" } } } }), "a mistyped setting");
    assert.ok(!validate({ app: { user: { x: { type: "array", items: { type: "string", nullable: 1 } } } } }), "a nested bad setting");
    assert.ok(!validate({ app: { user: { x: "Not a ref" } } }), "a bad reference");
    assert.ok(!validate({ app: { "user-1": {} } }), "a bad model name");
    for (const kind of KINDS) assert.ok(validate({ app: { user: { $kind: kind } } }), kind);
    for (const kind of ["view", true, null]) assert.ok(!validate({ app: { user: { $kind: kind } } }), `no $kind ${kind}`);
    for (const db of [5, null, { unique: [["a"]] }]) assert.ok(validate({ $db: db, app: { user: { $db: db, x: { type: "string", $db: db } } } }), "$db holds anything");
    assert.ok(!validate({ app: { user: { x: { type: "array", items: { type: "string", $db: {} } } } } }), "no $db under items");
    assert.ok(!validate({ app: { $db: {} } }), "no $db in a domain");
    assert.ok(!validate({ app: { user: { $note: 1 } } }), "no other $ key in a model");
    assert.ok(validate({ $schema: "../schema/models.schema.json", app: { user: { x: "billing:invoice.total" } } }));
});

test("schema setting keys are the $meta.params keys plus items, to, many and one", () => {
    const keys = Object.keys(modelsSchema.$defs.settings.properties).filter((k) => k !== "type");
    assert.deepEqual([...keys].sort(), [...new Set(Object.entries(scalars.$meta.params).map(([name, p]) => p.written ?? name)), "items", "to", "many", "one"].sort());
    assert.equal(new RegExp(modelsSchema.$defs.name.pattern).source, NAME.source);
    assert.equal(new RegExp(modelsSchema.$defs.reference.pattern).source, REF.source);
});

test("schema settings have the $meta.params kinds and limits", () => {
    const props = modelsSchema.$defs.settings.properties;
    for (const [name, p] of Object.entries(scalars.$meta.params)) {
        const s = props[p.written ?? name];
        if (p.type === "value") { assert.equal(s.$ref, "#/$defs/limit", name); continue; }
        assert.equal(s.type, p.type, `${name}.type`);
        for (const k of ["minimum", "maximum", "minItems", "const"]) assert.equal(s[k], p[k], `${name}.${k}`);
        if (p.type === "array") {
            assert.equal(s.uniqueItems, true, `${name}: entries are unique`);
            assert.equal(s.items.type, "string", `${name}: entries are strings`);
        }
        // maxLength counts code points, at most one per byte, so it may be no tighter than the byte limit.
        if (p.maxItemBytes !== undefined) assert.equal(s.items.maxLength, p.maxItemBytes, `${name}: maxLength bounds maxItemBytes`);
    }
});

test("schema refuses out-of-range settings and bad values entries", async () => {
    const validate = await validateFile();
    const field = (settings) => ({ app: { user: { x: { type: "string", ...settings } } } });
    for (const [setting, p] of Object.entries(scalars.$meta.params)) {
        const name = p.written ?? setting;
        if (p.type === "value") for (const v of [true, null, [1], {}]) assert.ok(!validate(field({ [name]: v })), `${name} ${JSON.stringify(v)}`);
        if (p.minimum !== undefined) assert.ok(!validate(field({ [name]: p.minimum - 1 })), `${name} below minimum`);
        if (p.maximum !== undefined) assert.ok(!validate(field({ [name]: p.maximum + 1 })), `${name} above maximum`);
        if (p.type === "integer") assert.ok(!validate(field({ [name]: 1.5 })), `${name} not an integer`);
    }
    assert.ok(validate(field({ blank: false })), "blank: false");
    for (const v of [true, 0, null, "false"]) assert.ok(!validate(field({ blank: v })), `blank ${JSON.stringify(v)}`);
    assert.ok(!validate(field({ values: [] })), "no values");
    assert.ok(!validate(caseNamed("enum_dup_value").data), "a duplicate value");
    assert.ok(!validate(caseNamed("enum_non_string_value").data), "a non-string value");
    assert.ok(!validate(field({ values: ["a".repeat(64)] })), "a value over 63 characters");
});

test("maxItemBytes is the Postgres enum label limit", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite();
    const most = scalars.$meta.params.values.maxItemBytes;
    const label = (bytes) => "é".repeat(Math.floor(bytes / 2)) + "a".repeat(bytes % 2); // 2-byte characters
    await db.exec(`CREATE TYPE fits AS ENUM ('${label(most)}')`);
    await assert.rejects(db.exec(`CREATE TYPE too_long AS ENUM ('${label(most + 1)}')`), /invalid enum label/);
    await db.close();
});
