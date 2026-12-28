// Emits dist/ts/scalars.ts: the hand-written engine (engine.ts, then models.ts) followed by one generated record per type.
// Also dist/ts/scalars.js, the same module compiled by the TypeScript compiler, for plain JavaScript and runtime import().
import ts from "typescript";
import { fail, header, readEngine } from "./common.mjs";
import { identifiers, metaFields, paramRules, pascal } from "./model.mjs";
import { DB_KEY, ID_FIELD, ID_TYPE, KIND_KEY, KIND_NOTES, LINK_KEYWORD, MAX_DEPTH, NAME, REF } from "../lib/models.mjs";

/** Names the engine defines on the `scalars` object, so no type may take them. */
export const RESERVED_TS = ["get", "all", "models", "__proto__"];

/** The hand-written engine: the scalars, then the models (which read `PARAM_RULES` and `ERRORS`, emitted below). */
const ENGINE = `${readEngine("engine.ts")}\n${readEngine("models.ts")}`;
/**
 * How scalars.ts becomes scalars.js: ES2022 like `check:ts`, kept an ES module, comments kept. The module's syntax is
 * erasable only, so the compiler removes the types and rewrites nothing else.
 */
const JS_OPTIONS = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
    verbatimModuleSyntax: true,
    useDefineForClassFields: true,
    newLine: ts.NewLineKind.LineFeed,
};

/** `body` (TypeScript) compiled to JavaScript by the TypeScript compiler. Fails the build on any diagnostic. */
function compile(body) {
    const out = ts.transpileModule(body, { compilerOptions: JS_OPTIONS, fileName: "scalars.ts", reportDiagnostics: true });
    const problems = out.diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "));
    return problems.length ? fail(`scalars.ts does not compile to JavaScript: ${problems.join("; ")}`) : out.outputText;
}

const NATIVE = { text: "string", integer: "number", number: "number", boolean: "boolean", object: "Record<string, unknown>", array: "unknown[]", any: "unknown" };

/** A TS literal for a JSON value. JSON text is valid TS, so every backslash survives. */
const lit = (v) => JSON.stringify(v);

/** The doc comment: `label — hint. details`, kept on one line and unable to close itself. */
const doc = (m) => `/** ${[`${m.label} — ${m.hint}.`, m.details].join(" ").replaceAll("*/", "*\\/").replace(/\s+/g, " ")} */`;

/** A fact's TS value: JSON, except the examples, which are an object literal. */
const value = (k, v) => (k === "examples" ? `{ valid: ${lit(v.valid)}, invalid: ${lit(v.invalid)} }` : lit(v));

function record(m, id) {
    const body = metaFields(m).map(([k, v]) => `        ${k}: ${value(k, v)},`).join("\n");
    return `    ${doc(m)}\n    ${lit(id)}: new Scalar<${NATIVE[m.kind]}>({\n${body}\n    }),`;
}

export function emitTypeScript(models, version, meta) {
    const ids = identifiers(models, "ts", RESERVED_TS);
    const top = header({
        file: "scalars.ts", source: "ts.mjs", version,
        requires: "Requires TypeScript >= 5.6 or Node >= 22.18 (tested on Node 24). Erasable syntax only. No dependencies.",
    });
    const names = `export type Name = ${models.map((m) => lit(m.name)).join(" | ")};`;
    const table = models.map((m) => record(m, ids.get(m.name))).join("\n");
    const every = models.map((m) => `scalars[${lit(ids.get(m.name))}]`).join(", ");
    const reasons = Object.entries(meta.reasons);
    const tables = `/** Why a value failed ($meta.reasons): the first rule the single pass trips, in this order. */
export const Reason = {
${reasons.map(([r, about]) => `    /** ${about} */\n    ${pascal(r)}: ${lit(r)},`).join("\n")}
} as const;
export type Reason = (typeof Reason)[keyof typeof Reason];

/** One failure per reason, so \`run\` allocates nothing to say "not valid". */
const FAIL = {
${reasons.map(([r]) => `    ${pascal(r)}: new Failure(Reason.${pascal(r)}),`).join("\n")}
} as const;

/** The limits of each setting in $meta.params. */
const PARAM_RULES: Readonly<Record<string, ParamRule>> = ${lit(paramRules(meta))};

/** The message template of each error code in $meta.errors. */
const ERRORS: Readonly<Record<string, string>> = ${lit(meta.errors)};

/** Nesting deeper than this, each model and each \`items\` one level, is refused at load. */
const MAX_DEPTH = ${MAX_DEPTH};
/** Every table's implicit field, and its type. */
const ID_FIELD = ${lit(ID_FIELD)};
const ID_TYPE = ${lit(ID_TYPE)};
/** The type of a link field. */
const LINK_KEYWORD = ${lit(LINK_KEYWORD)};
/** The key for a model's kind, and the key for whatever stores the models, never read here. */
const KIND_KEY = ${lit(KIND_KEY)};
const DB_KEY = ${lit(DB_KEY)};
/** What a model is for: \`Model.kind\`. */
export const ModelKind = {
${Object.entries(KIND_NOTES).map(([k, about]) => `    /** ${about} */\n    ${pascal(k)}: ${lit(k)},`).join("\n")}
} as const;
export type ModelKind = (typeof ModelKind)[keyof typeof ModelKind];
const KINDS: readonly unknown[] = Object.values(ModelKind);
/** A domain, model or field name, and a reference: [domain:]name[.field]. */
const NAME_PATTERN = ${lit(NAME.source)};
const REF_PATTERN = ${lit(REF.source)};
`;
    const body = `${ENGINE}
${tables}
${names}

/** Every type by name, plus \`get\` (name or alias), \`all\` and \`models\`. */
export const scalars = {
${table}
    /** Find a type by name or alias; spacing, hyphens and case are forgiven. Nothing found gives undefined. */
    get(word: Name | (string & {})): Scalar<unknown> | undefined {
        return find(word, scalars.all);
    },
    /** Loads a models file (parsed JSON, never a path). Returns its Models, or throws ModelsError listing every problem, sorted. */
    models(data: unknown): Models {
        return loadModels(data);
    },
    /** Every type, in catalogue order. */
    get all(): readonly Scalar<unknown>[] {
        return every;
    },
} as const;

const every: readonly Scalar<unknown>[] = [${every}];

export default scalars;
`;
    const js = header({
        file: "scalars.js", source: "ts.mjs", version, from: "dist/ts/scalars.ts",
        requires: `An ES2022 module for browsers and Node >= 22, compiled by TypeScript ${ts.version}. No dependencies.`,
    });
    return { "ts/scalars.ts": `${top}${body}`, "ts/scalars.js": `${js}${compile(body)}` };
}
