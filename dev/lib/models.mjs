// Dev-only reference loader for models files, as the README's models section describes them.
// Every language engine copies this behaviour; the shared cases are in dev/langs/cases.json under "models".
// Load is O(file) and iterative: no recursion is driven by the input, so long reference chains can't overflow.
import { modelOf, paramRules } from "../codegen/model.mjs";
import { codePoints, isBlank, validate } from "./reference.mjs";

export const NAME = /^[a-z][a-z0-9_]*$/;
export const REF = /^(?:([a-z][a-z0-9_]*):)?([a-z][a-z0-9_]*)(?:\.([a-z][a-z0-9_]*))?$/;
/** Nesting deeper than this, each model and each `items` one level, is refused at load: it bounds a payload's depth. */
export const MAX_DEPTH = 64;
/** Every table's implicit field, and its type. No model may declare a field by this name. */
export const ID_FIELD = "id";
export const ID_TYPE = "uuid_v7";
/** The type of a link field. No model may take this name, so a field's `"type": "link"` always means a link. */
export const LINK_KEYWORD = "link";
/**
 * The key for a model's kind, one of KINDS. A `table`, also without the key, has an id and can be linked to; an
 * `embedded` model lives inside others; a `virtual` one is never stored, so only virtual models may use it.
 */
export const KIND_KEY = "$kind";
/** Each kind and what it means, in the words the generated files use. */
export const KIND_NOTES = {
    table: "Stored, with an id: other models link to it. The default.",
    embedded: "No id: lives inside the models that hold it.",
    virtual: "No id: only validates, never stored.",
};
export const KINDS = Object.keys(KIND_NOTES);
/** Settings for whatever stores the models: allowed on the file, a model and a written field, and never read here. */
export const DB_KEY = "$db";
/** The settings a link takes besides `nullable`. Models-only, like `items`: not in `$meta.params`. */
const LINK_SETTINGS = ["to", "many", "one"];
/** A field's `values` array → its Set, built at load so validate looks a value up in O(1). */
const valueSets = new WeakMap();

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const escape = (s) => String(s).replaceAll("~", "~0").replaceAll("/", "~1");

/**
 * A problem at `segments` (keys and list indices). The message is the code's `$meta.errors` template, filled in;
 * a code without a template (a reason like `pattern`, whose text is the type's `error`) needs `message`, used only then.
 */
export function problem(segments, code, params, $meta, message) {
    if (!Object.hasOwn($meta.errors, code)) {
        if (typeof message !== "string") throw new Error(`Code "${code}" has no template, so it needs a message`);
        return located(segments, { code, params, message });
    }
    return located(segments, { code, params, message: fill(code, params, $meta) });
}

/** Adds the pointer, and the decoded segments sorting needs (a key "10" and an index 10 differ), kept off the visible shape. */
function located(segments, { code, params, message }) {
    const p = { pointer: segments.map((s) => "/" + escape(s)).join(""), code, params, message };
    Object.defineProperty(p, "segments", { value: [...segments] });
    return p;
}

function fill(code, params, $meta) {
    return $meta.errors[code].replace(/\{([a-z_]+)\}/g, (_, name) => {
        if (!Object.hasOwn(params, name)) throw new Error(`Code "${code}" needs param "${name}"`);
        const v = params[name];
        return Array.isArray(v) ? v.join(", ") : String(v);
    });
}

/** Compares two strings by code point (JS `<` compares UTF-16 units, which misorders text outside the BMP). */
export function compareText(a, b) {
    let i = 0;
    while (i < a.length && i < b.length) {
        const ca = a.codePointAt(i);
        const cb = b.codePointAt(i);
        if (ca !== cb) return ca - cb;
        i += ca > 0xffff ? 2 : 1;
    }
    return a.length - b.length;
}

/** Segment by segment: list indices numerically, keys by code point, an index before a key; a parent first. */
function compareProblems(a, b) {
    const x = a.segments;
    const y = b.segments;
    for (let i = 0; i < x.length && i < y.length; i++) {
        if (x[i] === y[i]) continue;
        const nx = typeof x[i] === "number";
        const ny = typeof y[i] === "number";
        if (nx && ny) return x[i] - y[i];
        if (nx !== ny) return nx ? -1 : 1;
        return compareText(x[i], y[i]);
    }
    return x.length - y.length || compareText(a.code, b.code);
}

/**
 * A new array of problems, sorted by location (then by code, for two at one location). Every problem must be
 * built with problem(): the order needs its decoded segments, which the pointer text can't give back.
 */
export function sortProblems(problems) {
    for (const p of problems) {
        if (!Array.isArray(p.segments)) throw new Error(`Problem at "${p.pointer}" has no segments: build problems with problem()`);
    }
    return [...problems].sort(compareProblems);
}

/** Per catalogue: alias → canonical name, the settings each type takes, and the setting rules. */
const catalogues = new WeakMap();
function catalogue(scalars) {
    let c = catalogues.get(scalars);
    if (c) return c;
    const aliases = new Map();
    const settings = new Map(); // type → the word a file writes → the setting's name
    const rules = paramRules(scalars.$meta);
    for (const t of Object.values(scalars.types)) {
        for (const a of t.aliases ?? []) aliases.set(a, t.name);
        settings.set(t.name, new Map(modelOf(t).params.map((p) => [rules[p].written, p])));
    }
    c = { aliases, settings, rules };
    catalogues.set(scalars, c);
    return c;
}

/**
 * Loads a models file (parsed JSON). Returns { ok: true, models } with `models.get("domain:model")` and
 * `models.all`, or { ok: false, problems } listing every problem in the file, sorted.
 */
export function loadModels(data, scalars) {
    const { types, $meta } = scalars;
    const cat = catalogue(scalars);
    const problems = [];
    const report = (segments, code, params = {}) => problems.push(problem(segments, code, params, $meta));
    if (!isObject(data)) return { ok: false, problems: [problem([], "not_object", {}, $meta)] };

    // 1. Names. A badly named entry is reported and its content isn't examined.
    const models = new Map(); // "domain:model" → model node
    const defs = []; // every written field, in file order
    // A written field holds its segments; an `items` def links to its parent instead of copying the path, which
    // pathOf builds only for a problem, so a deep `items` chain stays linear. `owner` is the model it's written in.
    const newDef = (segments, raw, domain, owner, up = null) => ({ segments, up, raw, domain, owner, ref: null, items: null, field: null, leaf: null, arrays: 0, failed: false });
    const pathOf = (def, ...extra) => {
        const tail = [];
        let n = def;
        for (; n.up; n = n.up) tail.push("items");
        return [...n.segments, ...tail, ...extra];
    };
    for (const [d, domain] of Object.entries(data)) {
        if (d === "$schema" || d === DB_KEY) continue;
        if (!NAME.test(d)) { report([d], "bad_name"); continue; }
        if (!isObject(domain)) { report([d], "not_object"); continue; }
        for (const [m, fields] of Object.entries(domain)) {
            if (!NAME.test(m)) { report([d, m], "bad_name"); continue; }
            if (m === LINK_KEYWORD) { report([d, m], "reserved"); continue; }
            if (Object.hasOwn(types, m)) { report([d, m], "type_name"); continue; }
            if (!isObject(fields)) { report([d, m], "not_object"); continue; }
            // A bad `$kind` is reported once and leaves the kind null, which fits everywhere: embedding the model,
            // linking to it or what a virtual one may do in it reports nothing more.
            const model = { isModel: true, name: `${d}:${m}`, fields: new Map(), list: [], kind: "table" };
            models.set(model.name, model);
            for (const [f, raw] of Object.entries(fields)) {
                if (f === DB_KEY) continue;
                if (f === KIND_KEY) {
                    model.kind = KINDS.includes(raw) ? raw : null;
                    if (model.kind === null) report([d, m, f], "bad_setting");
                    continue;
                }
                if (!NAME.test(f)) { report([d, m, f], "bad_name"); continue; }
                if (f === ID_FIELD) { report([d, m, f], "reserved"); continue; }
                const def = newDef([d, m, f], raw, d, model);
                model.fields.set(f, def);
                model.list.push(def);
                defs.push(def);
            }
        }
    }

    // 2. References, each read once in the domain where it's written. Sets def.ref, or reports and leaves it null.
    function parse(def) {
        const { raw } = def;
        let written;
        if (typeof raw === "string") written = raw;
        else if (!isObject(raw)) return report(pathOf(def), "bad_setting");
        else if (Object.hasOwn(raw, "type") && typeof raw.type === "string") written = raw.type;
        else return report(pathOf(def), "missing_setting", { setting: "type" });
        if (written === LINK_KEYWORD) { def.ref = { kind: "link" }; return; }
        const m = REF.exec(written);
        if (!m) return report(pathOf(def), "unresolved");
        const [, domain, name, field] = m;
        const home = `${domain ?? def.domain}:${name}`;
        if (field !== undefined) {
            const target = models.get(home)?.fields.get(field);
            if (!target) return report(pathOf(def), "unresolved");
            def.ref = { kind: "field", target };
        } else if (domain === undefined && Object.hasOwn(types, name)) def.ref = { kind: "type", type: types[name] };
        else if (models.has(home)) def.ref = { kind: "model", target: models.get(home) };
        else if (domain === undefined && cat.aliases.has(name)) report(pathOf(def), "alias", { canonical: cat.aliases.get(name) });
        else report(pathOf(def), "unresolved");
    }
    for (const def of defs) parse(def);

    // 3. Resolution and cycles in one pass: Tarjan's strongly connected components over written fields and
    // models, with an explicit stack. Edges: a model reference → that model; a model → its fields; a field
    // reference → the field it copies; an array field → its `items`. A link is no edge: its value is an id, not
    // the target's contents. A field's settings, `items` included, are read only once its type resolves, so
    // `items` is an edge only when the resolved type is an array.
    // Components finish dependencies-first, so each field resolves exactly once, after what it copies.
    const takesItems = (v) => {
        if (!v.ref || !isObject(v.raw) || !Object.hasOwn(v.raw, "items")) return false;
        if (v.ref.kind === "type") return v.ref.type.name === "array";
        const t = v.ref.target;
        return v.ref.kind === "field" && t.done && !t.failed && t.field.kind === "array";
    };
    function successor(frame) {
        const v = frame.node;
        if (v.isModel) return frame.step < v.list.length ? v.list[frame.step++] : null;
        while (frame.step < 2) {
            const step = frame.step++;
            if (step === 0 && (v.ref?.kind === "model" || v.ref?.kind === "field")) return v.ref.target;
            if (step === 1 && takesItems(v)) {
                v.items = newDef(null, v.raw.items, v.domain, v.owner, v);
                parse(v.items);
                return v.items;
            }
        }
        return null;
    }
    let counter = 0;
    const stack = [];
    const enter = (v, calls) => {
        v.index = v.low = counter++;
        v.onStack = true;
        stack.push(v);
        calls.push({ node: v, step: 0 });
    };
    for (const root of defs) {
        if (root.index !== undefined) continue;
        const calls = [];
        enter(root, calls);
        while (calls.length) {
            const frame = calls.at(-1);
            const v = frame.node;
            const w = successor(frame);
            if (w) {
                if (w.index === undefined) enter(w, calls);
                else if (w.onStack) {
                    v.low = Math.min(v.low, w.index);
                    if (w === v) v.selfLoop = true;
                }
                continue;
            }
            calls.pop();
            if (calls.length) calls.at(-1).node.low = Math.min(calls.at(-1).node.low, v.low);
            if (v.low !== v.index) continue;
            const component = [];
            let u;
            do {
                u = stack.pop();
                u.onStack = false;
                u.done = true;
                component.push(u);
            } while (u !== v);
            if (component.length > 1 || v.selfLoop) {
                // A cycle: every field on it fails; the problem is reported at each reference on it.
                for (const n of component) {
                    if (n.isModel) continue;
                    n.failed = true;
                    if (n.ref.kind !== "type") report(pathOf(n), "cycle");
                }
            } else if (!v.isModel) resolve(v);
        }
    }

    /** Builds v.field from its resolved type plus the settings written next to it, or marks v failed. */
    function resolve(v) {
        const { ref, raw } = v;
        if (!ref || (ref.kind === "field" && ref.target.failed)) { v.failed = true; return; }
        const base = ref.kind === "field" ? ref.target.field
            : ref.kind === "link" ? { kind: "link", to: null, many: false, one: false, nullable: false }
            : ref.kind === "model" ? { kind: "model", model: ref.target.name, nullable: false }
            : ref.type.name === "array" ? { kind: "array", items: null, settings: {}, nullable: false }
            : { kind: "type", type: ref.type.name, settings: {}, nullable: false };
        const link = base.kind === "link";
        // A list of links is `many: true`, never an array of links.
        if (link && v.up) { report(pathOf(v), "misplaced"); v.failed = true; return; }
        const type = base.kind === "type" ? types[base.type] : null;
        // The settings by the word a file writes for each: `max` is max_length on text and max_items on a list.
        const named = type ? cat.settings.get(base.type) : base.kind === "array" ? cat.settings.get("array") : new Map();
        const taken = (key) => named.has(key) || (base.kind === "array" && key === "items") || (link && LINK_SETTINGS.includes(key));
        const written = isObject(raw) ? raw : {};
        const settings = base.settings ? { ...base.settings } : null;
        let { nullable, items, to, many, one } = base;
        let failed = false;
        const before = problems.length;
        // What this field uses directly: the model it embeds, or the one whose field it copies. What a copy embeds
        // was checked at its source, and a chain of copies out of a virtual model fails where it leaves it.
        const used = ref.kind === "model" ? ref.target : ref.kind === "field" ? ref.target.owner : null;
        if (used?.kind === "virtual" && (v.owner.kind === "table" || v.owner.kind === "embedded")) report(pathOf(v), "virtual_stored");
        // Only an embedded model goes inside another (DDD's aggregate rule), or a virtual one inside a virtual one.
        else if (ref.kind === "model" && used.kind === "table") report(pathOf(v), "not_embedded");
        for (const key of Object.keys(written)) {
            if (key === "type" || (key === DB_KEY && !v.up)) continue;
            if (key === "nullable") { nullable = checkSetting(null, v, key) ?? nullable; }
            else if (!taken(key)) report(pathOf(v, key), "unknown_setting");
            else if (key === "items") { if (v.items.failed) failed = true; else items = v.items.field; }
            else if (key === "to") to = linkTarget(v) ?? to;
            else if (link) {
                if (typeof written[key] !== "boolean") report(pathOf(v, key), "bad_setting");
                else if (key === "many") many = written[key];
                else one = written[key];
            }
            else {
                const name = named.get(key);
                const value = checkSetting(type, v, key, name);
                if (value === undefined) continue;
                settings[name] = value;
                // A copy that writes `gt` leaves out the `gte` it would have copied, and so on.
                if (name in TWINS && !Object.hasOwn(written, TWINS[name])) delete settings[TWINS[name]];
            }
        }
        // A written setting counts as present even when its value was refused, so it isn't also reported missing.
        const has = (key) => Object.hasOwn(written, key) || (settings !== null && Object.hasOwn(base.settings, key));
        if (base.kind === "array" && items === null && !has("items")) report(pathOf(v), "missing_setting", { setting: "items" });
        if (type?.name === "enum" && !has("values")) report(pathOf(v), "missing_setting", { setting: "values" });
        if (named.has("scale") && has("scale") && !has("precision")) report(pathOf(v, "scale"), "missing_setting", { setting: "precision" });
        if (link && to === null && !has("to")) report(pathOf(v), "missing_setting", { setting: "to" });
        for (const [open, closed] of [["gt", "gte"], ["lt", "lte"]]) {
            if (named.has(open) && Object.hasOwn(written, open) && Object.hasOwn(written, closed)) report(pathOf(v, closed), "conflicting_setting", { setting: open });
        }
        // Judged on the result too, and only once each setting is right by itself.
        if (settings && !failed && problems.length === before) {
            for (const [low, high] of COUNTS) if (settings[low] > settings[high]) report(pathOf(v, Object.hasOwn(written, "max") ? "max" : "min"), "bad_setting");
            // A limit no value can meet: on whichever setting written here makes it so.
            const wrong = type ? badLimits(type, settings) : [];
            for (const keys of wrong) report(pathOf(v, keys.find((k) => Object.hasOwn(written, k))), "bad_setting");
        }
        // Judged on the result, and reported on whichever of the two is written here (`one` if both are).
        if (many && one) {
            if (Object.hasOwn(written, "one")) report(pathOf(v, "one"), "conflicting_setting", { setting: "many" });
            else report(pathOf(v, "many"), "conflicting_setting", { setting: "one" });
        }
        if (failed || problems.length > before) { v.failed = true; return; }
        v.field = type ? { kind: "type", type: base.type, settings, nullable }
            : base.kind === "array" ? { kind: "array", items, settings, nullable }
            : link ? { kind: "link", to, many, one, nullable }
            : { kind: "model", model: base.model, nullable };
        // Once per written `values`: copies share the array.
        if (settings?.values && !valueSets.has(settings.values)) valueSets.set(settings.values, new Set(settings.values));
        // The model this field nests, through any `items` (an edge of the nesting graph below), and how many
        // `items` levels lie on the way: each counts toward the depth limit like a model.
        const from = ref.kind === "model" ? null
            : base.kind === "array" ? (items === base.items ? ref.target : v.items)
            : ref.kind === "field" ? ref.target : null;
        v.leaf = ref.kind === "model" ? ref.target : from ? from.leaf : null;
        v.arrays = !from ? 0 : from === v.items ? 1 + from.arrays : from.arrays;
    }

    /**
     * The full name of the table v's written `to` names, resolved in the domain where it's written, or null
     * once reported. A field part is `not_table` whether or not that field exists.
     */
    function linkTarget(v) {
        const value = v.raw.to;
        const m = typeof value === "string" ? REF.exec(value) : null;
        let code;
        if (typeof value !== "string") code = "bad_setting";
        else if (!m) code = "unresolved";
        else {
            const [, domain, name, field] = m;
            const home = `${domain ?? v.domain}:${name}`;
            const target = models.get(home);
            if (field === undefined && target && (target.kind === "table" || target.kind === null)) return home;
            code = field !== undefined || target || (domain === undefined && Object.hasOwn(types, name)) ? "not_table" : "unresolved";
        }
        report(pathOf(v, "to"), code);
        return null;
    }

    /**
     * Checks the value v's `key` holds against the `$meta.params` rule of the setting `name`: the value to keep (a list
     * is copied, so the loaded models never alias the caller's data), or undefined once reported.
     */
    function checkSetting(type, v, key, name = key) {
        const rule = cat.rules[name];
        const value = v.raw[key];
        if (rule.kind === "value") {
            const limit = limitOf(type, value);
            if (limit === undefined) report(pathOf(v, key), "bad_setting");
            return limit;
        }
        let ok;
        if (rule.kind === "boolean") ok = typeof value === "boolean";
        else if (rule.kind === "false") ok = value === false;
        else if (rule.kind === "integer") {
            ok = typeof value === "number" && Number.isInteger(value)
                && (rule.minimum === null || value >= rule.minimum) && (rule.maximum === null || value <= rule.maximum);
        } else if (rule.kind === "array") {
            ok = Array.isArray(value) && (rule.minItems === null || value.length >= rule.minItems);
            // Entries must be strings, unique, already clean (the type's validate returns each unchanged), and
            // within maxItemBytes as UTF-8.
            if (ok) {
                const seen = new Set();
                value.forEach((entry, i) => {
                    const r = typeof entry === "string" ? validate(type, entry) : null;
                    const fits = rule.maxItemBytes === null || (r?.ok && Buffer.byteLength(entry, "utf8") <= rule.maxItemBytes);
                    if (r?.ok && r.value === entry && fits && !seen.has(entry)) seen.add(entry);
                    else { report(pathOf(v, key, i), "bad_setting"); ok = false; }
                });
                return ok ? [...value] : undefined;
            }
        } else throw new Error(`Setting "${key}" has unknown kind "${rule.kind}"`);
        if (!ok) report(pathOf(v, key), "bad_setting");
        return ok ? value : undefined;
    }

    // 4. Nesting depth: the longest chain of levels, where each model and each `items` is one level (acyclic now:
    // fields on cycles failed above). Post-order with an explicit stack. A model of plain fields has depth 1;
    // a field adds its `items` levels plus the depth of the model it nests.
    const depth = new Map();
    const fieldDepth = (def) => def.arrays + (def.leaf ? depth.get(def.leaf) : 0);
    for (const start of models.values()) {
        if (depth.has(start)) continue;
        const calls = [{ model: start, i: 0, d: 1 }];
        const open = new Set([start]);
        while (calls.length) {
            const frame = calls.at(-1);
            if (frame.i < frame.model.list.length) {
                const def = frame.model.list[frame.i];
                const { leaf } = def;
                if (leaf && !depth.has(leaf)) {
                    // Visit the nested model first, then come back to this field.
                    if (open.has(leaf)) throw new Error(`Model cycle through "${leaf.name}" survived resolution`);
                    open.add(leaf);
                    calls.push({ model: leaf, i: 0, d: 1 });
                    continue;
                }
                frame.i++;
                if (!def.failed) frame.d = Math.max(frame.d, 1 + fieldDepth(def));
                continue;
            }
            calls.pop();
            open.delete(frame.model);
            depth.set(frame.model, frame.d);
        }
    }
    // Reported once per too-deep chain: at the outermost too-deep model, on each field that makes it too deep.
    const deep = [...models.values()].filter((m) => depth.get(m) > MAX_DEPTH);
    const inner = new Set();
    for (const m of deep) for (const def of m.list) if (def.leaf && depth.get(def.leaf) > MAX_DEPTH) inner.add(def.leaf);
    for (const m of deep) {
        if (inner.has(m)) continue;
        for (const def of m.list) if (!def.failed && 1 + fieldDepth(def) > MAX_DEPTH) report(def.segments, "too_deep", { max: MAX_DEPTH });
    }

    if (problems.length) return { ok: false, problems: sortProblems(problems) };
    const byName = new Map();
    const get = (name) => byName.get(name) ?? null;
    // What validateModel needs besides the model: the types, the templates and the other models. Kept off the
    // visible shape.
    const context = { types, $meta, get };
    for (const m of models.values()) {
        // A table's implicit id comes first: a uuid v7, missing or null until the record is saved.
        const id = m.kind === "table" ? [[ID_FIELD, { kind: "type", type: ID_TYPE, settings: {}, nullable: true }]] : [];
        const model = { name: m.name, kind: m.kind, fields: new Map([...id, ...[...m.fields].map(([f, def]) => [f, def.field])]) };
        Object.defineProperty(model, "context", { value: context });
        // [name, field] in declared order, built once here rather than per payload object.
        Object.defineProperty(model, "entries", { value: [...model.fields] });
        byName.set(m.name, model);
    }
    const all = [...byName.keys()].sort(compareText);
    return { ok: true, models: { all, get } };
}

/** The other limit on the same side, which a field can't have as well. */
const TWINS = { gt: "gte", gte: "gt", lt: "lte", lte: "lt" };
/** The pairs of settings that count something: the fewest, the most. */
const COUNTS = [["min_length", "max_length"], ["min_items", "max_items"], ["min_keys", "max_keys"]];
const isText = (type) => type.schema.type === "string";
/** Whether a number type has whole values only; one that travels as text has a point in its pattern if not. */
const isWhole = (type) => (isText(type) ? !type.schema.pattern.includes("\\.") : type.schema.type === "integer");
/** A float32 is compared as one: the nearest 32-bit number to 0.1 isn't the nearest 64-bit one. */
const SINGLE = "float32";

/** A `gt`, `gte`, `lt` or `lte` as kept: a clean value of `type`, or undefined when it isn't one. */
function limitOf(type, value) {
    // A type that travels as text also takes a whole number, as long as every JSON parser reads it alike.
    if (isText(type) && typeof value === "number") {
        if (!Number.isSafeInteger(value)) return undefined;
        value = String(value);
    }
    const r = validate(type, value);
    if (!r.ok || r.value !== value) return undefined;
    if (type.name === SINGLE && (!Number.isFinite(Math.fround(value)) || (Math.fround(value) === 0) !== (value === 0))) return undefined;
    return value === 0 ? 0 : value; // never -0
}

/** Compares two numbers written as `-?[0-9]+(\.[0-9]+)?` digit by digit: -1, 0 or 1. O(n), and never through a float. */
export function compareNumbers(a, b) {
    const x = numberParts(a);
    const y = numberParts(b);
    if (x.negative !== y.negative) return x.negative ? -1 : 1;
    const size = x.whole.length - y.whole.length || compareText(x.whole, y.whole) || compareText(x.fraction, y.fraction);
    return size === 0 ? 0 : (size < 0) === x.negative ? 1 : -1;
}

/** A number's sign and digits without the zeros that say nothing; a zero is never negative. */
function numberParts(t) {
    const [whole, fraction = ""] = (t[0] === "-" ? t.slice(1) : t).split(".");
    let i = 0;
    while (i < whole.length && whole[i] === "0") i++;
    let n = fraction.length;
    while (n > 0 && fraction[n - 1] === "0") n--;
    const parts = { whole: whole.slice(i), fraction: fraction.slice(0, n) };
    return { ...parts, negative: t[0] === "-" && parts.whole + parts.fraction !== "" };
}

/** R = round(t * 10^s), half away from zero, as whole-number text: what Postgres numeric(p, s) keeps, in units of 10^-s. */
export function toUnits(t, s) {
    const [whole, fraction = ""] = (t[0] === "-" ? t.slice(1) : t).split(".");
    const all = whole + fraction;
    const k = whole.length + s; // digits of R before any carry
    if (k < 0) return "0";
    const kept = all.slice(0, k).padEnd(k, "0");
    return signed(t[0] === "-", k < all.length && all[k] >= "5" ? increment(kept) : kept);
}

/** Whole-number text without leading zeros; a zero has no sign. */
function signed(negative, digits) {
    let i = 0;
    while (i < digits.length && digits[i] === "0") i++;
    const clean = digits.slice(i);
    return clean === "" ? "0" : negative ? "-" + clean : clean;
}

/** `digits` plus one. */
function increment(digits) {
    let i = digits.length - 1;
    while (i >= 0 && digits[i] === "9") i--;
    const zeros = "0".repeat(digits.length - 1 - i);
    return i < 0 ? "1" + zeros : digits.slice(0, i) + String(Number(digits[i]) + 1) + zeros;
}

/** The whole number next to `t` (from toUnits), up or down. */
export function nextUnit(t, up) {
    if (t === "0") return up ? "1" : "-1";
    const negative = t[0] === "-";
    const digits = negative ? t.slice(1) : t;
    if (negative !== up) return signed(negative, increment(digits));
    let i = digits.length - 1;
    while (digits[i] === "0") i--;
    return signed(negative, digits.slice(0, i) + String(Number(digits[i]) - 1) + "9".repeat(digits.length - 1 - i));
}

/**
 * The limits of a number field that no value can meet, each as the settings that may be to blame, most likely first. A
 * type with steps (whole numbers, or decimals with a precision) has a first and a last value inside its limits, so
 * those two are what must fit the type, and each other.
 */
function badLimits(type, settings) {
    const { precision, scale = 0 } = settings;
    const low = "gt" in settings ? "gt" : "gte";
    const high = "lt" in settings ? "lt" : "lte";
    const sides = [low, high].filter((k) => k in settings);
    if (!sides.length) return [];
    const both = sides.length === 2;
    const pair = [high, low, "scale", "precision"];
    const open = low === "gt" || high === "lt";
    if (type.schema.type === "number") {
        const as = type.name === SINGLE ? Math.fround : (v) => v;
        return both && (as(settings[low]) > as(settings[high]) || (open && as(settings[low]) === as(settings[high]))) ? [pair] : [];
    }
    const whole = isWhole(type);
    if (!whole && precision === undefined) {
        const c = both ? compareNumbers(settings[low], settings[high]) : -1;
        return c > 0 || (open && c === 0) ? [pair] : [];
    }
    const step = whole ? Math.min(scale, 0) : scale; // values are multiples of 10^-step
    const wrong = [];
    const ends = {};
    for (const side of sides) {
        const text = String(settings[side]);
        let units = toUnits(text, step);
        if (side === "gt" || side === "lt") units = nextUnit(units, side === "gt");
        ends[side] = units;
        // How long the end is in units of 10^-scale, as numeric(precision, scale) counts it.
        const digits = units === "0" ? 0 : units.replace("-", "").length + scale - step;
        const inType = !whole || validate(type, isText(type) ? units + "0".repeat(units === "0" ? 0 : -step) : Number(units)).ok;
        if (!isMultiple(text, step) || (precision !== undefined && digits > precision) || !inType) wrong.push([side, "scale", "precision"]);
    }
    if (!wrong.length && both && compareNumbers(ends[low], ends[high]) > 0) wrong.push(pair);
    return wrong;
}

/** Whether t is a multiple of 10^-s: only zeros past the digits toUnits keeps. */
function isMultiple(t, s) {
    const [whole, fraction = ""] = (t[0] === "-" ? t.slice(1) : t).split(".");
    return /^0*$/.test((whole + fraction).slice(Math.max(0, whole.length + s)));
}

/** The limits in `settings` that the clean value `v` of `type` breaks. */
function broken(type, settings, v) {
    const out = [];
    const count = (n, low, high) => {
        if (n < settings[low]) out.push(low);
        if (n > settings[high]) out.push(high);
    };
    if ("min_length" in settings || "max_length" in settings) count(codePoints(v), "min_length", "max_length");
    if ("blank" in settings && isBlank(v)) out.push("blank");
    if ("min_keys" in settings || "max_keys" in settings) count(Object.keys(v).length, "min_keys", "max_keys");
    const { precision, scale = 0 } = settings;
    // With a precision Postgres rounds first, so an open limit is held against the rounded value: 0.001 is more than 0,
    // but is kept as 0.00. (A value within `gte` or `lte` can't be rounded out of it: the limit is a multiple too.)
    const compare = !isText(type) ? (a, b) => (type.name === SINGLE ? Math.fround(a) - Math.fround(b) : a - b) : compareNumbers;
    const open = precision === undefined ? compare : (a, b) => compareNumbers(toUnits(a, scale), toUnits(b, scale));
    if ("gt" in settings && !(open(v, settings.gt) > 0)) out.push("gt");
    if ("gte" in settings && !(compare(v, settings.gte) >= 0)) out.push("gte");
    if ("lt" in settings && !(open(v, settings.lt) < 0)) out.push("lt");
    if ("lte" in settings && !(compare(v, settings.lte) <= 0)) out.push("lte");
    return out;
}

/**
 * Rejects exactly what Postgres numeric(p, s) refuses, in one pass over the cleaned text `t`
 * (`-?[0-9]+(\.[0-9]+)?`): R = round(|value| * 10^s), half away from zero, must have at most p digits.
 */
export function fitsNumeric(t, p, s) {
    const start = t[0] === "-" ? 1 : 0;
    const dot = t.indexOf(".", start);
    const intLen = (dot < 0 ? t.length : dot) - start;
    const n = t.length - start - (dot < 0 ? 0 : 1); // digits, the point left out
    const digit = (i) => t.charCodeAt(start + i + (dot >= 0 && i >= intLen ? 1 : 0)) - 48;
    const k = intLen + s; // digits of the value R keeps
    if (k < 0) return true; // rounds to 0
    let z = 0; // the first nonzero digit
    while (z < n && digit(z) === 0) z++;
    const kept = Math.min(k, n);
    const width = z < kept ? k - z : 0; // digits of R before any carry (padding zeros count)
    const carry = k < n && digit(k) >= 5;
    let nines = k <= n; // padding zeros aren't 9s
    for (let i = z; nines && i < kept; i++) if (digit(i) !== 9) nines = false;
    return width + (carry && nines ? 1 : 0) <= p;
}

/** A resolved field as `fields()` shows it: the same seven keys in every language, holding copies. */
function publicField(f) {
    const settings = { ...f.settings };
    if (settings.values) settings.values = [...settings.values];
    return {
        type_name: f.kind === "type" ? f.type : f.kind === "model" ? f.model : f.kind,
        nullable: f.nullable,
        settings,
        items: f.items ? publicField(f.items) : null,
        to: f.to ?? null,
        many: f.many ?? false,
        one: f.one ?? false,
    };
}

/**
 * What a model from loadModels holds: field name → resolved field, in name order (Go's and Rust's parsed JSON don't
 * keep the file's). A table's implicit id is one of them. An embedded model is named, not expanded.
 */
export function fieldsOf(model) {
    return Object.fromEntries([...model.fields].sort(([a], [b]) => compareText(a, b)).map(([name, f]) => [name, publicField(f)]));
}

/**
 * Validates a parsed JSON payload against a model from loadModels. Returns { ok: true, value } with the cleaned
 * payload (declared keys only, normalized values, a missing nullable key as null), or { ok: false, problems },
 * every problem, sorted.
 */
export function validateModel(model, payload) {
    return run(model, payload, false, false);
}

/**
 * Validates a partial update (RFC 7396 JSON Merge Patch, top level) against a model from loadModels. Only the keys
 * sent are checked and returned: a missing key is left alone, `null` clears the field (refused as `required` unless
 * it's nullable), an unknown key is still an error. A value sent is checked whole, an embedded value included: DDD
 * values are replaced, never edited in place. Returns { ok: true, value } or { ok: false, problems }, as validateModel.
 */
export function patchModel(model, payload) {
    return run(model, payload, false, true);
}

/** Whether the payload is valid: validateModel's `ok`, stopping at the first problem. */
export function isValidModel(model, payload) {
    return run(model, payload, true, false).ok;
}

/**
 * One loop over an explicit stack of pending values: each value is visited once. (Load bounds the depth at
 * MAX_DEPTH, so an engine may recurse instead.) A value's output slot is made before its children are visited,
 * which fill it in.
 */
function run(model, payload, first, partial) {
    const { types, $meta, get } = model.context;
    const problems = [];
    // A location is a link to its parent, so a deep value costs O(1); the segments are built only for a problem.
    const segmentsOf = (at) => {
        const s = [];
        for (; at; at = at.up) s.push(at.seg);
        return s.reverse();
    };
    const report = (at, code, params = {}, message) => problems.push(problem(segmentsOf(at), code, params, $meta, message));
    if (!isObject(payload)) {
        report(null, "not_object");
        return { ok: false, problems };
    }
    const holder = [undefined];
    const pending = [{ field: { kind: "model", model: model.name, nullable: false }, value: payload, at: null, out: holder, key: 0 }];
    // A key is set as an own property, so even a key "__proto__" couldn't change the output's prototype.
    const put = (out, key, value) => {
        if (typeof key === "number") out[key] = value;
        else Object.defineProperty(out, key, { value, writable: true, enumerable: true, configurable: true });
    };
    /** Validates a scalar against its type, reporting the reason; the cleaned value, or undefined if refused. */
    const scalar = (type, value, at, link = false) => {
        const r = validate(type, value);
        if (r.ok) return r.value;
        // A link given an object, a number or a list was sent the record (or something else) instead of its id.
        if (link && r.reason === "wrong_kind") { report(at, "not_id", { type: type.name }); return undefined; }
        // The reason is the code; a type-level too_long reads like the field's, with the type's limit as max.
        const params = r.reason === "too_long" ? { type: type.name, max: modelOf(type).maxLen } : { type: type.name };
        report(at, r.reason, params, type.error);
        return undefined;
    };
    const idType = types[ID_TYPE];
    while (pending.length) {
        if (first && problems.length) break;
        const { field, value, at, out, key } = pending.pop();
        if (value === null || value === undefined) {
            if (field.nullable) put(out, key, null);
            else report(at, "required");
            continue;
        }
        if (field.kind === "model") {
            if (!isObject(value)) { report(at, "not_object"); continue; }
            const { fields, entries } = get(field.model);
            const obj = {};
            put(out, key, obj);
            for (const k of Object.keys(value)) if (!fields.has(k)) report({ up: at, seg: k }, "unknown_field");
            // Pushed in reverse, so fields are visited in declared order. A patch skips the top-level keys not sent.
            for (let i = entries.length - 1; i >= 0; i--) {
                const [name, f] = entries[i];
                if (partial && at === null && !Object.hasOwn(value, name)) continue;
                pending.push({ field: f, value: Object.hasOwn(value, name) ? value[name] : undefined, at: { up: at, seg: name }, out: obj, key: name });
            }
        } else if (field.kind === "array") {
            if (!Array.isArray(value)) { report(at, "not_list"); continue; }
            const list = new Array(value.length);
            put(out, key, list);
            const { min_items: least, max_items: most } = field.settings;
            if (value.length < least) report(at, "min_items", { type: "array", limit: least });
            if (value.length > most) report(at, "max_items", { type: "array", limit: most });
            for (let i = value.length - 1; i >= 0; i--) pending.push({ field: field.items, value: value[i], at: { up: at, seg: i }, out: list, key: i });
        } else if (field.kind === "link" && field.many) {
            // A list of ids: each entry a leaf, never null, compared after cleaning so no id is listed twice.
            if (!Array.isArray(value)) { report(at, "not_list"); continue; }
            const list = new Array(value.length);
            put(out, key, list);
            const seen = new Set();
            for (let i = 0; i < value.length && !(first && problems.length); i++) {
                const here = { up: at, seg: i };
                if (value[i] === null || value[i] === undefined) { report(here, "required"); continue; }
                const id = scalar(idType, value[i], here, true);
                if (id === undefined) continue;
                if (seen.has(id)) report(here, "duplicate", { type: ID_TYPE });
                else seen.add(id);
                list[i] = id;
            }
        } else if (field.kind === "link") {
            const id = scalar(idType, value, at, true);
            if (id !== undefined) put(out, key, id);
        } else {
            const type = types[field.type];
            const v = scalar(type, value, at);
            if (v === undefined) continue;
            const { values, precision, scale = 0 } = field.settings;
            for (const name of broken(type, field.settings, v)) report(at, name, name === "blank" ? { type: type.name } : { type: type.name, limit: field.settings[name] });
            if (values !== undefined && !valueSets.get(values).has(v)) report(at, "not_allowed", { type: type.name, values: [...values] });
            if (precision !== undefined && !fitsNumeric(v, precision, scale)) report(at, "too_many_digits", { type: type.name, precision, scale });
            put(out, key, v);
        }
    }
    return problems.length ? { ok: false, problems: sortProblems(problems) } : { ok: true, value: holder[0] };
}
