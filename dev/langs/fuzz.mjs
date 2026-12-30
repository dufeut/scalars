// Dev-only: a random differential test of models. Generates models files and payloads from a seed, takes the
// expected answers from the reference (dev/lib/models.mjs), and runs every language runner on them.
// Run: npm run fuzz:models [-- seed [count]]   (count = models files; each loaded one gets several payloads)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DB_KEY, ID_FIELD, KINDS, KIND_KEY, LINK_KEYWORD, compareNumbers, fieldsOf, loadModels, patchModel, validateModel } from "../lib/models.mjs";
import { CASES, DIST, runAll } from "./runners.mjs";

const seed = Number(process.argv[2] ?? Date.now() % 2 ** 32) >>> 0;
const count = Number(process.argv[3] ?? 200);
const scalars = JSON.parse(fs.readFileSync(DIST, "utf8"));
const { types } = scalars;

/** mulberry32: a small seeded PRNG, so a failing seed can be rerun. */
let state = seed;
function random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}
const int = (lo, hi) => lo + Math.floor(random() * (hi - lo + 1));
const pick = (list) => list[Math.floor(random() * list.length)];
const chance = (p) => random() < p;

// Known non-bugs kept out: lone surrogates (the Go and Rust runners can't carry them), and integral numbers for
// float fields (Python prints 3.0 for 3; the values agree).
const isFloat = (t) => t.primitive === "float64";
const usable = (t, v) => (typeof v !== "string" || v.isWellFormed()) && !(isFloat(t) && Number.isInteger(v));
const examples = (t, kind) => (t.examples?.[kind] ?? []).filter((v) => usable(t, v));
const typeNames = Object.keys(types);
const aliasOf = new Map(Object.entries(types).flatMap(([n, t]) => (t.aliases ?? []).map((a) => [a, n])));
const typeOf = (word) => types[word] ?? types[aliasOf.get(word)];
const NAMES = ["name", "note", "total", "status", "tags", "owner", "items", "created", "code", "a", "b"];
const ENUM_POOL = ["draft", "sent", "paid", "", "Ünïcode", "a b", "x", "🙂"];

/** Settings for a field object of type `t`, within range. */
function settings(t) {
    const out = {};
    for (const p of t.params ?? []) {
        if (!chance(p === "values" ? 0.95 : 0.6)) continue;
        if (p === "values") out.values = [...new Set(Array.from({ length: int(1, 4) }, () => pick(ENUM_POOL)))];
        if (p === "fractional_seconds") out.fractional_seconds = int(0, 6);
        if (p === "precision") out.precision = int(1, 20);
        if (p === "scale" && out.precision !== undefined) out.scale = int(-2, out.precision);
    }
    return { ...out, ...limits(t, out) };
}

const isNumber = (t) => (t.params ?? []).includes("gt");
const isTextNumber = (t) => isNumber(t) && t.schema.type === "string";

/** A number of type `t` for a limit, often small, sometimes at an end of the type; on the scale's steps, mostly. */
function number(t, { scale = 0, precision } = {}) {
    if (isFloat(t) || t.schema.type === "number") return pick([0.1, -0.1, 0.30000000000000004, 1.5, -2.5, 3, 1e21, 1e-7, 123456.789, 16777217, 0, 2 ** 53, -(2 ** 60), 12345678901234567000]);
    const least = t.schema.minimum ?? (t.name === "uint64" ? 0 : -Infinity);
    const small = Math.max(int(-12, 12), least);
    if (!isTextNumber(t)) return chance(0.1) ? pick([t.schema.minimum, t.schema.maximum]) : small;
    if (t.schema.pattern.includes("\\.")) {
        if (precision !== undefined && chance(0.9)) return scale > 0 ? (small / 10 ** Math.min(scale, 6)).toFixed(scale) : small === 0 ? "0" : small + "0".repeat(-scale);
        return pick([String(small), `${small}.${int(0, 99)}`, `0.${int(0, 999)}0`, "-0.5", "0.000", small]);
    }
    if (precision !== undefined && scale < 0) return small === 0 ? "0" : small + "0".repeat(-scale);
    return chance(0.2) ? pick(["9007199254740993", "9223372036854775807", "18446744073709551615", "007"]) : pick([small, String(small)]);
}

/** Limits as a file writes them, mostly ones that load: the lower one below the upper one. */
function limits(t, settings) {
    const params = t.params ?? [];
    const out = {};
    if (params.includes("blank") && chance(0.3)) out.blank = false;
    if (params.some((p) => p.startsWith("max_"))) {
        if (chance(0.4)) out.max = int(1, 8);
        if (chance(0.4)) out.min = chance(0.9) ? int(1, out.max ?? 3) : int(1, 9);
    }
    if (!isNumber(t)) return out;
    let [low, high] = [number(t, settings), number(t, settings)];
    const above = isTextNumber(t) ? compareNumbers(String(low), String(high)) > 0 : low > high;
    if (above && chance(0.95)) [low, high] = [high, low];
    if (chance(0.35)) out[pick(["gt", "gte"])] = low;
    if (chance(0.35)) out[pick(["lt", "lte"])] = high;
    return out;
}

/** A value at a limit of `written`, or just beside it. */
function nearLimit(t, written) {
    const limit = pick(["gt", "gte", "lt", "lte"].filter((k) => k in written).map((k) => written[k]));
    if (t.schema.type === "integer") return limit + int(-1, 1);
    if (t.schema.type === "number") {
        const v = pick([limit, limit * (1 + 2 ** -30), limit * (1 - 2 ** -30), limit + 0.5, -limit]);
        // Python returns a whole float as 3.0, which the cases can't write: none below 2^53, where JSON has whole numbers.
        const moved = Number.isInteger(v) ? v + 0.25 : v;
        return Number.isSafeInteger(moved) ? 0.25 : moved;
    }
    const text = String(limit);
    if (!t.schema.pattern.includes("\\.")) return pick([text, "0" + text, String(BigInt(text) + BigInt(int(-1, 1)))].filter((v) => new RegExp(t.schema.pattern).test(v)).concat(text));
    const pointed = text.includes(".") ? text : text + ".0";
    return pick([text, pointed + "0", pointed + "1", pointed + "4", pointed + "5", pointed.slice(0, -1) + int(0, 9), text.startsWith("-") ? text.slice(1) : "-" + text]);
}

/** A model reference written in `domain`: the bare name when it's at home, sometimes. */
const refTo = (domain, [d, m]) => (d === domain && chance(0.5) ? m : `${d}:${m}`);
/** A model's fields as written, without its `$` keys. */
const ownKeys = (fields) => Object.keys(fields).filter((k) => !k.startsWith("$"));
const kindOf = (fields) => fields[KIND_KEY] ?? "table";
/** What DB_KEY may hold: anything, since no engine reads it. */
const dbSettings = () => pick([{}, { unique: [["a", "b"]] }, { type: "nope", length: 0, $kind: "x" }, [], "x", 5, true, null]);

/**
 * One written field: a type name, a model name, a field reference, a link, or an object with settings. References
 * point at models written earlier (`done`, [domain, model, fields, kind]), so a file without a deliberate mistake
 * has no cycle; only what `self` (the model being written, [domain, model, kind]) may use is embedded or copied. A
 * link (never under `items`) points at any table, `self` included: links are no edges, so they can't make a cycle.
 */
function field(done, domain, self, depth = 0) {
    if (depth === 0 && chance(0.15)) {
        const tables = done.filter((x) => x[3] === "table").concat(self[2] === "table" ? [self] : []);
        if (tables.length) {
            const f = { type: LINK_KEYWORD, to: refTo(domain, pick(tables)) };
            if (chance(0.25)) f.many = true;
            else if (chance(0.2)) f.one = true;
            if (chance(0.2)) f.nullable = true;
            if (chance(0.1)) f[DB_KEY] = dbSettings();
            return f;
        }
    }
    const r = random();
    const usable = done.filter((x) => x[3] !== "virtual" || self[2] === "virtual");
    const inner = usable.filter((x) => x[3] !== "table");
    if (r < 0.3) return pick(typeNames);
    if (r < 0.42 && inner.length) return refTo(domain, pick(inner));
    if (r < 0.5 && usable.length) {
        const [d, m, fields] = pick(usable);
        const name = pick(Object.keys(fields));
        const source = fields[name];
        const t = types[typeof source === "string" ? source : source.type];
        // Sometimes with limits of its own, which replace some of those it copies.
        if (t && chance(0.5)) return { type: `${d}:${m}.${name}`, ...limits(t, typeof source === "string" ? {} : source) };
        return `${d}:${m}.${name}`;
    }
    const type = chance(0.15) && depth < 2 ? "array" : pick(typeNames);
    const f = { type, ...settings(types[type]) };
    if (type === "array") f.items = field(done, domain, self, depth + 1);
    if (chance(0.25)) f.nullable = true;
    if (depth === 0 && chance(0.1)) f[DB_KEY] = dbSettings();
    return f;
}

/** A deliberate mistake, written into `data`. */
function mistake(data, file) {
    const [d, m] = pick(file.names);
    const fields = data[d][m];
    const key = pick(ownKeys(fields));
    const kinds = (...wanted) => file.names.filter(([d2, m2]) => wanted.includes(kindOf(data[d2][m2])));
    switch (int(0, 23)) {
        case 12: { const t = kinds("table"); fields[key] = t.length ? refTo(d, pick(t)) : "no_such_model"; break; } // embeds a table
        case 13: { const v = kinds("embedded", "virtual"); fields[key] = { type: LINK_KEYWORD, to: v.length ? refTo(d, pick(v)) : "email" }; break; } // links to no table
        case 16: fields[KIND_KEY] = pick(["view", "Table", "", true, null, []]); break;
        case 17: fields.$note = pick([true, "string"]); break;
        case 18: case 19: { // maybe a stored model using a virtual one: embedded, copied, or under `items`
            const v = kinds("virtual");
            if (!v.length) break;
            const [d2, m2] = pick(v);
            const used = pick([`${d2}:${m2}`, `${d2}:${m2}.${pick(ownKeys(data[d2][m2]))}`]);
            fields[key] = pick([used, { type: used, nullable: true }, { type: "array", items: used }]);
            break;
        }
        case 20: fields[key] = { type: "array", items: { type: "string", [DB_KEY]: dbSettings() } }; break;
        case 14: fields[key] = { type: LINK_KEYWORD, to: refTo(d, pick(file.names)), many: true, one: true }; break;
        case 15: fields[ID_FIELD] = "string"; break;
        case 10: fields[key] = pick([...aliasOf.keys()]); break;
        case 11: { const [d2, m2] = pick(file.names); fields[key] = `${d2}:${m2}`; data[d2][m2].zz_back = `${d}:${m}`; break; }
        case 0: data.Bad_Domain = { m: { a: "text" } }; break;
        case 1: data[d]["9model"] = { a: "text" }; break;
        case 2: fields[key] = "no_such_type"; break;
        case 3: fields[key] = m; fields.zz_self = `${d}:${m}`; break; // a model that holds itself
        case 4: fields[key] = { type: "string", max: pick([0, -1, 10485761, 1.5]) }; break;
        case 5: fields[key] = { type: pick(["string", "array"]), items: "string", min: pick(["5", true, null, [], {}]) }; break;
        case 6: fields[key] = { type: "enum", values: ["ok", "x".repeat(64)] }; break;
        case 7: fields[key] = { type: "decimal", scale: 2 }; break;
        case 8: fields[key] = pick([{ type: "int32", max: 3 }, { type: "text", gt: 3 }, { type: "string", length: 3 }, { type: "email", max: 3 }]); break;
        case 23: fields[key] = pick([{ type: "string", blank: pick([true, 0, null, "false"]) }, { type: "int32", blank: false }]); break;
        case 21: fields[key] = { type: "int32", gt: 1, gte: 1 }; break;
        case 22: { // a limit that isn't a value of its type
            const t = pick(typeNames.filter((n) => isNumber(types[n])));
            fields[key] = { type: t, [pick(["gt", "gte", "lt", "lte"])]: pick([true, null, [], "x", " 1", "1.", 1.5, -1, 1e300, 2 ** 53, "1e5", ""]) };
            break;
        }
        default: fields[key] = { type: "enum", values: pick([[], "draft", [1], ["a", "a"]]) };
    }
}

/** A models file and the names of its models. */
function modelsFile() {
    const file = { names: [] };
    const domains = Array.from({ length: int(1, 3) }, (_, i) => `d${i}`);
    for (const d of domains) for (let i = int(1, 4); i > 0; i--) file.names.push([d, `m${i}`]);
    const data = {}, done = [];
    for (const [d, m] of file.names) {
        const kind = pick(KINDS);
        const fields = {};
        for (const name of NAMES.slice(0, int(1, 5))) fields[name] = field(done, d, [d, m, kind]);
        const model = { ...fields };
        if (kind !== "table" || chance(0.3)) model[KIND_KEY] = kind; // written last: its place doesn't matter
        if (chance(0.2)) model[DB_KEY] = dbSettings();
        (data[d] ??= {})[m] = model;
        done.push([d, m, fields, kind]);
    }
    if (chance(0.2)) data[DB_KEY] = dbSettings();
    if (chance(0.2)) mistake(data, file);
    return data;
}

/** A value meant to pass `written` (a field as written in `data`); the reference decides whether it does. */
function value(data, domain, written, depth = 0) {
    if (depth > 3) return null;
    if (typeof written === "string") {
        const t = typeOf(written);
        if (t) return valueOf(t, {});
        const ref = /^(?:([a-z0-9_]+):)?([a-z0-9_]+)(?:\.([a-z0-9_]+))?$/.exec(written);
        if (!ref) return null;
        const [, d = domain, m, f] = ref;
        const fields = data[d]?.[m];
        if (!fields) return null;
        return f === undefined ? payload(data, d, fields, depth + 1) : value(data, d, fields[f], depth + 1);
    }
    if (written && typeof written === "object" && typeof written.type === "string") {
        if (written.nullable && chance(0.15)) return null;
        if (written.type === LINK_KEYWORD) return written.many ? ids() : id();
        if (written.type === "array") return Array.from({ length: Math.max(0, chance(0.5) ? (written.max ?? written.min ?? 1) + int(-1, 1) : int(0, 3)) }, () => value(data, domain, written.items, depth + 1));
        const t = typeOf(written.type);
        if (t) return valueOf(t, written);
        // A copy: its own limits, now and then, else a value for what it copies.
        const source = /^(\w+):(\w+)\.(\w+)$/.exec(written.type);
        const from = source && data[source[1]]?.[source[2]]?.[source[3]];
        const copied = from && types[typeof from === "string" ? from : from?.type];
        if (copied && copied.name !== "array" && chance(0.6)) return valueOf(copied, { ...(typeof from === "string" ? {} : from), ...written });
        return value(data, domain, written.type, depth + 1);
    }
    return null;
}

/** `n` digits, as a decimal string with `frac` of them after the point. */
function digits(n, frac) {
    const s = Array.from({ length: Math.max(n, 1) }, () => int(0, 9)).join("");
    const f = Math.min(Math.max(frac, 0), s.length - 1);
    return (chance(0.3) ? "-" : "") + (f > 0 ? `${s.slice(0, -f)}.${s.slice(-f)}` : s);
}

function valueOf(t, written) {
    if (Array.isArray(written.values) && written.values.length) return pick(written.values);
    // White space, and what only looks like it.
    if (written.blank === false && chance(0.4)) return Array.from({ length: int(0, 4) }, () => pick([" ", "\u0085", "\u3000", "\u200b", "\ufeff", "a"])).join("");
    // Boundaries: a string at or just past its length (counted in code points), an object its keys, a number its limits,
    // digits at or just over precision.
    const count = pick([written.min, written.max]) ?? written.max ?? written.min;
    if (Number.isInteger(count) && t.name === "object") return Object.fromEntries(Array.from({ length: Math.max(0, count + int(-1, 1)) }, (_, i) => [`k${i}`, i]));
    if (["gt", "gte", "lt", "lte"].some((k) => k in written) && isNumber(t) && chance(0.7)) return nearLimit(t, written);
    if (Number.isInteger(count) && chance(0.7)) {
        return Array.from({ length: Math.max(0, count + int(-1, 1)) }, () => pick(["a", "é", "🙂", " "])).join("");
    }
    if (Number.isInteger(written.precision) && chance(0.6)) {
        const scale = Number.isInteger(written.scale) ? written.scale : 0;
        const value = digits(written.precision + int(-1, 1), scale + int(-1, 1));
        if (!isFloat(t)) return value;
        return Number.isInteger(Number(value)) ? Number(value) + 0.5 : Number(value);
    }
    const valid = examples(t, "valid");
    if (isFloat(t) && chance(0.3)) return 1.5;
    return valid.length ? structuredClone(pick(valid)) : "x";
}

const hex = (n) => Array.from({ length: n }, () => "0123456789abcdef"[int(0, 15)]).join("");

/** A uuid v7, upper-case or space-padded sometimes; or, sometimes, a mistake (a v4 uuid, a number). */
function id() {
    if (chance(0.08)) return pick(["f81d4fae-7dec-11d0-a765-00a0c91e6bf6", 3]);
    let u = `${hex(8)}-${hex(4)}-7${hex(3)}-${pick(["8", "9", "a", "b"])}${hex(3)}-${hex(12)}`;
    if (chance(0.2)) u = u.toUpperCase();
    return chance(0.15) ? ` ${u} ` : u;
}

/** A `many` link's list: 0 to 4 ids, sometimes with a repeat (the same id, maybe spelled otherwise). */
function ids() {
    const list = Array.from({ length: int(0, 4) }, id);
    if (list.length && chance(0.15)) list.push(typeof list[0] === "string" ? list[0].toUpperCase() : list[0]);
    return list;
}

function payload(data, domain, fields, depth = 0) {
    const out = {};
    // A table's implicit id is sometimes there: an id, or null.
    if (kindOf(fields) === "table" && chance(0.3)) out[ID_FIELD] = chance(0.8) ? id() : null;
    for (const k of ownKeys(fields)) out[k] = value(data, domain, fields[k], depth);
    return out;
}

/** A payload with one random change that should often make it fail. */
function mutate(data, domain, fields, p) {
    const keys = ownKeys(fields);
    const key = pick(keys);
    const t = typeof fields[key] === "string" ? typeOf(fields[key]) : typeOf(fields[key]?.type ?? "");
    switch (int(0, 7)) {
        case 0: p[key] = pick([1.5, "x", true, {}, [], "  "]); break;
        case 1: { const bad = t ? examples(t, "invalid").concat(examples(t, "check_invalid"), examples(t, "list_invalid")) : []; p[key] = bad.length ? pick(bad) : 1.5; break; }
        case 2: delete p[key]; break;
        case 3: p.zz_extra = "x"; break;
        case 4: p[key] = null; break;
        case 5: p[key] = [p[key], [p[key]]]; break;
        case 6: p[key] = { inner: p[key] }; break;
        default: return pick([[], "x", null, 1.5]);
    }
    return p;
}

const cases = JSON.parse(fs.readFileSync(CASES, "utf8"));
const json = (v) => JSON.parse(JSON.stringify(v)); // the visible shape only
let loadCount = 0, validateCount = 0, okLoads = 0;
for (let i = 0; i < count; i++) {
    const data = modelsFile();
    const name = `fuzz_${seed}_${i}`;
    const loaded = loadModels(data, scalars);
    const each = (of) => Object.fromEntries(loaded.models.all.map((m) => [m, of(loaded.models.get(m))]));
    cases.models.load.push(loaded.ok
        ? { name, data, ok: true, all: [...loaded.models.all], kinds: each((m) => m.kind), fields: each(fieldsOf) }
        : { name, data, ok: false, problems: json(loaded.problems) });
    loadCount++;
    if (!loaded.ok) continue;
    okLoads++;
    for (const id of loaded.models.all) {
        const [d, m] = id.split(":");
        // The last payload is a patch: a mutated payload with some top-level keys left out.
        for (let j = 0; j < 5; j++) {
            let p = payload(data, d, data[d][m]);
            if (j > 0) p = mutate(data, d, data[d][m], p);
            const patch = j === 4;
            if (patch && p !== null && typeof p === "object" && !Array.isArray(p)) for (const k of Object.keys(p)) if (chance(0.5)) delete p[k];
            const r = (patch ? patchModel : validateModel)(loaded.models.get(id), p);
            const c = { name: `${name}_${id}_${j}`, load: name, model: id, ...(patch ? { patch: true } : {}), in: p };
            cases.models.validate.push(r.ok ? { ...c, ok: true, out: json(r.value) } : { ...c, ok: false, problems: json(r.problems) });
            validateCount++;
        }
    }
}

const out = path.join(os.tmpdir(), `scalars-fuzz-${seed}.json`);
fs.writeFileSync(out, JSON.stringify(cases));
console.log(`seed ${seed}: ${loadCount} models files (${okLoads} load), ${validateCount} payloads, cases in ${out}`);
const failed = runAll(path.resolve(DIST), out, 40, { postgres: false, tests: false });
console.log(failed ? `seed ${seed}: ${failed} runner(s) disagree with the reference` : `seed ${seed}: all runners agree`);
process.exit(failed ? 1 : 0);
