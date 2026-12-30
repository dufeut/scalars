// Models: a file of domains, models and fields (parsed JSON), loaded once, then payloads checked against a model.
// A port of dev/lib/models.mjs, the reference every engine copies. Load is O(file) and iterative: no recursion is
// driven by the input. Validate recurses, but load bounds a payload's depth at MAX_DEPTH levels.

// MAX_DEPTH, the models keywords, NAME_PATTERN and REF_PATTERN are emitted after this file, from dev/lib/models.mjs.
/** The key only models() holds: a Model or Models built by hand would skip load's checks. */
const INTERNAL: unique symbol = Symbol("models()");

/** The UTF-8 length of well-formed text, counted over its UTF-16 code units: each half of a pair is 2 bytes. */
function utf8Length(s: string): number {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        n += c < 0x80 ? 1 : c < 0x800 || (c >= 0xd800 && c <= 0xdfff) ? 2 : 3;
    }
    return n;
}

/** Refuses a constructor call from outside this module. */
function internalOnly(key: unknown, what: string): void {
    if (key !== INTERNAL) throw new TypeError(`${what} is built by models(), not by new`);
}

/** One problem: an RFC 6901 `pointer`, a fixed `code`, the `params` the message needs, the English `message`. */
export type Problem = {
    readonly pointer: string;
    readonly code: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly message: string;
};

const joinProblems = (problems: readonly Problem[]): string => problems.map((p) => `${p.pointer}: ${p.message}`).join("; ");

/** A models file was refused. `problems` lists every problem in it, sorted by location. */
export class ModelsError extends Error {
    readonly problems: readonly Problem[];

    constructor(problems: readonly Problem[]) {
        super(joinProblems(problems));
        this.name = "ModelsError";
        this.problems = problems;
    }
}

/** A payload failed its model. `problems` lists every problem in it, sorted by location. */
export class ModelError extends Error {
    readonly problems: readonly Problem[];

    constructor(problems: readonly Problem[]) {
        super(joinProblems(problems));
        this.name = "ModelError";
        this.problems = problems;
    }
}

/** A key or a list index: one step of a location. */
type Segment = string | number;

/** A problem paired with its decoded segments, which its order needs: a key "10" and an index 10 differ. */
type Located = { readonly segments: readonly Segment[]; readonly problem: Problem };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const escapeSegment = (s: Segment): string => String(s).replaceAll("~", "~0").replaceAll("/", "~1");

/** The code's ERRORS template with each `{name}` replaced: a list joined with ", ", anything else as text. */
function fill(code: string, params: Readonly<Record<string, unknown>>): string {
    const template = ERRORS[code];
    if (!template.includes("{")) return template;
    return template.replace(/\{([a-z_]+)\}/g, (_, name: string) => {
        if (!Object.hasOwn(params, name)) throw new Error(`Code "${code}" needs param "${name}"`);
        const v = params[name];
        return Array.isArray(v) ? v.join(", ") : String(v);
    });
}

/** A problem at `segments`. A code without a template (a reason like `pattern`, whose text is the type's `error`) needs `message`. */
function locate(segments: readonly Segment[], code: string, params: Readonly<Record<string, unknown>>, message?: string): Located {
    let text: string;
    if (Object.hasOwn(ERRORS, code)) text = fill(code, params);
    else if (typeof message === "string") text = message;
    else throw new Error(`Code "${code}" has no template, so it needs a message`);
    let pointer = "";
    for (const s of segments) pointer += "/" + escapeSegment(s);
    return { segments, problem: { pointer, code, params, message: text } };
}

/** Compares two strings by code point (JS `<` compares UTF-16 units, which misorders text outside the BMP). */
function compareText(a: string, b: string): number {
    let i = 0;
    while (i < a.length && i < b.length) {
        const ca = a.codePointAt(i) as number;
        const cb = b.codePointAt(i) as number;
        if (ca !== cb) return ca - cb;
        i += ca > 0xffff ? 2 : 1;
    }
    return a.length - b.length;
}

/** Segment by segment: list indices numerically, keys by code point, an index before a key; a parent first; then by code. */
function compareLocated(a: Located, b: Located): number {
    const x = a.segments;
    const y = b.segments;
    for (let i = 0; i < x.length && i < y.length; i++) {
        const sx = x[i];
        const sy = y[i];
        if (sx === sy) continue;
        if (typeof sx === "number" && typeof sy === "number") return sx - sy;
        if (typeof sx === "number") return -1;
        if (typeof sy === "number") return 1;
        return compareText(sx, sy);
    }
    return x.length - y.length || compareText(a.problem.code, b.problem.code);
}

const sorted = (located: Located[]): readonly Problem[] => located.sort(compareLocated).map((l) => l.problem);

/** Built on the first models() call, not at import: the name patterns and the settings each type takes. */
interface Catalogue {
    readonly name: RegExp;
    readonly ref: RegExp;
    readonly settings: ReadonlyMap<string, ReadonlyMap<string, string>>; // per type: the word a file writes → the setting
    /** Every table's implicit id field, shared by all of them. */
    readonly id: ModelField;
}

/** The settings a link takes besides `nullable`. Models-only, like `items`. */
const LINK_SETTINGS: readonly string[] = ["to", "many", "one"];

/** The type whose canonical name is exactly `name`, or undefined: get() forgives aliases, a models file doesn't. */
function typeNamed(name: string): Scalar<unknown> | undefined {
    const found = scalars.get(name);
    return found !== undefined && found.name === name ? found : undefined;
}

/** The other limit on the same side, which a field can't have as well. */
const TWINS: Readonly<Record<string, string>> = { gt: "gte", gte: "gt", lt: "lte", lte: "lt" };
/** The pairs of settings that count something: the fewest, the most. */
const COUNTS = [["min_length", "max_length"], ["min_items", "max_items"], ["min_keys", "max_keys"]] as const;
/** The settings that limit a value, in the order validate looks at them. */
const LIMITS = [...COUNTS.flat(), "blank", "gt", "gte", "lt", "lte"];
/** A float32 is compared as one: the nearest 32-bit number to 0.1 isn't the nearest 64-bit one. */
const SINGLE = "float32";

/** A `gt`, `gte`, `lt` or `lte` as kept: a clean value of `type`, or undefined when it isn't one. */
function limitOf(type: Scalar<unknown>, written: unknown): number | string | undefined {
    let value = written;
    // A type that travels as text also takes a whole number, as long as every JSON parser reads it alike.
    if (type["kind"] === "text" && typeof value === "number") {
        if (!Number.isSafeInteger(value)) return undefined;
        value = String(value);
    }
    if (type["run"](value) !== value) return undefined;
    if (type.name === SINGLE) {
        const f = Math.fround(value as number);
        if (!Number.isFinite(f) || (f === 0) !== (value === 0)) return undefined;
    }
    return value === 0 ? 0 : (value as number | string); // never -0
}

/** Compares two numbers written as `-?[0-9]+(\.[0-9]+)?` digit by digit: -1, 0 or 1. O(n), and never through a float. */
function compareNumbers(a: string, b: string): number {
    const x = numberParts(a);
    const y = numberParts(b);
    if (x.negative !== y.negative) return x.negative ? -1 : 1;
    const size = x.whole.length - y.whole.length || compareText(x.whole, y.whole) || compareText(x.fraction, y.fraction);
    return size === 0 ? 0 : (size < 0) === x.negative ? 1 : -1;
}

/** A number's digits before and after its point, its sign left out. */
function splitNumber(t: string): [string, string] {
    const start = t[0] === "-" ? 1 : 0;
    const dot = t.indexOf(".", start);
    return dot < 0 ? [t.slice(start), ""] : [t.slice(start, dot), t.slice(dot + 1)];
}

/** A number's sign and digits without the zeros that say nothing; a zero is never negative. */
function numberParts(t: string): { readonly negative: boolean; readonly whole: string; readonly fraction: string } {
    const [whole, fraction] = splitNumber(t);
    let i = 0;
    while (i < whole.length && whole[i] === "0") i++;
    let n = fraction.length;
    while (n > 0 && fraction[n - 1] === "0") n--;
    return { negative: t[0] === "-" && (i < whole.length || n > 0), whole: whole.slice(i), fraction: fraction.slice(0, n) };
}

/** R = round(t * 10^s), half away from zero, as whole-number text: what Postgres numeric(p, s) keeps, in units of 10^-s. */
function toUnits(t: string, s: number): string {
    const [whole, fraction] = splitNumber(t);
    const all = whole + fraction;
    const k = whole.length + s; // digits of R before any carry
    if (k < 0) return "0";
    const kept = all.slice(0, k).padEnd(k, "0");
    return signed(t[0] === "-", k < all.length && all[k] >= "5" ? increment(kept) : kept);
}

/** Whether t is a multiple of 10^-s: only zeros past the digits toUnits keeps. */
function isMultiple(t: string, s: number): boolean {
    const [whole, fraction] = splitNumber(t);
    return /^0*$/.test((whole + fraction).slice(Math.max(0, whole.length + s)));
}

/** Whole-number text without leading zeros; a zero has no sign. */
function signed(negative: boolean, digits: string): string {
    let i = 0;
    while (i < digits.length && digits[i] === "0") i++;
    return i === digits.length ? "0" : (negative ? "-" : "") + digits.slice(i);
}

/** `digits` plus one. */
function increment(digits: string): string {
    let i = digits.length - 1;
    while (i >= 0 && digits[i] === "9") i--;
    const zeros = "0".repeat(digits.length - 1 - i);
    return i < 0 ? "1" + zeros : digits.slice(0, i) + String(Number(digits[i]) + 1) + zeros;
}

/** The whole number next to `t` (from toUnits), up or down. */
function nextUnit(t: string, up: boolean): string {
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
function badLimits(type: Scalar<unknown>, settings: Readonly<Record<string, unknown>>): string[][] {
    const low = Object.hasOwn(settings, "gt") ? "gt" : "gte";
    const high = Object.hasOwn(settings, "lt") ? "lt" : "lte";
    const sides = [low, high].filter((k) => Object.hasOwn(settings, k));
    if (sides.length === 0) return [];
    const both = sides.length === 2;
    const pair = [high, low, "scale", "precision"];
    const open = low === "gt" || high === "lt";
    if (type["kind"] === "number") {
        const as = (v: unknown): number => (type.name === SINGLE ? Math.fround(v as number) : (v as number));
        return both && (as(settings[low]) > as(settings[high]) || (open && as(settings[low]) === as(settings[high]))) ? [pair] : [];
    }
    const whole = type["whole"];
    const precision = settings.precision as number | undefined;
    const scale = (settings.scale as number | undefined) ?? 0;
    if (!whole && precision === undefined) {
        const c = both ? compareNumbers(settings[low] as string, settings[high] as string) : -1;
        return c > 0 || (open && c === 0) ? [pair] : [];
    }
    const step = whole ? Math.min(scale, 0) : scale; // values are multiples of 10^-step
    const wrong: string[][] = [];
    const ends: string[] = [];
    for (const side of sides) {
        const text = String(settings[side]);
        let units = toUnits(text, step);
        if (side === "gt" || side === "lt") units = nextUnit(units, side === "gt");
        ends.push(units);
        // How long the end is in units of 10^-scale, as numeric(precision, scale) counts it.
        const digits = units === "0" ? 0 : units.replace("-", "").length + scale - step;
        const value = units === "0" ? units : units + "0".repeat(whole ? -step : 0);
        const inType = !whole || !(type["run"](type["kind"] === "text" ? value : Number(value)) instanceof Failure);
        if (!isMultiple(text, step) || (precision !== undefined && digits > precision) || !inType) wrong.push([side, "scale", "precision"]);
    }
    if (wrong.length === 0 && both && compareNumbers(ends[0], ends[1]) > 0) wrong.push(pair);
    return wrong;
}

/** Whether `s` is empty or only white space. */
function isBlank(s: string): boolean {
    for (let i = 0; i < s.length; i++) if (!isWhiteSpace(s.charCodeAt(i))) return false;
    return true;
}

/** Whether the clean value `v` of the field `f` keeps its limit `name`. */
function keeps(f: ModelField, name: string, limit: number | string, v: unknown): boolean {
    switch (name) {
        case "min_length": return longerThan(v as string, (limit as number) - 1);
        case "max_length": return !longerThan(v as string, limit as number);
        case "blank": return !isBlank(v as string);
        case "min_items": return (v as readonly unknown[]).length >= (limit as number);
        case "max_items": return (v as readonly unknown[]).length <= (limit as number);
        case "min_keys": return Object.keys(v as object).length >= (limit as number);
        case "max_keys": return Object.keys(v as object).length <= (limit as number);
    }
    let c: number;
    if (typeof limit === "number") {
        c = (f.type as Scalar<unknown>).name === SINGLE ? Math.fround(v as number) - Math.fround(limit) : (v as number) - limit;
    // With a precision Postgres rounds first, so an open limit is held against the rounded value: 0.001 is more than 0,
    // but is kept as 0.00. (A value within `gte` or `lte` can't be rounded out of it: the limit is a multiple too.)
    } else if (f.precision !== null && (name === "gt" || name === "lt")) c = compareNumbers(toUnits(v as string, f.scale), toUnits(limit, f.scale));
    else c = compareNumbers(v as string, limit);
    return name === "gt" ? c > 0 : name === "gte" ? c >= 0 : name === "lt" ? c < 0 : c <= 0;
}

/**
 * A resolved field: kind "type" (a scalar and its settings), "model" (a full model name), "array" (`items`) or
 * LINK_KEYWORD (`to`, the full name of the table it points at; its value is an id, checked by `type`, the ID_TYPE scalar).
 */
class ModelField {
    readonly kind: "type" | "model" | "array" | typeof LINK_KEYWORD;
    readonly nullable: boolean;
    readonly type: Scalar<unknown> | null;
    readonly settings: Readonly<Record<string, unknown>> | null;
    /** The set of `values`, built once per written list and shared by its copies. */
    readonly allowed: ReadonlySet<unknown> | null;
    readonly model: string;
    readonly items: ModelField | null;
    /** A link's target (null only on the base a link is built from), and whether it's many-to-many or one-to-one. */
    readonly to: string | null;
    readonly many: boolean;
    readonly one: boolean;
    /** The loaded Model named `model`, bound once the file has loaded. */
    target: Model | null = null;
    // The settings validate reads, unpacked once here.
    readonly values: readonly string[] | null;
    readonly precision: number | null;
    readonly scale: number;
    /** The limits among the settings, by name. */
    readonly limits: readonly (readonly [string, number | string])[];
    /** Whether validate has any setting to check after the type's own: a plain field skips those reads. */
    readonly limited: boolean;

    constructor(kind: "type" | "model" | "array" | typeof LINK_KEYWORD, nullable: boolean, type: Scalar<unknown> | null, settings: Readonly<Record<string, unknown>> | null,
        allowed: ReadonlySet<unknown> | null, model: string, items: ModelField | null, to: string | null = null, many = false, one = false) {
        this.kind = kind;
        this.nullable = nullable;
        this.type = type;
        this.settings = settings;
        this.allowed = allowed;
        this.model = model;
        this.items = items;
        this.to = to;
        this.many = many;
        this.one = one;
        const s: Readonly<Record<string, unknown>> = settings ?? {};
        this.values = Object.hasOwn(s, "values") ? (s.values as readonly string[]) : null;
        this.precision = Object.hasOwn(s, "precision") ? (s.precision as number) : null;
        this.scale = Object.hasOwn(s, "scale") ? (s.scale as number) : 0;
        this.limits = LIMITS.filter((name) => Object.hasOwn(s, name)).map((name) => [name, s[name] as number | string]);
        this.limited = this.limits.length > 0 || this.values !== null || this.precision !== null;
    }
}

/**
 * One resolved field of a model, from `Model.fields()`. `typeName` is a type's name, `array`, `link`, or an embedded
 * model's full name. `settings` holds those that apply, copied ones included. `items` is an array's entry, and `to` a
 * link's target (a full name).
 */
export type Field = {
    readonly typeName: string;
    readonly nullable: boolean;
    readonly settings: Readonly<Record<string, unknown>>;
    readonly items: Field | null;
    readonly to: string | null;
    readonly many: boolean;
    readonly one: boolean;
};

/** `f` as `Model.fields()` shows it, holding copies. */
function publicField(f: ModelField): Field {
    const settings: Record<string, unknown> = { ...f.settings };
    if (f.values) settings.values = [...f.values];
    return {
        typeName: f.kind === "type" ? (f.type as Scalar<unknown>).name : f.kind === "model" ? f.model : f.kind,
        nullable: f.nullable,
        settings,
        items: f.items && publicField(f.items),
        to: f.to,
        many: f.many,
        one: f.one,
    };
}

/** What a written field names: a type, a model, another field it copies, or a link (LINK_KEYWORD). */
type Ref = { readonly kind: "type"; readonly type: Scalar<unknown> }
    | { readonly kind: "model"; readonly target: ModelNode }
    | { readonly kind: "field"; readonly target: Def }
    | { readonly kind: typeof LINK_KEYWORD };

/** A written field, or an `items` definition (linked to its parent instead of copying the path), during load. */
class Def {
    readonly isModel = false;
    readonly segments: readonly Segment[] | null;
    readonly up: Def | null;
    readonly raw: unknown;
    readonly domain: string;
    readonly owner: ModelNode; // the model it's written in
    ref: Ref | null = null;
    items: Def | null = null;
    field: ModelField | null = null;
    leaf: ModelNode | null = null; // the model this field nests, through any `items`
    arrays = 0; // how many `items` levels lie on the way to it
    failed = false;
    index = -1;
    low = -1;
    onStack = false;
    done = false;
    selfLoop = false;

    constructor(segments: readonly Segment[] | null, raw: unknown, domain: string, owner: ModelNode, up: Def | null) {
        this.segments = segments;
        this.raw = raw;
        this.domain = domain;
        this.owner = owner;
        this.up = up;
    }

    /** The segments, built only for a problem, so a deep `items` chain stays linear. */
    path(...extra: Segment[]): Segment[] {
        let tail = 0;
        let d: Def = this;
        while (d.up !== null) {
            tail++;
            d = d.up;
        }
        const out: Segment[] = [...(d.segments as readonly Segment[])];
        for (let i = 0; i < tail; i++) out.push("items");
        out.push(...extra);
        return out;
    }
}

/** A model during load. */
class ModelNode {
    readonly isModel = true;
    readonly name: string;
    readonly fields = new Map<string, Def>();
    readonly list: Def[] = [];
    /** Null once a bad KIND_KEY is reported: it fits everywhere, so using the model reports nothing more. */
    kind: ModelKind | null = ModelKind.Table;
    index = -1;
    low = -1;
    onStack = false;
    done = false;
    selfLoop = false;

    constructor(name: string) {
        this.name = name;
    }
}

/** One frame of the explicit Tarjan stack: a node and how many of its edges it has followed. */
type Frame = { readonly node: Def | ModelNode; step: number };

/** One load of a models file: the steps of dev/lib/models.mjs loadModels, in order. */
class Loader {
    readonly problems: Located[] = [];
    readonly nodes = new Map<string, ModelNode>(); // "domain:model" -> model node
    readonly defs: Def[] = []; // every written field, in file order
    readonly fields: ModelField[] = []; // every field resolve built, `items` included: models() binds their targets
    readonly cat: Catalogue;

    constructor(data: Record<string, unknown>, cat: Catalogue) {
        this.cat = cat;
        this.names(data);
        for (const d of this.defs) this.parse(d);
        this.resolveAll();
        this.depths();
    }

    private report(segments: readonly Segment[], code: string, params: Record<string, unknown> = {}): void {
        this.problems.push(locate(segments, code, params));
    }

    /** 1. Names. A badly named entry is reported and its content isn't examined. */
    private names(data: Record<string, unknown>): void {
        const rx = this.cat.name;
        for (const [d, domain] of Object.entries(data)) {
            if (d === "$schema" || d === DB_KEY) continue;
            if (!rx.test(d)) { this.report([d], "bad_name"); continue; }
            if (!isObject(domain)) { this.report([d], "not_object"); continue; }
            for (const [m, fields] of Object.entries(domain)) {
                if (!rx.test(m)) { this.report([d, m], "bad_name"); continue; }
                if (m === LINK_KEYWORD) { this.report([d, m], "reserved"); continue; }
                if (typeNamed(m) !== undefined) { this.report([d, m], "type_name"); continue; }
                if (!isObject(fields)) { this.report([d, m], "not_object"); continue; }
                const node = new ModelNode(`${d}:${m}`);
                this.nodes.set(node.name, node);
                for (const [f, raw] of Object.entries(fields)) {
                    if (f === DB_KEY) continue;
                    if (f === KIND_KEY) {
                        node.kind = KINDS.includes(raw) ? (raw as ModelKind) : null;
                        if (node.kind === null) this.report([d, m, f], "bad_setting");
                        continue;
                    }
                    if (!rx.test(f)) { this.report([d, m, f], "bad_name"); continue; }
                    if (f === ID_FIELD) { this.report([d, m, f], "reserved"); continue; }
                    const df = new Def([d, m, f], raw, d, node, null);
                    node.fields.set(f, df);
                    node.list.push(df);
                    this.defs.push(df);
                }
            }
        }
    }

    /** 2. A reference, read once in the domain where it's written. Sets df.ref, or reports and leaves it null. */
    private parse(df: Def): void {
        const raw = df.raw;
        let written: string;
        if (typeof raw === "string") written = raw;
        else if (!isObject(raw)) return this.report(df.path(), "bad_setting");
        else if (Object.hasOwn(raw, "type") && typeof raw.type === "string") written = raw.type;
        else return this.report(df.path(), "missing_setting", { setting: "type" });
        if (written === LINK_KEYWORD) {
            df.ref = { kind: LINK_KEYWORD };
            return;
        }
        const m = this.cat.ref.exec(written);
        if (m === null) return this.report(df.path(), "unresolved");
        const [, domain, name, field] = m;
        const home = `${domain ?? df.domain}:${name}`;
        if (field !== undefined) {
            const target = this.nodes.get(home)?.fields.get(field);
            if (target === undefined) return this.report(df.path(), "unresolved");
            df.ref = { kind: "field", target };
            return;
        }
        const t = domain === undefined ? typeNamed(name) : undefined;
        const node = this.nodes.get(home);
        const alias = domain === undefined && t === undefined ? scalars.get(name) : undefined;
        if (t !== undefined) df.ref = { kind: "type", type: t };
        else if (node !== undefined) df.ref = { kind: "model", target: node };
        else if (alias !== undefined) this.report(df.path(), "alias", { canonical: alias.name });
        else this.report(df.path(), "unresolved");
    }

    private takesItems(v: Def): boolean {
        const ref = v.ref;
        if (ref === null || !isObject(v.raw) || !Object.hasOwn(v.raw, "items")) return false;
        if (ref.kind === "type") return ref.type.name === "array";
        if (ref.kind !== "field") return false;
        const t = ref.target;
        return t.done && !t.failed && (t.field as ModelField).kind === "array";
    }

    /** The next node `frame`'s node points to, or null once it has no more. */
    private successor(frame: Frame): Def | ModelNode | null {
        const v = frame.node;
        if (v.isModel) return frame.step < v.list.length ? v.list[frame.step++] : null;
        while (frame.step < 2) {
            const step = frame.step++;
            if (step === 0 && v.ref !== null && (v.ref.kind === "model" || v.ref.kind === "field")) return v.ref.target;
            if (step === 1 && this.takesItems(v)) {
                const items = new Def(null, (v.raw as Record<string, unknown>).items, v.domain, v.owner, v);
                v.items = items;
                this.parse(items);
                return items;
            }
        }
        return null;
    }

    /**
     * 3. Resolution and cycles in one pass: Tarjan's strongly connected components over written fields and models,
     * with an explicit stack. Edges: a model reference -> that model; a model -> its fields; a field reference ->
     * the field it copies; an array field -> its `items`. A link is no edge: its value is an id, not the target's
     * contents. A field's settings, `items` included, are read only once its type resolves, so `items` is an edge
     * only when the resolved type is an array. Components finish dependencies-first, so each field resolves exactly
     * once, after what it copies.
     */
    private resolveAll(): void {
        let counter = 0;
        const stack: (Def | ModelNode)[] = [];
        const calls: Frame[] = [];
        const enter = (v: Def | ModelNode): void => {
            v.index = v.low = counter++;
            v.onStack = true;
            stack.push(v);
            calls.push({ node: v, step: 0 });
        };
        for (const root of this.defs) {
            if (root.index >= 0) continue;
            enter(root);
            while (calls.length) {
                const frame = calls[calls.length - 1];
                const v = frame.node;
                const w = this.successor(frame);
                if (w !== null) {
                    if (w.index < 0) enter(w);
                    else if (w.onStack) {
                        v.low = Math.min(v.low, w.index);
                        if (w === v) v.selfLoop = true;
                    }
                    continue;
                }
                calls.pop();
                if (calls.length) {
                    const up = calls[calls.length - 1].node;
                    up.low = Math.min(up.low, v.low);
                }
                if (v.low !== v.index) continue;
                const component: (Def | ModelNode)[] = [];
                let u: Def | ModelNode;
                do {
                    u = stack.pop() as Def | ModelNode;
                    u.onStack = false;
                    u.done = true;
                    component.push(u);
                } while (u !== v);
                if (component.length > 1 || v.selfLoop) {
                    // A cycle: every field on it fails; the problem is reported at each reference on it.
                    for (const n of component) {
                        if (n.isModel) continue;
                        n.failed = true;
                        if ((n.ref as Ref).kind !== "type") this.report(n.path(), "cycle");
                    }
                } else if (!v.isModel) this.resolve(v);
            }
        }
    }

    /** Builds v.field from its resolved type plus the settings written next to it, or marks v failed. */
    private resolve(v: Def): void {
        const ref = v.ref;
        if (ref === null || (ref.kind === "field" && ref.target.failed)) {
            v.failed = true;
            return;
        }
        const base: ModelField = ref.kind === "field" ? (ref.target.field as ModelField)
            : ref.kind === LINK_KEYWORD ? new ModelField(LINK_KEYWORD, false, this.cat.id.type, null, null, "", null)
            : ref.kind === "model" ? new ModelField("model", false, null, null, null, ref.target.name, null)
            : ref.type.name === "array" ? new ModelField("array", false, null, {}, null, "", null)
            : new ModelField("type", false, ref.type, {}, null, "", null);
        const link = base.kind === LINK_KEYWORD;
        // A list of links is `many: true`, never an array of links.
        if (link && v.up !== null) {
            this.report(v.path(), "misplaced");
            v.failed = true;
            return;
        }
        const type = base.kind === "type" ? base.type : null;
        // The settings by the word a file writes for each: `max` is max_length on text and max_items on a list.
        const named = this.cat.settings.get(type !== null ? type.name : base.kind === "array" ? "array" : "") ?? new Map<string, string>();
        const taken = (key: string): boolean => named.has(key) || (base.kind === "array" && key === "items") || (link && LINK_SETTINGS.includes(key));
        const written: Record<string, unknown> = isObject(v.raw) ? v.raw : {};
        const settings: Record<string, unknown> | null = base.settings !== null ? { ...base.settings } : null;
        let nullable = base.nullable;
        let items = base.items;
        let valueSet = base.allowed;
        let to = base.to;
        let many = base.many;
        let one = base.one;
        let failed = false;
        const before = this.problems.length;
        // What this field uses directly: the model it embeds, or the one whose field it copies. What a copy embeds
        // was checked at its source, and a chain of copies out of a virtual model fails where it leaves it.
        const used = ref.kind === "model" ? ref.target : ref.kind === "field" ? ref.target.owner : null;
        const stored = v.owner.kind === ModelKind.Table || v.owner.kind === ModelKind.Embedded;
        if (stored && used?.kind === ModelKind.Virtual) this.report(v.path(), "virtual_stored");
        // Only an embedded model goes inside another (DDD's aggregate rule), or a virtual one inside a virtual one.
        else if (ref.kind === "model" && ref.target.kind === ModelKind.Table) this.report(v.path(), "not_embedded");
        for (const key of Object.keys(written)) {
            if (key === "type" || (key === DB_KEY && v.up === null)) continue;
            if (key === "nullable") {
                nullable = (this.checkSetting(null, v, key, key) as boolean | undefined) ?? nullable;
            } else if (!taken(key)) this.report(v.path(key), "unknown_setting");
            else if (key === "items") {
                const own = v.items as Def;
                if (own.failed) failed = true;
                else items = own.field;
            } else if (key === "to") to = this.linkTarget(v) ?? to;
            else if (link) {
                const flag = written[key];
                if (typeof flag !== "boolean") this.report(v.path(key), "bad_setting");
                else if (key === "many") many = flag;
                else one = flag;
            } else {
                const name = named.get(key) as string;
                const value = this.checkSetting(type, v, key, name);
                if (value === undefined) continue;
                if (name === "values") valueSet = new Set(value as unknown[]);
                (settings as Record<string, unknown>)[name] = value;
                // A copy that writes `gt` leaves out the `gte` it would have copied, and so on.
                const twin = TWINS[name];
                if (twin !== undefined && !Object.hasOwn(written, twin)) delete (settings as Record<string, unknown>)[twin];
            }
        }
        // A written setting counts as present even when its value was refused, so it isn't also reported missing.
        const has = (key: string): boolean => Object.hasOwn(written, key) || (settings !== null && Object.hasOwn(base.settings as object, key));
        if (base.kind === "array" && items === null && !has("items")) this.report(v.path(), "missing_setting", { setting: "items" });
        if (type !== null && type.name === "enum" && !has("values")) this.report(v.path(), "missing_setting", { setting: "values" });
        if (named.has("scale") && has("scale") && !has("precision")) this.report(v.path("scale"), "missing_setting", { setting: "precision" });
        if (link && to === null && !has("to")) this.report(v.path(), "missing_setting", { setting: "to" });
        // Judged on the result, and reported on whichever of the two is written here (`one` if both are).
        if (many && one) {
            if (Object.hasOwn(written, "one")) this.report(v.path("one"), "conflicting_setting", { setting: "many" });
            else this.report(v.path("many"), "conflicting_setting", { setting: "one" });
        }
        for (const [open, closed] of [["gt", "gte"], ["lt", "lte"]]) {
            if (named.has(open) && Object.hasOwn(written, open) && Object.hasOwn(written, closed)) this.report(v.path(closed), "conflicting_setting", { setting: open });
        }
        // Judged on the result too, and only once each setting is right by itself.
        if (settings !== null && !failed && this.problems.length === before) {
            for (const [low, high] of COUNTS) {
                if ((settings[low] as number) > (settings[high] as number)) this.report(v.path(Object.hasOwn(written, "max") ? "max" : "min"), "bad_setting");
            }
            // A limit no value can meet: on whichever setting written here makes it so.
            for (const keys of type !== null ? badLimits(type, settings) : []) this.report(v.path(keys.find((k) => Object.hasOwn(written, k)) as string), "bad_setting");
        }
        if (failed || this.problems.length > before) {
            v.failed = true;
            return;
        }
        v.field = type !== null ? new ModelField("type", nullable, type, settings, valueSet, "", null)
            : base.kind === "array" ? new ModelField("array", nullable, null, settings, null, "", items)
            : link ? new ModelField(LINK_KEYWORD, nullable, base.type, null, null, "", null, to, many, one)
            : new ModelField("model", nullable, null, null, null, base.model, null);
        this.fields.push(v.field);
        // The model this field nests, through any `items` (an edge of the nesting graph), and how many `items`
        // levels lie on the way: each counts toward the depth limit like a model.
        const from: Def | null = ref.kind === "model" ? null
            : base.kind === "array" ? (items === base.items ? (ref.kind === "field" ? ref.target : null) : v.items)
            : ref.kind === "field" ? ref.target : null;
        v.leaf = ref.kind === "model" ? ref.target : from !== null ? from.leaf : null;
        v.arrays = from === null ? 0 : from === v.items ? 1 + from.arrays : from.arrays;
    }

    /**
     * The full name of the table v's written `to` names, resolved in the domain where it's written, or null once
     * reported. A field part is `not_table` whether or not that field exists.
     */
    private linkTarget(v: Def): string | null {
        const value = (v.raw as Record<string, unknown>).to;
        const m = typeof value === "string" ? this.cat.ref.exec(value) : null;
        let code: string;
        if (typeof value !== "string") code = "bad_setting";
        else if (m === null) code = "unresolved";
        else {
            const [, domain, name, field] = m;
            const home = `${domain ?? v.domain}:${name}`;
            const target = this.nodes.get(home);
            if (field === undefined && target !== undefined && (target.kind === ModelKind.Table || target.kind === null)) return home;
            const notTable = field !== undefined || target !== undefined || (domain === undefined && typeNamed(name) !== undefined);
            code = notTable ? "not_table" : "unresolved";
        }
        this.report(v.path("to"), code);
        return null;
    }

    /**
     * Checks the value v's `key` holds against the PARAM_RULES rule of the setting `name`: the value to keep (a list is
     * copied, so the loaded models never alias the caller's data), or undefined once reported.
     */
    private checkSetting(type: Scalar<unknown> | null, v: Def, key: string, name: string): unknown {
        const rule = PARAM_RULES[name];
        const value = (v.raw as Record<string, unknown>)[key];
        if (rule.kind === "value") {
            const limit = limitOf(type as Scalar<unknown>, value);
            if (limit === undefined) this.report(v.path(key), "bad_setting");
            return limit;
        }
        let ok: boolean;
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
                const seen = new Set<string>();
                const most = rule.maxItemBytes;
                (value as unknown[]).forEach((entry, i) => {
                    if (typeof entry === "string" && (type as Scalar<unknown>)["run"](entry) === entry && (most === null || utf8Length(entry) <= most)
                        && !seen.has(entry)) seen.add(entry);
                    else {
                        this.report(v.path(key, i), "bad_setting");
                        ok = false;
                    }
                });
                return ok ? [...value as unknown[]] : undefined;
            }
        } else throw new Error(`Setting "${key}" has unknown kind "${(rule as ParamRule).kind}"`);
        if (!ok) this.report(v.path(key), "bad_setting");
        return ok ? value : undefined;
    }

    /**
     * 4. Nesting depth: the longest chain of levels, where each model and each `items` is one level (acyclic now:
     * fields on cycles failed above). Post-order with an explicit stack. A model of plain fields has depth 1; a
     * field adds its `items` levels plus the depth of the model it nests.
     */
    private depths(): void {
        const depth = new Map<ModelNode, number>();
        const fieldDepth = (d: Def): number => d.arrays + (d.leaf === null ? 0 : (depth.get(d.leaf) as number));
        for (const start of this.nodes.values()) {
            if (depth.has(start)) continue;
            const calls: { readonly model: ModelNode; i: number; d: number }[] = [{ model: start, i: 0, d: 1 }];
            const open = new Set<ModelNode>([start]);
            while (calls.length) {
                const frame = calls[calls.length - 1];
                if (frame.i < frame.model.list.length) {
                    const d = frame.model.list[frame.i];
                    const leaf = d.leaf;
                    if (leaf !== null && !depth.has(leaf)) {
                        // Visit the nested model first, then come back to this field.
                        if (open.has(leaf)) throw new Error(`Model cycle through "${leaf.name}" survived resolution`);
                        open.add(leaf);
                        calls.push({ model: leaf, i: 0, d: 1 });
                        continue;
                    }
                    frame.i++;
                    if (!d.failed) frame.d = Math.max(frame.d, 1 + fieldDepth(d));
                    continue;
                }
                calls.pop();
                open.delete(frame.model);
                depth.set(frame.model, frame.d);
            }
        }
        // Reported once per too-deep chain: at the outermost too-deep model, on each field that makes it too deep.
        const deep = [...this.nodes.values()].filter((m) => (depth.get(m) as number) > MAX_DEPTH);
        const inner = new Set<ModelNode>();
        for (const m of deep) for (const d of m.list) if (d.leaf !== null && (depth.get(d.leaf) as number) > MAX_DEPTH) inner.add(d.leaf);
        for (const m of deep) {
            if (inner.has(m)) continue;
            for (const d of m.list) if (!d.failed && 1 + fieldDepth(d) > MAX_DEPTH) this.report(d.segments as readonly Segment[], "too_deep", { max: MAX_DEPTH });
        }
    }
}

/** A location: a link to its parent, so a deep value costs O(1); the segments are built only for a problem. */
type Loc = { readonly up: Loc | null; readonly seg: Segment };

/** isValid found a problem: nothing more needs checking. */
const STOP = Symbol("stop");

/** One model of a loaded models file: `validate(payload)`, `isValid(payload)` and `patch(payload)`. Only `scalars.models()` builds one. */
export class Model {
    readonly name: string;
    readonly kind: ModelKind;
    private readonly byName: ReadonlyMap<string, ModelField>;
    /**
     * [name, field, shadows] in declared order, built once, not per payload. `shadows` marks a name Object.prototype
     * also has (`constructor`): its output key is defined, since a plain assignment would hit the inherited one.
     */
    private readonly entries: readonly (readonly [string, ModelField, boolean])[];

    constructor(key: typeof INTERNAL, name: string, kind: ModelKind, fields: ReadonlyMap<string, ModelField>) {
        internalOnly(key, "Model");
        this.name = name;
        this.kind = kind;
        this.byName = fields;
        this.entries = [...fields].map(([f, field]) => [f, field, Object.hasOwn(Object.prototype, f)] as const);
    }

    /**
     * Every field by name, resolved, in name order. A table's implicit `id` is one of them; an embedded model is
     * named, not expanded. The result is a copy: changing it changes nothing in the model.
     */
    fields(): ReadonlyMap<string, Field> {
        const names = [...this.byName.keys()].sort(compareText);
        return new Map(names.map((name) => [name, publicField(this.byName.get(name) as ModelField)]));
    }

    /**
     * The cleaned payload (declared keys only, normalized values, a missing nullable key as null), or throws
     * ModelError listing every problem, sorted.
     */
    validate(payload: unknown): Record<string, unknown> {
        const problems: Located[] = [];
        const out = walkRoot(this, payload, problems);
        if (problems.length) throw new ModelError(sorted(problems));
        return out as Record<string, unknown>;
    }

    /** True exactly when `validate(payload)` would succeed. Stops at the first problem. */
    isValid(payload: unknown): boolean {
        try {
            walkRoot(this, payload, null);
        } catch (e) {
            if (e === STOP) return false;
            throw e;
        }
        return true;
    }

    /**
     * A partial update (RFC 7396 JSON Merge Patch, top level): only the keys sent, cleaned. A missing key is left
     * alone, null clears the field (refused unless it's nullable), an unknown key is an error, and a value sent is
     * checked whole, an embedded value included. Throws ModelError listing every problem, sorted.
     */
    patch(payload: unknown): Record<string, unknown> {
        const problems: Located[] = [];
        const out = walkRoot(this, payload, problems, true);
        if (problems.length) throw new ModelError(sorted(problems));
        return out as Record<string, unknown>;
    }
}

/** Records a problem at `at`; with no list (isValid), stops the walk instead. */
function report(problems: Located[] | null, at: Loc | null, code: string, params: Record<string, unknown> = {}, message?: string): void {
    if (problems === null) throw STOP;
    const segments: Segment[] = [];
    for (let l = at; l !== null; l = l.up) segments.push(l.seg);
    problems.push(locate(segments.reverse(), code, params, message));
}

function walkRoot(model: Model, payload: unknown, problems: Located[] | null, partial = false): unknown {
    if (!isObject(payload)) {
        report(problems, null, "not_object");
        return null;
    }
    return walkObject(model, payload, null, problems, partial);
}

/**
 * The cleaned `v`, which sits at segment `seg` under location `up` (the root: null and undefined). Its own location
 * link is made only when it's needed: for a problem, or as the parent of its entries. Recursion follows the models,
 * at most MAX_DEPTH levels, never the input.
 */
function walk(f: ModelField, v: unknown, up: Loc | null, seg: Segment | undefined, problems: Located[] | null): unknown {
    if (v === null || v === undefined) {
        if (!f.nullable) report(problems, seg === undefined ? up : { up, seg }, "required");
        return null;
    }
    // A link without `many` is checked exactly as a field of its id type.
    if (f.kind === "type" || (f.kind === LINK_KEYWORD && !f.many)) {
        const t = f.type as Scalar<unknown>;
        const r = t["run"](v);
        if (r instanceof Failure) {
            reportFailure(problems, seg === undefined ? up : { up, seg }, t, r, f.kind === LINK_KEYWORD);
            return null;
        }
        if (f.limited) {
            for (const [name, limit] of f.limits) if (!keeps(f, name, limit, r)) report(problems, seg === undefined ? up : { up, seg }, name, name === "blank" ? { type: t.name } : { type: t.name, limit });
            if (f.allowed !== null && !f.allowed.has(r)) report(problems, seg === undefined ? up : { up, seg }, "not_allowed", { type: t.name, values: [...(f.values as readonly string[])] });
            if (f.precision !== null && !fitsNumeric(r as string, f.precision, f.scale)) {
                report(problems, seg === undefined ? up : { up, seg }, "too_many_digits", { type: t.name, precision: f.precision, scale: f.scale });
            }
        }
        return r;
    }
    // A container's own link is the parent of its entries' links.
    const at = seg === undefined ? up : { up, seg };
    if (f.kind === LINK_KEYWORD) return walkIds(f.type as Scalar<unknown>, v, at, problems);
    if (f.kind === "model") {
        if (!isObject(v)) {
            report(problems, at, "not_object");
            return null;
        }
        return walkObject(f.target as Model, v, at, problems, false);
    }
    if (!Array.isArray(v)) {
        report(problems, at, "not_list");
        return null;
    }
    for (const [name, limit] of f.limits) if (!keeps(f, name, limit, v)) report(problems, at, name, { type: f.kind, limit });
    const items = f.items as ModelField;
    const out = new Array<unknown>(v.length);
    for (let i = 0; i < v.length; i++) out[i] = walk(items, v[i], at, i, problems);
    return out;
}

/** A value of `model` at `at`; `partial` (a patch's top level) visits only the keys sent. */
function walkObject(model: Model, v: Record<string, unknown>, at: Loc | null, problems: Located[] | null, partial: boolean): Record<string, unknown> {
    const fields = model["byName"];
    for (const k of Object.keys(v)) if (!fields.has(k)) report(problems, { up: at, seg: k }, "unknown_field");
    // A plain assignment runs [[Set]], which an inherited read-only `constructor` (a frozen Object.prototype)
    // refuses: a name Object.prototype has is defined instead. Field names match NAME, so none is "__proto__".
    const out: Record<string, unknown> = {};
    for (const [name, sub, shadows] of model["entries"]) {
        const sent = Object.hasOwn(v, name);
        if (partial && !sent) continue;
        const value = walk(sub, sent ? v[name] : undefined, at, name, problems);
        if (shadows) Object.defineProperty(out, name, { value, writable: true, enumerable: true, configurable: true });
        else out[name] = value;
    }
    return out;
}

/**
 * A scalar's failure: the reason is the code; a type-level too_long reads like the field's, with the type's limit as max.
 * A link given something not a string (the record itself, say) is not_id.
 */
function reportFailure(problems: Located[] | null, at: Loc | null, t: Scalar<unknown>, r: Failure, link: boolean): void {
    if (link && r.reason === Reason.WrongKind) return report(problems, at, "not_id", { type: t.name });
    const params = r.reason === Reason.TooLong ? { type: t.name, max: t["maxLen"] } : { type: t.name };
    report(problems, at, r.reason, params, t.error);
}

/** A `many` link's list of ids: each entry a leaf, never null, compared after cleaning so no id is listed twice. */
function walkIds(t: Scalar<unknown>, v: unknown, at: Loc | null, problems: Located[] | null): unknown {
    if (!Array.isArray(v)) {
        report(problems, at, "not_list");
        return null;
    }
    const out = new Array<unknown>(v.length);
    const seen = new Set<unknown>();
    for (let i = 0; i < v.length; i++) {
        const e: unknown = v[i];
        out[i] = null;
        if (e === null || e === undefined) {
            report(problems, { up: at, seg: i }, "required");
            continue;
        }
        const r = t["run"](e);
        if (r instanceof Failure) {
            reportFailure(problems, { up: at, seg: i }, t, r, true);
            continue;
        }
        if (seen.has(r)) report(problems, { up: at, seg: i }, "duplicate", { type: t.name });
        else seen.add(r);
        out[i] = r;
    }
    return out;
}

/**
 * Rejects exactly what Postgres numeric(p, s) refuses, in one pass over the cleaned text `t`
 * (`-?[0-9]+(\.[0-9]+)?`): R = round(|value| * 10^s), half away from zero, must have at most p digits.
 */
function fitsNumeric(t: string, p: number, s: number): boolean {
    const start = t[0] === "-" ? 1 : 0;
    const dot = t.indexOf(".", start);
    const intLen = (dot < 0 ? t.length : dot) - start;
    const n = t.length - start - (dot < 0 ? 0 : 1); // digits, the point left out
    const digitAt = (i: number): number => t.charCodeAt(start + i + (dot >= 0 && i >= intLen ? 1 : 0)) - 48;
    const k = intLen + s; // digits of the value R keeps
    if (k < 0) return true; // rounds to 0
    let z = 0; // the first nonzero digit
    while (z < n && digitAt(z) === 0) z++;
    const kept = Math.min(k, n);
    const width = z < kept ? k - z : 0; // digits of R before any carry (padding zeros count)
    const carry = k < n && digitAt(k) >= 5;
    let nines = k <= n; // padding zeros aren't 9s
    for (let i = z; nines && i < kept; i++) if (digitAt(i) !== 9) nines = false;
    return width + (carry && nines ? 1 : 0) <= p;
}

/** A loaded models file: `get("domain:model")` and `all`, every full name, sorted by code point. Only `scalars.models()` builds one. */
export class Models {
    readonly all: readonly string[];
    private readonly byName: ReadonlyMap<string, Model>;
    private static catalogue: Catalogue | undefined = undefined; // built on the first load

    constructor(key: typeof INTERNAL, byName: ReadonlyMap<string, Model>) {
        internalOnly(key, "Models");
        this.byName = byName;
        this.all = [...byName.keys()].sort(compareText);
    }

    /** The model by its full `domain:model` name, exactly; nothing found gives undefined. */
    get(name: string): Model | undefined {
        return typeof name === "string" ? this.byName.get(name) : undefined;
    }
}

/** The catalogue, built on the first load: the name patterns and the settings each type takes. */
function catalogue(): Catalogue {
    let cat = Models["catalogue"];
    if (cat === undefined) {
        const settings = new Map<string, ReadonlyMap<string, string>>();
        for (const t of scalars.all) settings.set(t.name, new Map(t.params.map((p) => [PARAM_RULES[p].written, p])));
        cat = {
            name: new RegExp(NAME_PATTERN),
            ref: new RegExp(REF_PATTERN),
            settings,
            id: new ModelField("type", true, typeNamed(ID_TYPE) as Scalar<unknown>, {}, null, "", null),
        };
        Models["catalogue"] = cat;
    }
    return cat;
}

/** Loads a models file (parsed JSON, never a path). Returns its Models, or throws ModelsError listing every problem, sorted. */
function loadModels(data: unknown): Models {
    if (!isObject(data)) throw new ModelsError(sorted([locate([], "not_object", {})]));
    const loaded = new Loader(data, catalogue());
    if (loaded.problems.length) throw new ModelsError(sorted(loaded.problems));
    const byName = new Map<string, Model>();
    for (const node of loaded.nodes.values()) {
        const fields = new Map<string, ModelField>();
        // A table's implicit id comes first: a uuid v7, missing or null until the record is saved.
        if (node.kind === ModelKind.Table) fields.set(ID_FIELD, loaded.cat.id);
        for (const [f, d] of node.fields) fields.set(f, d.field as ModelField);
        byName.set(node.name, new Model(INTERNAL, node.name, node.kind as ModelKind, fields));
    }
    // Each model field points at its Model once, here, so validate never looks a model up by name.
    for (const field of loaded.fields) if (field.kind === "model") field.target = byName.get(field.model) as Model;
    return new Models(INTERNAL, byName);
}
