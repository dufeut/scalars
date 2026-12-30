# Models: a file of domains, models and fields (parsed JSON), loaded once, then payloads checked against a model.
# A port of dev/lib/models.mjs, the reference every engine copies. Load is O(file) and iterative: no recursion is
# driven by the input. Validate recurses, but load bounds a payload's depth at _MAX_DEPTH levels.

import struct as _struct
from typing import NamedTuple as _NamedTuple

# _MAX_DEPTH, the models keywords, _NAME_PATTERN and _REF_PATTERN are emitted after this file, from dev/lib/models.mjs.
_INTERNAL: Final = _Obj()  # the key only models() holds: a Model or Models built by hand would skip load's checks


def _internal_only(key: _Obj, what: str) -> None:
    """Refuses a constructor call from outside this module."""
    if key is not _INTERNAL:
        raise _b.TypeError(f"{what} is built by models(), not called directly")


class Problem(_NamedTuple):
    """One problem: an RFC 6901 `pointer`, a fixed `code`, the `params` the message needs, the English `message`."""

    pointer: str
    code: str
    params: dict[str, _Any]
    message: str


class Field(_NamedTuple):
    """One resolved field of a model, from `Model.fields()`. `type_name` is a type's name, `array`, `link`, or an
    embedded model's full name. `settings` holds those that apply, copied ones included. `items` is an array's entry,
    and `to` a link's target (a full name)."""

    type_name: str
    nullable: bool
    settings: dict[str, _Any]
    items: Field | None
    to: str | None
    many: bool
    one: bool


def _joined(problems: tuple[Problem, ...]) -> str:
    return "; ".join(f"{p.pointer}: {p.message}" for p in problems)


class ModelsError(_b.ValueError):
    """A models file was refused. `problems` lists every problem in it, sorted by location."""

    def __init__(self, problems: tuple[Problem, ...]) -> None:
        _b.super(ModelsError, self).__init__(_joined(problems))
        self.problems = problems


class ModelError(_b.ValueError):
    """A payload failed its model. `problems` lists every problem in it, sorted by location."""

    def __init__(self, problems: tuple[Problem, ...]) -> None:
        _b.super(ModelError, self).__init__(_joined(problems))
        self.problems = problems


def _escape(s: _Any) -> str:
    return _b.str(s).replace("~", "~0").replace("/", "~1")


_PLACEHOLDER: _re.Pattern[str] | None = None  # compiled on the first template that has a placeholder


def _fill(code: str, params: dict[str, _Any]) -> str:
    """The code's `_ERRORS` template with each `{name}` replaced: a list joined with ", ", anything else as text."""
    global _PLACEHOLDER
    template: str = _ERRORS[code]
    if "{" not in template:
        return template
    rx = _PLACEHOLDER
    if rx is None:
        rx = _PLACEHOLDER = _re.compile(r"\{([a-z_]+)\}")

    def one(m: _re.Match[str]) -> str:
        name = m.group(1)
        if name not in params:
            raise _b.KeyError(f'Code "{code}" needs param "{name}"')
        v = params[name]
        return ", ".join(_b.str(x) for x in v) if _b.isinstance(v, _b.list) else _number_text(v) if _b.isinstance(v, _b.float) else _b.str(v)

    return rx.sub(one, template)


def _problem(segments: list[_Any], code: str, params: dict[str, _Any], message: str | None = None) -> tuple[_Any, Problem]:
    """A problem at `segments` (keys and list indices), paired with the key its order needs: a key "10" and an index
    10 differ, which the pointer text can't tell. A code without a template (a reason like `pattern`) needs `message`."""
    if code in _ERRORS:
        message = _fill(code, params)
    elif not _b.isinstance(message, _b.str):
        raise _b.KeyError(f'Code "{code}" has no template, so it needs a message')
    pointer = "".join("/" + _escape(s) for s in segments)
    # Segment by segment: an index before a key, indices numerically, keys by code point (Python's str order); a
    # parent before its children (the shorter tuple first); then by code.
    key = (_b.tuple((0, s) if _b.type(s) is _b.int else (1, _b.str(s)) for s in segments), code)
    return key, Problem(pointer, code, params, message)


def _sorted(problems: list[tuple[_Any, Problem]]) -> tuple[Problem, ...]:
    problems.sort(key=lambda kp: kp[0])
    return _b.tuple(p for _, p in problems)


class _Catalogue:
    """Built on the first models() call, not at import: the name patterns and the settings each type takes."""

    __slots__ = ("name", "ref", "settings", "id_field")

    def __init__(self) -> None:
        # Used with fullmatch, not match: "$" would also accept a final "\n".
        self.name = _re.compile(_NAME_PATTERN)
        self.ref = _re.compile(_REF_PATTERN)
        self.settings: dict[str, dict[str, str]] = {}  # per type: the word a file writes -> the setting
        for t in all:  # the tuple of types, not the builtin
            self.settings[t.name] = {_PARAM_RULES[p]["written"]: p for p in t.params}  # type: ignore[misc]
        # Every table's implicit id field, shared by all of them.
        self.id_field = _Field("type", True, type=_type_named(_ID_TYPE), settings={})


_LINK_SETTINGS: Final = ("to", "many", "one")  # the settings a link takes besides `nullable`; models-only, like `items`


_catalogue: _Catalogue | None = None


def _type_named(name: str) -> Scalar[_Any] | None:
    """The type whose canonical name is exactly `name`, or None: get() forgives aliases, a models file doesn't."""
    found = get(name)
    return found if found is not None and found.name == name else None


def _is_integer(v: _Any) -> bool:
    if _b.isinstance(v, _b.bool):
        return False
    if _b.isinstance(v, _b.int):
        return True
    return _b.isinstance(v, _b.float) and _math.isfinite(v) and v.is_integer()


# The other limit on the same side, which a field can't have as well.
_TWINS: Final = {"gt": "gte", "gte": "gt", "lt": "lte", "lte": "lt"}
# The pairs of settings that count something: the fewest, the most.
_COUNTS: Final = (("min_length", "max_length"), ("min_items", "max_items"), ("min_keys", "max_keys"))
# The settings that limit a value, in the order validate looks at them.
_LIMITS: Final = ("min_length", "max_length", "min_items", "max_items", "min_keys", "max_keys", "blank", "gt", "gte", "lt", "lte")
_SAFE: Final = 2**53 - 1  # the largest whole number every JSON parser reads alike
# A float32 is compared as one: the nearest 32-bit number to 0.1 isn't the nearest 64-bit one.
_SINGLE: Final = "float32"


def _single(v: float) -> float:
    """The nearest 32-bit number; one too large for it is infinite."""
    try:
        return _struct.unpack("<f", _struct.pack("<f", v))[0]
    except _b.OverflowError:
        return _math.inf if v > 0 else -_math.inf


def _number_text(v: float) -> str:
    """A float as JavaScript writes it, so a message reads the same in every language: 0.1, 1e+21, 1.5e-7."""
    if v == 0:
        return "0"
    mantissa, _, exponent = _b.repr(_b.abs(v)).partition("e")
    whole, _, fraction = mantissa.partition(".")
    digits = whole + fraction
    point = _b.len(whole) + _b.int(exponent or 0)  # the value is 0.digits * 10^point
    point -= _b.len(digits) - _b.len(digits.lstrip("0"))
    digits = digits.strip("0")
    n = _b.len(digits)
    if n <= point <= 21:
        text = digits + "0" * (point - n)
    elif 0 < point <= 21:
        text = digits[:point] + "." + digits[point:]
    elif -6 < point <= 0:
        text = "0." + "0" * -point + digits
    else:
        text = digits[0] + ("." + digits[1:] if n > 1 else "") + f"e{point - 1:+d}"
    return "-" + text if v < 0 else text


def _is_whole(t: Scalar[_Any]) -> bool:
    """Whether a number type has whole values only; one that travels as text has a point in its pattern if not."""
    return "\\." not in t._pattern if t._kind == "text" else t._kind == "integer"  # type: ignore[operator]


def _limit_of(t: Scalar[_Any], value: _Any) -> _Any:
    """A `gt`, `gte`, `lt` or `lte` as kept: a clean value of `t`, or None when it isn't one."""
    # A type that travels as text also takes a whole number, as long as every JSON parser reads it alike.
    if t._kind == "text" and not _b.isinstance(value, _b.str):
        if not _is_integer(value) or _b.abs(value) > _SAFE:
            return None
        value = _b.str(_b.int(value))
    r = t._check(value)
    # Only text is cleaned; a float type rounds a whole number past 2^53 to a double, as every JSON parser does.
    if _b.isinstance(r, _Failure) or (t._kind == "text" and r != value):
        return None
    if t.name == _SINGLE:
        f = _single(r)
        if not _math.isfinite(f) or (f == 0) != (r == 0):
            return None
    if _b.isinstance(r, _b.float) and r.is_integer() and _b.abs(r) <= _SAFE:
        return _b.int(r)  # an integral float (3.0) is the integer it holds, and never -0
    return r


def _split_number(t: str) -> tuple[str, str]:
    """A number's digits before and after its point, its sign left out."""
    whole, _, fraction = t.removeprefix("-").partition(".")
    return whole, fraction


def _number_key(t: str) -> tuple[bool, str, str]:
    """A number's sign (True when negative) and digits without the zeros that say nothing; a zero is never negative."""
    whole, fraction = _split_number(t)
    whole = whole.lstrip("0")
    fraction = fraction.rstrip("0")
    return t[:1] == "-" and (whole != "" or fraction != ""), whole, fraction


def _compare_numbers(a: str, b: str) -> int:
    """Compares two numbers written as `-?[0-9]+(\\.[0-9]+)?` digit by digit: -1, 0 or 1. O(n), never through a float."""
    neg_a, whole_a, fraction_a = _number_key(a)
    neg_b, whole_b, fraction_b = _number_key(b)
    if neg_a != neg_b:
        return -1 if neg_a else 1
    x = (_b.len(whole_a), whole_a, fraction_a)
    y = (_b.len(whole_b), whole_b, fraction_b)
    if x == y:
        return 0
    return 1 if (x < y) == neg_a else -1


def _signed(negative: bool, digits: str) -> str:
    """Whole-number text without leading zeros; a zero has no sign."""
    digits = digits.lstrip("0")
    return "0" if digits == "" else "-" + digits if negative else digits


def _increment(digits: str) -> str:
    """`digits` plus one."""
    head = digits.rstrip("9")
    zeros = "0" * (_b.len(digits) - _b.len(head))
    return "1" + zeros if head == "" else head[:-1] + _b.str(_b.int(head[-1]) + 1) + zeros


def _to_units(t: str, s: int) -> str:
    """R = round(t * 10^s), half away from zero, as whole-number text: what Postgres numeric(p, s) keeps, in units of
    10^-s."""
    whole, fraction = _split_number(t)
    digits = whole + fraction
    k = _b.len(whole) + s  # digits of R before any carry
    if k < 0:
        return "0"
    kept = digits[:k].ljust(k, "0")
    return _signed(t[:1] == "-", _increment(kept) if k < _b.len(digits) and digits[k] >= "5" else kept)


def _is_multiple(t: str, s: int) -> bool:
    """Whether t is a multiple of 10^-s: only zeros past the digits _to_units keeps."""
    whole, fraction = _split_number(t)
    return (whole + fraction)[_b.max(0, _b.len(whole) + s) :].strip("0") == ""


def _next_unit(t: str, up: bool) -> str:
    """The whole number next to `t` (from _to_units), up or down."""
    if t == "0":
        return "1" if up else "-1"
    negative = t[0] == "-"
    digits = t[1:] if negative else t
    if negative != up:
        return _signed(negative, _increment(digits))
    head = digits.rstrip("0")
    return _signed(negative, head[:-1] + _b.str(_b.int(head[-1]) - 1) + "9" * (_b.len(digits) - _b.len(head)))


def _bad_limits(t: Scalar[_Any], settings: dict[str, _Any]) -> list[tuple[str, ...]]:
    """The limits of a number field that no value can meet, each as the settings that may be to blame, most likely
    first. A type with steps (whole numbers, or decimals with a precision) has a first and a last value inside its
    limits, so those two are what must fit the type, and each other."""
    low = "gt" if "gt" in settings else "gte"
    high = "lt" if "lt" in settings else "lte"
    sides = [k for k in (low, high) if k in settings]
    if not sides:
        return []
    both = _b.len(sides) == 2
    pair = (high, low, "scale", "precision")
    open_ = low == "gt" or high == "lt"
    if t._kind == "number":
        if not both:
            return []
        lo, hi = settings[low], settings[high]
        if t.name == _SINGLE:
            lo, hi = _single(lo), _single(hi)
        return [pair] if lo > hi or (open_ and lo == hi) else []
    whole = _is_whole(t)
    precision = settings.get("precision")
    scale = settings.get("scale", 0)
    if not whole and precision is None:
        c = _compare_numbers(settings[low], settings[high]) if both else -1
        return [pair] if c > 0 or (open_ and c == 0) else []
    step = _b.min(scale, 0) if whole else scale  # values are multiples of 10^-step
    wrong: list[tuple[str, ...]] = []
    ends: list[str] = []
    for side in sides:
        text = _b.str(settings[side])
        units = _to_units(text, step)
        if side in ("gt", "lt"):
            units = _next_unit(units, side == "gt")
        ends.append(units)
        # How long the end is in units of 10^-scale, as numeric(precision, scale) counts it.
        digits = 0 if units == "0" else _b.len(units.removeprefix("-")) + scale - step
        bad = not _is_multiple(text, step) or (precision is not None and digits > precision)
        if whole and not bad:
            value = units if units == "0" else units + "0" * -step
            bad = _b.isinstance(t._check(value if t._kind == "text" else _b.int(value)), _Failure)
        if bad:
            wrong.append((side, "scale", "precision"))
    if not wrong and both and _compare_numbers(ends[0], ends[1]) > 0:
        wrong.append(pair)
    return wrong


def _keeps(f: _Field, name: str, limit: _Any, v: _Any) -> bool:
    """Whether the clean value `v` of the field `f` keeps its limit `name`."""
    if name[:4] == "min_":  # a str's len counts code points
        return _b.len(v) >= limit
    if name[:4] == "max_":
        return _b.len(v) <= limit
    if name == "blank":
        return v.strip(_WS) != ""
    c: float
    if not _b.isinstance(limit, _b.str):
        if f.type.name == _SINGLE:  # type: ignore[union-attr]
            v, limit = _single(v), _single(limit)
        c = (v > limit) - (v < limit)
    elif f.precision is not None and name in ("gt", "lt"):
        # With a precision Postgres rounds first, so an open limit is held against the rounded value: 0.001 is more
        # than 0, but is kept as 0.00. (A value within `gte` or `lte` can't be rounded out of it: the limit is a
        # multiple too.)
        c = _compare_numbers(_to_units(v, f.scale), _to_units(limit, f.scale))
    else:
        c = _compare_numbers(v, limit)
    return c > 0 if name == "gt" else c >= 0 if name == "gte" else c < 0 if name == "lt" else c <= 0


class _Field:
    """A resolved field: kind "type" (a scalar and its settings), "model" (a full model name), "array" (`items`) or
    _LINK_KEYWORD (`to`, the full name of the table it points at; its value is an id, checked by `type`, the
    _ID_TYPE scalar). The settings validate reads are unpacked here once, at load."""

    __slots__ = ("kind", "nullable", "type", "settings", "allowed", "model", "target", "items", "to", "many", "one",
                 "limits", "values", "precision", "scale", "limited")

    def __init__(self, kind: str, nullable: bool, *, type: Scalar[_Any] | None = None, settings: dict[str, _Any] | None = None,
                 allowed: frozenset[str] | None = None, model: str = "", items: _Field | None = None,
                 to: str | None = None, many: bool = False, one: bool = False) -> None:
        self.kind = kind
        self.nullable = nullable
        self.type = type
        self.settings = settings
        self.allowed = allowed  # the set of `values`, built once per written list and shared by its copies
        self.model = model
        self.target: Model | None = None  # the loaded Model named `model`, bound once the file has loaded
        self.items = items
        # A link's target (None only on the base a link is built from), and whether it's many-to-many or one-to-one.
        self.to = to
        self.many = many
        self.one = one
        s = {} if settings is None else settings
        self.limits = _b.tuple((name, s[name]) for name in _LIMITS if name in s)
        self.values = s.get("values")
        self.precision = s.get("precision")
        self.scale = s.get("scale", 0)
        # Whether validate has any setting to check after the type's own: a plain field skips those reads.
        self.limited = _b.len(self.limits) > 0 or self.values is not None or self.precision is not None


def _public_field(f: _Field) -> Field:
    """`f` as `Model.fields()` shows it, holding copies."""
    settings = {k: _b.list(v) if _b.isinstance(v, _b.list) else v for k, v in (f.settings or {}).items()}
    name = f.type.name if f.kind == "type" and f.type is not None else f.model if f.kind == "model" else f.kind
    return Field(name, f.nullable, settings, None if f.items is None else _public_field(f.items), f.to, f.many, f.one)


class _Def:
    """A written field, or an `items` definition (linked to its parent instead of copying the path), during load."""

    __slots__ = ("segments", "up", "raw", "domain", "owner", "ref", "items", "field", "leaf", "arrays", "failed",
                 "index", "low", "on_stack", "done", "self_loop")
    is_model = False

    def __init__(self, segments: list[_Any] | None, raw: _Any, domain: str, owner: _Node, up: _Def | None = None) -> None:
        self.segments = segments
        self.up = up
        self.raw = raw
        self.domain = domain
        self.owner = owner  # the model it's written in
        # ("type", Scalar) | ("model", _Node) | ("field", _Def) | (_LINK_KEYWORD, None)
        self.ref: tuple[str, _Any] | None = None
        self.items: _Def | None = None
        self.field: _Field | None = None
        self.leaf: _Node | None = None  # the model this field nests, through any `items`
        self.arrays = 0  # how many `items` levels lie on the way to it
        self.failed = False
        self.index = -1
        self.low = -1
        self.on_stack = False
        self.done = False
        self.self_loop = False

    def path(self, *extra: _Any) -> list[_Any]:
        """The segments, built only for a problem, so a deep `items` chain stays linear."""
        tail = 0
        d = self
        while d.up is not None:
            tail += 1
            d = d.up
        return [*d.segments, *(["items"] * tail), *extra]  # type: ignore[misc]


class _Node:
    """A model during load."""

    __slots__ = ("name", "fields", "list", "kind", "index", "low", "on_stack", "done", "self_loop")
    is_model = True

    def __init__(self, name: str) -> None:
        self.name = name
        self.fields: dict[str, _Def] = {}
        self.list: list[_Def] = []
        # None once a bad _KIND_KEY is reported: it fits everywhere, so using the model reports nothing more.
        self.kind: str | None = ModelKind.TABLE
        self.index = -1
        self.low = -1
        self.on_stack = False
        self.done = False
        self.self_loop = False


class _Loader:
    """One load of a models file: the steps of dev/lib/models.mjs loadModels, in order."""

    def __init__(self, data: dict[_Any, _Any], cat: _Catalogue) -> None:
        self.cat = cat
        self.problems: list[tuple[_Any, Problem]] = []
        self.nodes: dict[str, _Node] = {}  # "domain:model" -> model node
        self.defs: list[_Def] = []  # every written field, in file order
        self.fields: list[_Field] = []  # every field resolve built, `items` included: models() binds their targets
        self.names(data)
        for d in self.defs:
            self.parse(d)
        self.resolve_all()
        self.depths()

    def report(self, segments: list[_Any], code: str, params: dict[str, _Any] | None = None) -> None:
        self.problems.append(_problem(segments, code, {} if params is None else params))

    def named(self, k: _Any) -> bool:
        return _b.isinstance(k, _b.str) and self.cat.name.fullmatch(k) is not None

    def names(self, data: dict[_Any, _Any]) -> None:
        """1. Names. A badly named entry is reported and its content isn't examined."""
        for d, domain in data.items():
            if d == "$schema" or d == _DB_KEY:
                continue
            if not self.named(d):
                self.report([d], "bad_name")
                continue
            if not _b.isinstance(domain, _b.dict):
                self.report([d], "not_object")
                continue
            for m, fields in domain.items():
                if not self.named(m):
                    self.report([d, m], "bad_name")
                    continue
                if m == _LINK_KEYWORD:
                    self.report([d, m], "reserved")
                    continue
                if _type_named(m) is not None:
                    self.report([d, m], "type_name")
                    continue
                if not _b.isinstance(fields, _b.dict):
                    self.report([d, m], "not_object")
                    continue
                node = _Node(f"{d}:{m}")
                self.nodes[node.name] = node
                for f, raw in fields.items():
                    if f == _DB_KEY:
                        continue
                    if f == _KIND_KEY:
                        node.kind = raw if raw in _KINDS else None
                        if node.kind is None:
                            self.report([d, m, f], "bad_setting")
                        continue
                    if not self.named(f):
                        self.report([d, m, f], "bad_name")
                        continue
                    if f == _ID_FIELD:
                        self.report([d, m, f], "reserved")
                        continue
                    df = _Def([d, m, f], raw, d, node)
                    node.fields[f] = df
                    node.list.append(df)
                    self.defs.append(df)

    def parse(self, df: _Def) -> None:
        """2. A reference, read once in the domain where it's written. Sets df.ref, or reports and leaves it None."""
        raw = df.raw
        if _b.isinstance(raw, _b.str):
            written = raw
        elif not _b.isinstance(raw, _b.dict):
            return self.report(df.path(), "bad_setting")
        elif _b.isinstance(raw.get("type"), _b.str):
            written = raw["type"]
        else:
            return self.report(df.path(), "missing_setting", {"setting": "type"})
        if written == _LINK_KEYWORD:
            df.ref = (_LINK_KEYWORD, None)
            return None
        m = self.cat.ref.fullmatch(written)
        if m is None:
            return self.report(df.path(), "unresolved")
        domain, name, field = m.groups()
        home = f"{df.domain if domain is None else domain}:{name}"
        if field is not None:
            node = self.nodes.get(home)
            target = None if node is None else node.fields.get(field)
            if target is None:
                return self.report(df.path(), "unresolved")
            df.ref = ("field", target)
            return None
        t = None if domain is not None else _type_named(name)
        alias = None if domain is not None or t is not None else get(name)
        if t is not None:
            df.ref = ("type", t)
        elif home in self.nodes:
            df.ref = ("model", self.nodes[home])
        elif alias is not None:
            self.report(df.path(), "alias", {"canonical": alias.name})
        else:
            self.report(df.path(), "unresolved")
        return None

    def takes_items(self, v: _Def) -> bool:
        ref = v.ref
        if ref is None or not _b.isinstance(v.raw, _b.dict) or "items" not in v.raw:
            return False
        if ref[0] == "type":
            return ref[1].name == "array"  # type: ignore[no-any-return]
        t = ref[1]
        return ref[0] == "field" and t.done and not t.failed and t.field.kind == "array"  # type: ignore[no-any-return]

    def successor(self, frame: list[_Any]) -> _Any:
        """The next node `frame`'s node points to, or None once it has no more."""
        v = frame[0]
        if v.is_model:
            step = frame[1]
            if step < _b.len(v.list):
                frame[1] = step + 1
                return v.list[step]
            return None
        while frame[1] < 2:
            step = frame[1]
            frame[1] = step + 1
            if step == 0 and v.ref is not None and (v.ref[0] == "model" or v.ref[0] == "field"):
                return v.ref[1]
            if step == 1 and self.takes_items(v):
                v.items = _Def(None, v.raw["items"], v.domain, v.owner, v)
                self.parse(v.items)
                return v.items
        return None

    def resolve_all(self) -> None:
        """3. Resolution and cycles in one pass: Tarjan's strongly connected components over written fields and
        models, with an explicit stack. Edges: a model reference -> that model; a model -> its fields; a field
        reference -> the field it copies; an array field -> its `items`. A link is no edge: its value is an id, not
        the target's contents. A field's settings, `items` included, are read only once its type resolves, so
        `items` is an edge only when the resolved type is an array. Components finish dependencies-first, so each
        field resolves exactly once, after what it copies."""
        counter = 0
        stack: list[_Any] = []
        for root in self.defs:
            if root.index >= 0:
                continue
            root.index = root.low = counter
            counter += 1
            root.on_stack = True
            stack.append(root)
            calls: list[list[_Any]] = [[root, 0]]
            while calls:
                frame = calls[-1]
                v = frame[0]
                w = self.successor(frame)
                if w is not None:
                    if w.index < 0:
                        w.index = w.low = counter
                        counter += 1
                        w.on_stack = True
                        stack.append(w)
                        calls.append([w, 0])
                    elif w.on_stack:
                        v.low = _b.min(v.low, w.index)
                        if w is v:
                            v.self_loop = True
                    continue
                calls.pop()
                if calls:
                    up = calls[-1][0]
                    up.low = _b.min(up.low, v.low)
                if v.low != v.index:
                    continue
                component = []
                while True:
                    u = stack.pop()
                    u.on_stack = False
                    u.done = True
                    component.append(u)
                    if u is v:
                        break
                if _b.len(component) > 1 or v.self_loop:
                    # A cycle: every field on it fails; the problem is reported at each reference on it.
                    for n in component:
                        if n.is_model:
                            continue
                        n.failed = True
                        if n.ref[0] != "type":
                            self.report(n.path(), "cycle")
                elif not v.is_model:
                    self.resolve(v)

    def resolve(self, v: _Def) -> None:
        """Builds v.field from its resolved type plus the settings written next to it, or marks v failed."""
        ref = v.ref
        if ref is None or (ref[0] == "field" and ref[1].failed):
            v.failed = True
            return
        kind, target = ref
        if kind == "field":
            base: _Field = target.field
        elif kind == _LINK_KEYWORD:
            base = _Field(_LINK_KEYWORD, False, type=self.cat.id_field.type)
        elif kind == "model":
            base = _Field("model", False, model=target.name)
        elif target.name == "array":
            base = _Field("array", False, settings={})
        else:
            base = _Field("type", False, type=target, settings={})
        link = base.kind == _LINK_KEYWORD
        if link and v.up is not None:
            # A list of links is `many: true`, never an array of links.
            self.report(v.path(), "misplaced")
            v.failed = True
            return
        typ = base.type if base.kind == "type" else None
        # The settings by the word a file writes for each: `max` is max_length on text and max_items on a list.
        named = self.cat.settings[typ.name if typ is not None else "array"] if base.settings is not None else {}
        more = ("items",) if base.kind == "array" else _LINK_SETTINGS if link else ()
        written: dict[_Any, _Any] = v.raw if _b.isinstance(v.raw, _b.dict) else {}
        settings = None if base.settings is None else _b.dict(base.settings)
        nullable = base.nullable
        items = base.items
        values_set = base.allowed
        to = base.to
        many = base.many
        one = base.one
        failed = False
        before = _b.len(self.problems)
        # What this field uses directly: the model it embeds, or the one whose field it copies. What a copy embeds
        # was checked at its source, and a chain of copies out of a virtual model fails where it leaves it.
        used = target.kind if kind == "model" else target.owner.kind if kind == "field" else None
        if used == ModelKind.VIRTUAL and v.owner.kind in (ModelKind.TABLE, ModelKind.EMBEDDED):
            self.report(v.path(), "virtual_stored")
        elif kind == "model" and used == ModelKind.TABLE:
            # Only an embedded model goes inside another (DDD's aggregate rule), or a virtual one inside a virtual one.
            self.report(v.path(), "not_embedded")
        for key in written:
            if key == "type" or (key == _DB_KEY and v.up is None):
                continue
            if key == "nullable":
                flag = self.check_setting(None, v, key, key)
                if flag is not None:
                    nullable = flag
            elif key not in named and key not in more:
                self.report(v.path(key), "unknown_setting")
            elif key == "items":
                if v.items.failed:  # type: ignore[union-attr]
                    failed = True
                else:
                    items = v.items.field  # type: ignore[union-attr]
            elif key == "to":
                found = self.link_target(v)
                if found is not None:
                    to = found
            elif link:
                flag = written[key]
                if not _b.isinstance(flag, _b.bool):
                    self.report(v.path(key), "bad_setting")
                elif key == "many":
                    many = flag
                else:
                    one = flag
            else:
                name = named[key]
                value = self.check_setting(typ, v, key, name)
                if value is None:
                    continue
                if name == "values":
                    values_set = _b.frozenset(value)
                settings[name] = value  # type: ignore[index]
                # A copy that writes `gt` leaves out the `gte` it would have copied, and so on.
                if name in _TWINS and _TWINS[name] not in written:
                    settings.pop(_TWINS[name], None)  # type: ignore[union-attr]

        def has(key: str) -> bool:
            # A written setting counts as present even when its value was refused, so it isn't also reported missing.
            return key in written or (settings is not None and key in base.settings)  # type: ignore[operator]

        if base.kind == "array" and items is None and not has("items"):
            self.report(v.path(), "missing_setting", {"setting": "items"})
        if typ is not None and typ.name == "enum" and not has("values"):
            self.report(v.path(), "missing_setting", {"setting": "values"})
        if "scale" in named and has("scale") and not has("precision"):
            self.report(v.path("scale"), "missing_setting", {"setting": "precision"})
        if link and to is None and not has("to"):
            self.report(v.path(), "missing_setting", {"setting": "to"})
        # Judged on the result, and reported on whichever of the two is written here (`one` if both are).
        if many and one:
            if "one" in written:
                self.report(v.path("one"), "conflicting_setting", {"setting": "many"})
            else:
                self.report(v.path("many"), "conflicting_setting", {"setting": "one"})
        for opened, closed in (("gt", "gte"), ("lt", "lte")):
            if opened in named and opened in written and closed in written:
                self.report(v.path(closed), "conflicting_setting", {"setting": opened})
        # Judged on the result too, and only once each setting is right by itself.
        if settings and not failed and _b.len(self.problems) == before:
            for fewest, most in _COUNTS:
                if fewest in settings and most in settings and settings[fewest] > settings[most]:
                    self.report(v.path("max" if "max" in written else "min"), "bad_setting")
            # A limit no value can meet: on whichever setting written here makes it so.
            for keys in _bad_limits(typ, settings) if typ is not None else ():
                self.report(v.path(_b.next(k for k in keys if k in written)), "bad_setting")
        if failed or _b.len(self.problems) > before:
            v.failed = True
            return
        if typ is not None:
            v.field = _Field("type", nullable, type=typ, settings=settings, allowed=values_set)
        elif base.kind == "array":
            v.field = _Field("array", nullable, settings=settings, items=items)
        elif link:
            v.field = _Field(_LINK_KEYWORD, nullable, type=base.type, to=to, many=many, one=one)
        else:
            v.field = _Field("model", nullable, model=base.model)
        self.fields.append(v.field)
        # The model this field nests, through any `items` (an edge of the nesting graph), and how many `items`
        # levels lie on the way: each counts toward the depth limit like a model.
        if kind == "model":
            src = None
        elif base.kind == "array":
            src = target if items is base.items else v.items
        elif kind == "field":
            src = target
        else:
            src = None
        v.leaf = target if kind == "model" else None if src is None else src.leaf
        v.arrays = 0 if src is None else 1 + src.arrays if src is v.items else src.arrays

    def link_target(self, v: _Def) -> str | None:
        """The full name of the table v's written `to` names, resolved in the domain where it's written, or None
        once reported. A field part is `not_table` whether or not that field exists."""
        value = v.raw["to"]
        m = self.cat.ref.fullmatch(value) if _b.isinstance(value, _b.str) else None
        if not _b.isinstance(value, _b.str):
            code = "bad_setting"
        elif m is None:
            code = "unresolved"
        else:
            domain, name, field = m.groups()
            home = f"{v.domain if domain is None else domain}:{name}"
            target = self.nodes.get(home)
            if field is None and target is not None and target.kind in (ModelKind.TABLE, None):
                return home
            not_table = field is not None or target is not None or (domain is None and _type_named(name) is not None)
            code = "not_table" if not_table else "unresolved"
        self.report(v.path("to"), code)
        return None

    def check_setting(self, typ: Scalar[_Any] | None, v: _Def, key: str, name: str) -> _Any:
        """Checks the value v's `key` holds against the `_PARAM_RULES` rule of the setting `name`: the value to keep (a
        list is copied, so the loaded models never alias the caller's data), or None once reported."""
        rule = _PARAM_RULES[name]
        value = v.raw[key]
        kind = rule["kind"]
        if kind == "value":
            value = _limit_of(typ, value)  # type: ignore[arg-type]
            ok = value is not None
        elif kind == "boolean":
            ok = _b.isinstance(value, _b.bool)
        elif kind == "false":
            ok = value is False  # 0 == False
        elif kind == "integer":
            lo = rule["minimum"]
            hi = rule["maximum"]
            ok = _is_integer(value) and (lo is None or value >= lo) and (hi is None or value <= hi)
            if ok:
                value = _b.int(value)  # an integral float (3.0) is the integer it holds
        elif kind == "array":
            least = rule["minItems"]
            ok = _b.isinstance(value, _b.list) and (least is None or _b.len(value) >= least)
            # Entries must be strings, unique, already clean (the type's validate returns each unchanged), and
            # within maxItemBytes as UTF-8.
            if ok:
                seen: set[str] = _b.set()
                most = rule["maxItemBytes"]
                for i, entry in _b.enumerate(value):
                    r = typ._check(entry) if _b.isinstance(entry, _b.str) else _FAIL.WRONG_KIND  # type: ignore[union-attr]
                    fits = not _b.isinstance(r, _Failure) and (most is None or _b.len(entry.encode("utf-8")) <= most)
                    if fits and r == entry and entry not in seen:
                        seen.add(entry)
                    else:
                        self.report(v.path(key, i), "bad_setting")
                        ok = False
                return _b.list(value) if ok else None
        else:
            raise _b.ValueError(f'Setting "{key}" has unknown kind "{kind}"')
        if not ok:
            self.report(v.path(key), "bad_setting")
            return None
        return value

    def depths(self) -> None:
        """4. Nesting depth: the longest chain of levels, where each model and each `items` is one level (acyclic now:
        fields on cycles failed above). Post-order with an explicit stack. A model of plain fields has depth 1; a
        field adds its `items` levels plus the depth of the model it nests."""
        depth: dict[_Node, int] = {}

        def field_depth(d: _Def) -> int:
            return d.arrays + (0 if d.leaf is None else depth[d.leaf])

        for start in self.nodes.values():
            if start in depth:
                continue
            calls: list[list[_Any]] = [[start, 0, 1]]  # model, next field, depth so far
            open_ = {start}
            while calls:
                frame = calls[-1]
                model = frame[0]
                if frame[1] < _b.len(model.list):
                    d = model.list[frame[1]]
                    leaf = d.leaf
                    if leaf is not None and leaf not in depth:
                        # Visit the nested model first, then come back to this field.
                        if leaf in open_:
                            raise _b.AssertionError(f'Model cycle through "{leaf.name}" survived resolution')
                        open_.add(leaf)
                        calls.append([leaf, 0, 1])
                        continue
                    frame[1] += 1
                    if not d.failed:
                        frame[2] = _b.max(frame[2], 1 + field_depth(d))
                    continue
                calls.pop()
                open_.discard(model)
                depth[model] = frame[2]
        # Reported once per too-deep chain: at the outermost too-deep model, on each field that makes it too deep.
        deep = [m for m in self.nodes.values() if depth[m] > _MAX_DEPTH]
        inner = {d.leaf for m in deep for d in m.list if d.leaf is not None and depth[d.leaf] > _MAX_DEPTH}
        for m in deep:
            if m in inner:
                continue
            for d in m.list:
                if not d.failed and 1 + field_depth(d) > _MAX_DEPTH:
                    self.report(d.segments, "too_deep", {"max": _MAX_DEPTH})  # type: ignore[arg-type]


class Model:
    """One model of a loaded models file: `validate(payload)`, `is_valid(payload)` and `patch(payload)`. Only
    `models()` builds one."""

    __slots__ = ("name", "kind", "_fields", "_entries")

    def __init__(self, key: _Obj, name: str, kind: str, fields: dict[str, _Field]) -> None:
        _internal_only(key, "Model")
        self.name = name
        self.kind = kind  # one of ModelKind
        self._fields = fields
        self._entries = _b.tuple(fields.items())  # (name, field) in declared order, built once, not per payload

    def __repr__(self) -> str:
        return f"<Model {self.name}>"

    def fields(self) -> dict[str, Field]:
        """Every field by name, resolved, in name order. A table's implicit `id` is one of them; an embedded model
        is named, not expanded. The result is a copy: changing it changes nothing in the model."""
        return {name: _public_field(self._fields[name]) for name in _b.sorted(self._fields)}

    def validate(self, payload: _Obj) -> dict[str, _Any]:
        """The cleaned payload (declared keys only, normalized values, a missing nullable key as None), or raises
        ModelError listing every problem, sorted."""
        problems: list[tuple[_Any, Problem]] = []
        out = _Run(problems, False).root(self, payload)
        if problems:
            raise ModelError(_sorted(problems))
        return out  # type: ignore[no-any-return]

    def is_valid(self, payload: _Obj) -> bool:
        """True exactly when `validate(payload)` would succeed. Stops at the first problem."""
        problems: list[tuple[_Any, Problem]] = []
        try:
            _Run(problems, True).root(self, payload)
        except _Stop:
            return False
        return not problems

    def patch(self, payload: _Obj) -> dict[str, _Any]:
        """A partial update (RFC 7396 JSON Merge Patch, top level): only the keys sent, cleaned. A missing key is left
        alone, None clears the field (refused unless it's nullable), an unknown key is an error, and a value sent is
        checked whole, an embedded value included. Raises ModelError listing every problem, sorted."""
        problems: list[tuple[_Any, Problem]] = []
        out = _Run(problems, False).root(self, payload, True)
        if problems:
            raise ModelError(_sorted(problems))
        return out  # type: ignore[no-any-return]


class _Stop(_b.Exception):
    """is_valid found a problem: nothing more needs checking."""


class _Run:
    """One payload's walk. A location is a link (parent, segment), so a deep value costs O(1); the segments are
    built only for a problem. Recursion follows the models, at most _MAX_DEPTH levels, never the input."""

    __slots__ = ("problems", "first")

    def __init__(self, problems: list[tuple[_Any, Problem]], first: bool) -> None:
        self.problems = problems
        self.first = first

    def report(self, at: _Any, code: str, params: dict[str, _Any] | None = None, message: str | None = None) -> None:
        if self.first:
            raise _Stop
        segments = []
        while at is not None:
            at, seg = at
            segments.append(seg)
        segments.reverse()
        self.problems.append(_problem(segments, code, {} if params is None else params, message))

    def root(self, model: Model, payload: _Any, partial: bool = False) -> _Any:
        if not _b.isinstance(payload, _b.dict):
            self.report(None, "not_object")
            return None
        return self.object(model, payload, None, partial)

    def object(self, model: Model, v: dict[str, _Any], at: _Any, partial: bool) -> dict[str, _Any]:
        """A value of `model` at `at`; `partial` (a patch's top level) visits only the keys sent."""
        fields = model._fields
        if not fields.keys() >= v.keys():  # one C-level test; the loop below runs only when a key is unknown
            for k in v:
                if k not in fields:
                    self.report((at, k), "unknown_field")
        walk = self.walk
        if partial:
            return {name: walk(sub, v[name], at, name) for name, sub in model._entries if name in v}
        return {name: walk(sub, v.get(name), at, name) for name, sub in model._entries}

    def walk(self, f: _Field, v: _Any, up: _Any, seg: _Any) -> _Any:
        """The cleaned `v`, which sits at segment `seg` under location `up` (the root: both None). Its own location
        link is made only when it's needed: for a problem, or as the parent of its entries."""
        if v is None:
            if not f.nullable:
                self.report(_at(up, seg), "required")
            return None
        kind = f.kind
        # A link without `many` is checked exactly as a field of its id type.
        if kind == "type" or (kind == _LINK_KEYWORD and not f.many):
            t: Scalar[_Any] = f.type  # type: ignore[assignment]
            r = t._check(v)
            if _b.isinstance(r, _Failure):
                self.failure(t, r, _at(up, seg), kind == _LINK_KEYWORD)
                return None
            if f.limited:
                for name, limit in f.limits:
                    if not _keeps(f, name, limit, r):
                        self.report(_at(up, seg), name, {"type": t.name} if name == "blank" else {"type": t.name, "limit": limit})
                if f.allowed is not None and r not in f.allowed:
                    self.report(_at(up, seg), "not_allowed", {"type": t.name, "values": _b.list(f.values)})  # type: ignore[arg-type]
                if f.precision is not None and not _fits_numeric(r, f.precision, f.scale):
                    self.report(_at(up, seg), "too_many_digits", {"type": t.name, "precision": f.precision, "scale": f.scale})
            return r
        # A container's own link is the parent of its entries' links (inline: no call per container).
        at = up if seg is None else (up, seg)
        if kind == _LINK_KEYWORD:
            return self.ids(f.type, v, at)  # type: ignore[arg-type]
        if kind == "model":
            if not _b.isinstance(v, _b.dict):
                self.report(at, "not_object")
                return None
            return self.object(f.target, v, at, False)  # type: ignore[arg-type]
        if not _b.isinstance(v, _b.list):
            self.report(at, "not_list")
            return None
        for name, limit in f.limits:
            if not _keeps(f, name, limit, v):
                self.report(at, name, {"type": kind, "limit": limit})
        items: _Field = f.items  # type: ignore[assignment]
        walk = self.walk
        return [walk(items, x, at, i) for i, x in _b.enumerate(v)]

    def failure(self, t: Scalar[_Any], r: _Failure, at: _Any, link: bool) -> None:
        """Reports a scalar's failure: the reason is the code; a type-level too_long reads like the field's, with the
        type's limit as max. A link given something not a string (the record itself, say) is not_id."""
        if link and r.reason == Reason.WRONG_KIND:
            self.report(at, "not_id", {"type": t.name})
            return
        params: dict[str, _Any] = {"type": t.name}
        if r.reason == Reason.TOO_LONG:
            params["max"] = t._max_len
        self.report(at, r.reason, params, t.error)

    def ids(self, t: Scalar[_Any], v: _Any, at: _Any) -> _Any:
        """A `many` link's list of ids: each entry a leaf, never None, compared after cleaning so no id is listed
        twice."""
        if not _b.isinstance(v, _b.list):
            self.report(at, "not_list")
            return None
        out: list[_Any] = []
        seen: set[_Any] = _b.set()
        for i, x in _b.enumerate(v):
            if x is None:
                self.report((at, i), "required")
                out.append(None)
                continue
            r = t._check(x)
            if _b.isinstance(r, _Failure):
                self.failure(t, r, (at, i), True)
                out.append(None)
                continue
            if r in seen:
                self.report((at, i), "duplicate", {"type": t.name})
            else:
                seen.add(r)
            out.append(r)
        return out


def _at(up: _Any, seg: _Any) -> _Any:
    """The location link of the value at `seg` under `up`; the root (no segment) is None."""
    return up if seg is None else (up, seg)


def _fits_numeric(t: str, p: int, s: int) -> bool:
    """Rejects exactly what Postgres numeric(p, s) refuses, in one pass over the cleaned text `t`
    (`-?[0-9]+(\\.[0-9]+)?`): R = round(|value| * 10^s), half away from zero, must have at most p digits."""
    start = 1 if t[:1] == "-" else 0
    dot = t.find(".", start)
    int_len = (_b.len(t) if dot < 0 else dot) - start
    n = _b.len(t) - start - (0 if dot < 0 else 1)  # digits, the point left out
    skip = start + 1  # past the point

    def digit(i: int) -> int:
        return _b.ord(t[i + skip if dot >= 0 and i >= int_len else i + start]) - 48

    k = int_len + s  # digits of the value R keeps
    if k < 0:
        return True  # rounds to 0
    z = 0  # the first nonzero digit
    while z < n and digit(z) == 0:
        z += 1
    kept = _b.min(k, n)
    width = k - z if z < kept else 0  # digits of R before any carry (padding zeros count)
    carry = k < n and digit(k) >= 5
    nines = k <= n  # padding zeros aren't 9s
    i = z
    while nines and i < kept:
        if digit(i) != 9:
            nines = False
        i += 1
    return width + (1 if carry and nines else 0) <= p


class Models:
    """A loaded models file: `get("domain:model")` and `all`, every full name, sorted. Only `models()` builds one."""

    __slots__ = ("all", "_by_name")

    def __init__(self, key: _Obj, by_name: dict[str, Model]) -> None:
        _internal_only(key, "Models")
        self._by_name = by_name
        self.all: tuple[str, ...] = _b.tuple(_b.sorted(by_name))

    def __repr__(self) -> str:
        return f"<Models {_b.len(self.all)}>"

    def get(self, name: str) -> Model | None:
        """The model by its full `domain:model` name, exactly; nothing found gives None."""
        return self._by_name.get(name) if _b.isinstance(name, _b.str) else None


def models(data: _Obj) -> Models:
    """Loads a models file (parsed JSON, never a path). Returns its Models, or raises ModelsError listing every
    problem in the file, sorted."""
    global _catalogue
    if not _b.isinstance(data, _b.dict):
        raise ModelsError(_sorted([_problem([], "not_object", {})]))
    cat = _catalogue
    if cat is None:
        cat = _catalogue = _Catalogue()
    loaded = _Loader(data, cat)
    if loaded.problems:
        raise ModelsError(_sorted(loaded.problems))
    by_name: dict[str, Model] = {}
    for node in loaded.nodes.values():
        # A table's implicit id comes first: a uuid v7, missing or None until the record is saved.
        fields: dict[str, _Field] = {_ID_FIELD: cat.id_field} if node.kind == ModelKind.TABLE else {}
        for f, d in node.fields.items():
            fields[f] = d.field  # type: ignore[assignment]
        by_name[node.name] = Model(_INTERNAL, node.name, node.kind, fields)  # type: ignore[arg-type]
    # Each model field points at its Model once, here, so validate never looks a model up by name.
    for field in loaded.fields:
        if field.kind == "model":
            field.target = by_name[field.model]
    return Models(_INTERNAL, by_name)
