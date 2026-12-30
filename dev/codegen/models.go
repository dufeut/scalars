// Models: a file of domains, models and fields (parsed JSON), loaded once, then payloads checked against a model.
// A port of dev/lib/models.mjs, the reference every engine copies. go.mjs appends this file after engine.go and
// merges this import block into the engine's. Load is O(file) and iterative: no recursion is driven by the input.
// Validate recurses, but load bounds a payload's depth at maxDepth levels. Go maps have no order, so every list a
// caller sees (Problems, All) is sorted.
package scalars

import (
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// maxDepth (how deep models may nest) and the models keywords are emitted after this file, from dev/lib/models.mjs.

// Problem is one problem: an RFC 6901 Pointer, a fixed Code, the Params its message needs (never nil; each value
// a string, an int64 or a []string), and the English Message.
type Problem struct {
	Pointer string         `json:"pointer"`
	Code    string         `json:"code"`
	Params  map[string]any `json:"params"`
	Message string         `json:"message"`
}

func joinProblems(problems []Problem) string {
	var b strings.Builder
	for i, p := range problems {
		if i > 0 {
			b.WriteString("; ")
		}
		b.WriteString(p.Pointer)
		b.WriteString(": ")
		b.WriteString(p.Message)
	}
	return b.String()
}

// ModelsError is a refused models file. Problems lists every problem in it, sorted by location.
type ModelsError struct{ Problems []Problem }

func (e *ModelsError) Error() string { return joinProblems(e.Problems) }

// ModelError is a payload that failed its model. Problems lists every problem in it, sorted by location.
type ModelError struct{ Problems []Problem }

func (e *ModelError) Error() string { return joinProblems(e.Problems) }

// segment is one step of a location: a list index when idx >= 0, else a key.
type segment struct {
	key string
	idx int
}

func key(k string) segment { return segment{k, -1} }

// located is a problem with its decoded segments, which its order needs: a key "10" and an index 10 differ.
type located struct {
	segments []segment
	problem  Problem
}

// escapeSegment writes s to b as RFC 6901 does: "~" as "~0", "/" as "~1".
func escapeSegment(b *strings.Builder, s string) {
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '~':
			b.WriteString("~0")
		case '/':
			b.WriteString("~1")
		default:
			b.WriteByte(s[i])
		}
	}
}

// fill is the code's template with each "{name}" replaced: a list joined with ", ", a number in plain decimal.
func fill(text, code string, params map[string]any) string {
	if !strings.Contains(text, "{") {
		return text
	}
	var b strings.Builder
	for {
		open := strings.IndexByte(text, '{')
		end := strings.IndexByte(text[open+1:], '}')
		if open < 0 || end < 0 {
			b.WriteString(text)
			return b.String()
		}
		b.WriteString(text[:open])
		name := text[open+1 : open+1+end]
		v, ok := params[name]
		if !ok {
			panic(`scalars: code "` + code + `" needs param "` + name + `"`)
		}
		switch v := v.(type) {
		case string:
			b.WriteString(v)
		case int64:
			b.WriteString(strconv.FormatInt(v, 10))
		case float64:
			b.WriteString(numberText(v))
		case []string:
			b.WriteString(strings.Join(v, ", "))
		default:
			panic(`scalars: param "` + name + `" of code "` + code + `" has no text form`)
		}
		text = text[open+1+end+1:]
	}
}

// locate builds a problem at segments. A code without a template (a reason like pattern, whose text is the type's Error)
// takes message.
func locate(segments []segment, code string, params map[string]any, message string) located {
	text, ok := catalogue.errors[code]
	if ok {
		text = fill(text, code, params)
	} else if message == "" {
		panic(`scalars: code "` + code + `" has no template, so it needs a message`)
	} else {
		text = message
	}
	var b strings.Builder
	for _, s := range segments {
		b.WriteByte('/')
		if s.idx >= 0 {
			b.WriteString(strconv.Itoa(s.idx))
		} else {
			escapeSegment(&b, s.key)
		}
	}
	return located{segments, Problem{b.String(), code, params, text}}
}

// compareLocated orders segment by segment: list indices numerically, keys by code point (Go compares UTF-8
// bytes, which is code-point order), an index before a key; a parent first; then by code.
func compareLocated(a, b located) int {
	x, y := a.segments, b.segments
	for i := 0; i < len(x) && i < len(y); i++ {
		sx, sy := x[i], y[i]
		switch {
		case sx.idx >= 0 && sy.idx >= 0:
			if sx.idx != sy.idx {
				return sx.idx - sy.idx
			}
		case sx.idx >= 0:
			return -1
		case sy.idx >= 0:
			return 1
		default:
			if c := strings.Compare(sx.key, sy.key); c != 0 {
				return c
			}
		}
	}
	if len(x) != len(y) {
		return len(x) - len(y)
	}
	return strings.Compare(a.problem.Code, b.problem.Code)
}

func sortedProblems(list []located) []Problem {
	slices.SortStableFunc(list, compareLocated)
	out := make([]Problem, len(list))
	for i, l := range list {
		out[i] = l.problem
	}
	return out
}

// isName reports whether s is a name: a lowercase letter, then lowercase letters, digits and underscores.
func isName(s string) bool {
	if s == "" || s[0] < 'a' || s[0] > 'z' {
		return false
	}
	for i := 1; i < len(s); i++ {
		if c := s[i]; !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_') {
			return false
		}
	}
	return true
}

// parseRef splits a written reference, `[domain:]name[.field]`, each part a name. Names hold no ":" or ".", so
// this is the reference's REF pattern without a regex.
func parseRef(s string) (domain, name, field string, ok bool) {
	if i := strings.IndexByte(s, ':'); i >= 0 {
		domain, s = s[:i], s[i+1:]
		if !isName(domain) {
			return "", "", "", false
		}
	}
	name = s
	if i := strings.IndexByte(s, '.'); i >= 0 {
		name, field = s[:i], s[i+1:]
		if !isName(field) {
			return "", "", "", false
		}
	}
	return domain, name, field, isName(name)
}

// typeInfo is one type as models use it: the typed scalar from Lookup and its Meta (whose Params a field may set).
type typeInfo struct {
	scalar any
	meta   *Meta
	named  map[string]string // the word a file writes -> the setting
}

// catalogue is built on the first Models call, not at program start.
var (
	catalogueOnce sync.Once
	catalogue     struct {
		types   map[string]*typeInfo // canonical name -> type
		rules   map[string]*paramRule
		errors  map[string]string // code -> template
		idField *field            // every table's implicit id field, shared by all of them
	}
)

// linkSettings are the settings a link takes besides nullable. Models-only, like items.
var linkSettings = []string{"to", "many", "one"}

func buildCatalogue() {
	catalogue.rules = make(map[string]*paramRule, len(paramRules))
	for i := range paramRules {
		catalogue.rules[paramRules[i].name] = &paramRules[i]
	}
	catalogue.types = make(map[string]*typeInfo, len(All))
	for _, m := range All {
		named := make(map[string]string, len(m.Params))
		for _, p := range m.Params {
			named[catalogue.rules[p].written] = p
		}
		catalogue.types[m.Name] = &typeInfo{Lookup(m.Name), m, named}
	}
	catalogue.idField = &field{kind: kindType, nullable: true, typ: catalogue.types[idType], settings: map[string]any{}}
	catalogue.idField.unpack()
	catalogue.errors = make(map[string]string, len(errorTemplates))
	for _, e := range errorTemplates {
		catalogue.errors[e.code] = e.text
	}
}

// modelInt is a JSON number as an int64, when its value is integral and fits: 3.0 counts as 3.
func modelInt(v any) (int64, bool) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || f < -(1<<63) || f >= 1<<63 {
		return 0, false
	}
	return int64(f), true
}

// check runs the typed scalar t on a JSON value: the cleaned value and "", or nil and the reason it failed
// (ReasonWrongKind when v is not the type's kind).
func check(t any, v any) (any, Reason) {
	switch t := t.(type) {
	case *TextScalar:
		if s, ok := v.(string); ok {
			return t.check(s)
		}
	case *IntScalar:
		if n, ok := modelInt(v); ok {
			if !t.IsValid(n) {
				return nil, ReasonOutOfRange
			}
			return n, ""
		}
	case *NumberScalar:
		if f, ok := v.(float64); ok {
			if !t.IsValid(f) {
				return nil, ReasonOutOfRange
			}
			return f, ""
		}
	case *BoolScalar:
		if b, ok := v.(bool); ok {
			return b, ""
		}
	case *ShapeScalar[map[string]any]:
		if m, ok := v.(map[string]any); ok {
			return m, ""
		}
	case *ShapeScalar[[]any]:
		if a, ok := v.([]any); ok {
			return a, ""
		}
	case *ShapeScalar[any]:
		return v, ""
	default:
		panic(fmt.Sprintf("scalars: no models check for scalar type %T", t))
	}
	return nil, ReasonWrongKind
}

// twinOf is the other limit on the same side, which a field can't have as well, or "".
func twinOf(name string) string {
	switch name {
	case "gt":
		return "gte"
	case "gte":
		return "gt"
	case "lt":
		return "lte"
	case "lte":
		return "lt"
	}
	return ""
}

// counts are the pairs of settings that count something: the fewest, the most.
var counts = [...][2]string{{"min_length", "max_length"}, {"min_items", "max_items"}, {"min_keys", "max_keys"}}

// limitNames are the settings that limit a value, in the order Validate looks at them.
var limitNames = [...]string{"min_length", "max_length", "min_items", "max_items", "min_keys", "max_keys", "blank", "gt", "gte", "lt", "lte"}

// singleType is compared as 32-bit numbers: the nearest one to 0.1 isn't the nearest 64-bit one.
const singleType = "float32"

// maxSafe is the largest whole number every JSON parser reads alike.
const maxSafe = 1<<53 - 1

// limit is one limit of a field; at is an int64, a float64 or a number's text, as in settings.
type limit struct {
	name string
	at   any
}

// limitOf is a gt, gte, lt or lte as kept: a clean value of t (an int64, a float64 or a number's text), or false when
// it isn't one.
func limitOf(t *typeInfo, value any) (any, bool) {
	// A type that travels as text also takes a whole number, as long as every JSON parser reads it alike.
	if _, isText := t.scalar.(*TextScalar); isText {
		if _, isNumber := value.(float64); isNumber {
			n, ok := modelInt(value)
			if !ok || n < -maxSafe || n > maxSafe {
				return nil, false
			}
			value = strconv.FormatInt(n, 10)
		}
	}
	r, reason := check(t.scalar, value)
	if reason != "" {
		return nil, false
	}
	switch r := r.(type) {
	case string:
		return r, r == value
	case float64:
		if t.meta.Name == singleType {
			f := float32(r)
			if math.IsInf(float64(f), 0) || (f == 0) != (r == 0) {
				return nil, false
			}
		}
		if r == 0 {
			r = 0 // never -0
		}
		return r, true
	}
	return r, true
}

// numberText is a float as JavaScript writes it, so a message reads the same in every language: 0.1, 1e+21, 1.5e-7.
func numberText(v float64) string {
	if v == 0 {
		return "0"
	}
	if a := math.Abs(v); a >= 1e-6 && a < 1e21 {
		return strconv.FormatFloat(v, 'f', -1, 64)
	}
	s := strconv.FormatFloat(v, 'e', -1, 64)
	// Go writes at least two digits of an exponent: 1e-07.
	if i := strings.IndexByte(s, 'e') + 2; s[i] == '0' {
		s = s[:i] + s[i+1:]
	}
	return s
}

// splitNumber gives a number's digits before and after its point, its sign left out.
func splitNumber(t string) (whole, fraction string) {
	whole, fraction, _ = strings.Cut(strings.TrimPrefix(t, "-"), ".")
	return whole, fraction
}

// compareNumbers compares two numbers written as `-?[0-9]+(\.[0-9]+)?` digit by digit: -1, 0 or 1. O(n), and never
// through a float.
func compareNumbers(a, b string) int {
	wholeA, fractionA := splitNumber(a)
	wholeB, fractionB := splitNumber(b)
	// Without the zeros that say nothing; a zero is never negative.
	wholeA, wholeB = strings.TrimLeft(wholeA, "0"), strings.TrimLeft(wholeB, "0")
	fractionA, fractionB = strings.TrimRight(fractionA, "0"), strings.TrimRight(fractionB, "0")
	negative := a[0] == '-' && (wholeA != "" || fractionA != "")
	if negative != (b[0] == '-' && (wholeB != "" || fractionB != "")) {
		if negative {
			return -1
		}
		return 1
	}
	c := len(wholeA) - len(wholeB)
	if c == 0 {
		c = strings.Compare(wholeA, wholeB)
	}
	if c == 0 {
		c = strings.Compare(fractionA, fractionB)
	}
	switch {
	case c == 0:
		return 0
	case (c < 0) == negative:
		return 1
	}
	return -1
}

// signed is whole-number text without leading zeros; a zero has no sign.
func signed(negative bool, digits string) string {
	digits = strings.TrimLeft(digits, "0")
	switch {
	case digits == "":
		return "0"
	case negative:
		return "-" + digits
	}
	return digits
}

// increment is digits plus one.
func increment(digits string) string {
	head := strings.TrimRight(digits, "9")
	zeros := strings.Repeat("0", len(digits)-len(head))
	if head == "" {
		return "1" + zeros
	}
	last := len(head) - 1
	return head[:last] + string(head[last]+1) + zeros
}

// toUnits is R = round(t * 10^s), half away from zero, as whole-number text: what Postgres numeric(p, s) keeps, in
// units of 10^-s.
func toUnits(t string, s int) string {
	whole, fraction := splitNumber(t)
	all := whole + fraction
	k := len(whole) + s // digits of R before any carry
	if k < 0 {
		return "0"
	}
	kept := all[:min(k, len(all))] + strings.Repeat("0", max(0, k-len(all)))
	if k < len(all) && all[k] >= '5' {
		kept = increment(kept)
	}
	return signed(t[0] == '-', kept)
}

// isMultiple reports whether t is a multiple of 10^-s: only zeros past the digits toUnits keeps.
func isMultiple(t string, s int) bool {
	whole, fraction := splitNumber(t)
	all := whole + fraction
	return strings.Trim(all[min(len(all), max(0, len(whole)+s)):], "0") == ""
}

// nextUnit is the whole number next to t (from toUnits), up or down.
func nextUnit(t string, up bool) string {
	if t == "0" {
		if up {
			return "1"
		}
		return "-1"
	}
	negative := t[0] == '-'
	digits := strings.TrimPrefix(t, "-")
	if negative != up {
		return signed(negative, increment(digits))
	}
	head := strings.TrimRight(digits, "0")
	last := len(head) - 1
	return signed(negative, head[:last]+string(head[last]-1)+strings.Repeat("9", len(digits)-len(head)))
}

// badLimits finds the limits of a number field that no value can meet, each as the settings that may be to blame, most
// likely first. A type with steps (whole numbers, or decimals with a precision) has a first and a last value inside its
// limits, so those two are what must fit the type, and each other.
func badLimits(t *typeInfo, settings map[string]any) [][]string {
	low, high := "gte", "lte"
	lo, hasLow := settings["gt"]
	hi, hasHigh := settings["lt"]
	open := hasLow || hasHigh
	if hasLow {
		low = "gt"
	} else {
		lo, hasLow = settings["gte"]
	}
	if hasHigh {
		high = "lt"
	} else {
		hi, hasHigh = settings["lte"]
	}
	both := hasLow && hasHigh
	pair := []string{high, low, "scale", "precision"}
	text, isText := t.scalar.(*TextScalar)
	switch t.scalar.(type) {
	case *NumberScalar:
		if both {
			if c := compareFloats(t, lo.(float64), hi.(float64)); c > 0 || (open && c == 0) {
				return [][]string{pair}
			}
		}
		return nil
	case *TextScalar, *IntScalar:
	default:
		return nil
	}
	// Whole values only; a type that travels as text has a point in its pattern if not.
	whole := !isText || !strings.Contains(text.pattern, `\.`)
	precision, _ := settings["precision"].(int64)
	scale64, _ := settings["scale"].(int64)
	scale := int(scale64)
	if !whole && precision == 0 {
		if both {
			if c := compareNumbers(lo.(string), hi.(string)); c > 0 || (open && c == 0) {
				return [][]string{pair}
			}
		}
		return nil
	}
	step := scale // values are multiples of 10^-step
	if whole {
		step = min(scale, 0)
	}
	var wrong [][]string
	// end is the first or last value inside a limit, in units of 10^-step.
	end := func(name string, at any) string {
		s, isString := at.(string)
		if !isString {
			s = strconv.FormatInt(at.(int64), 10)
		}
		units := toUnits(s, step)
		if name == "gt" || name == "lt" {
			units = nextUnit(units, name == "gt")
		}
		// How long it is in units of 10^-scale, as numeric(precision, scale) counts it.
		digits := 0
		if units != "0" {
			digits = len(strings.TrimPrefix(units, "-")) + scale - step
		}
		bad := !isMultiple(s, step) || (precision > 0 && int64(digits) > precision)
		if whole && !bad {
			value := units
			if units != "0" {
				value += strings.Repeat("0", -step)
			}
			if isText {
				bad = !text.IsValid(value)
			} else {
				n, err := strconv.ParseInt(value, 10, 64)
				bad = err != nil || !t.scalar.(*IntScalar).IsValid(n)
			}
		}
		if bad {
			wrong = append(wrong, []string{name, "scale", "precision"})
		}
		return units
	}
	first, last := "", ""
	if hasLow {
		first = end(low, lo)
	}
	if hasHigh {
		last = end(high, hi)
	}
	if len(wrong) == 0 && both && compareNumbers(first, last) > 0 {
		wrong = append(wrong, pair)
	}
	return wrong
}

// compareFloats compares two values of t: -1, 0 or 1.
func compareFloats(t *typeInfo, a, b float64) int {
	if t.meta.Name == singleType {
		a, b = float64(float32(a)), float64(float32(b))
	}
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

// keeps reports whether the clean value v of the field f keeps its limit l.
func (f *field) keeps(l limit, v any) bool {
	n, _ := l.at.(int64)
	switch l.name {
	case "min_length":
		return longerThan(v.(string), int(n)-1)
	case "max_length":
		return !longerThan(v.(string), int(n))
	case "blank":
		return strings.TrimFunc(v.(string), isWhiteSpace) != ""
	case "min_items":
		return len(v.([]any)) >= int(n)
	case "max_items":
		return len(v.([]any)) <= int(n)
	case "min_keys":
		return len(v.(map[string]any)) >= int(n)
	case "max_keys":
		return len(v.(map[string]any)) <= int(n)
	}
	c := 0
	switch at := l.at.(type) {
	case int64:
		if i := v.(int64); i < at {
			c = -1
		} else if i > at {
			c = 1
		}
	case float64:
		c = compareFloats(f.typ, v.(float64), at)
	case string:
		// With a precision Postgres rounds first, so an open limit is held against the rounded value: 0.001 is more
		// than 0, but is kept as 0.00. (A value within gte or lte can't be rounded out of it: the limit is a multiple
		// too.)
		if f.precision > 0 && (l.name == "gt" || l.name == "lt") {
			c = compareNumbers(toUnits(v.(string), int(f.scale)), toUnits(at, int(f.scale)))
		} else {
			c = compareNumbers(v.(string), at)
		}
	}
	switch l.name {
	case "gt":
		return c > 0
	case "gte":
		return c >= 0
	case "lt":
		return c < 0
	}
	return c <= 0
}

type fieldKind uint8

const (
	kindType fieldKind = iota
	kindModel
	kindArray
	kindLink
)

// field is a resolved field: a type and its settings, a model (by full name), an array of items, or a link (to
// the full name of the table it points at; its value is an id, checked by typ, the idType scalar).
type field struct {
	kind     fieldKind
	nullable bool
	typ      *typeInfo
	settings map[string]any // as Field.Settings; nil unless kind is kindType or kindArray
	model    string
	target   *Model // the loaded Model named model, bound once the file has loaded
	items    *field
	to       string // a link's target; "" only on the base a link is built from
	many     bool   // a link: many-to-many, the value a list of ids
	one      bool   // a link: one-to-one
	// The settings validate reads, unpacked once here.
	limits    []limit
	values    []string
	allowed   map[string]struct{} // the set of values, built once per written list and shared by its copies
	precision int64               // 0 when absent (the least precision is 1)
	scale     int64
	limited   bool // whether validate has a setting to check after the type's own
}

func (f *field) unpack() {
	for _, name := range limitNames {
		if at, ok := f.settings[name]; ok {
			f.limits = append(f.limits, limit{name, at})
		}
	}
	f.values, _ = f.settings["values"].([]string)
	f.precision, _ = f.settings["precision"].(int64)
	f.scale, _ = f.settings["scale"].(int64)
	f.limited = len(f.limits) > 0 || f.values != nil || f.precision > 0
}

// Field is one resolved field of a Model, from Fields. TypeName is a type's name, `array`, `link`, or an embedded
// model's full name. Settings holds those that apply, copied ones included, each an int64, a []string or, for a limit, a
// value of the type (an int64, a float64 or a number's text); it is never nil. Items is an array's entry, nil otherwise. To is a link's target (a full name), "" otherwise.
type Field struct {
	TypeName string         `json:"type_name"`
	Nullable bool           `json:"nullable"`
	Settings map[string]any `json:"settings"`
	Items    *Field         `json:"items"`
	To       string         `json:"to"`
	Many     bool           `json:"many"`
	One      bool           `json:"one"`
}

// public is f as Fields shows it, holding copies.
func (f *field) public() Field {
	out := Field{Nullable: f.nullable, Settings: make(map[string]any, len(f.settings)), To: f.to, Many: f.many, One: f.one}
	switch f.kind {
	case kindType:
		out.TypeName = f.typ.meta.Name
	case kindModel:
		out.TypeName = f.model
	case kindArray:
		out.TypeName = "array"
		items := f.items.public()
		out.Items = &items
	case kindLink:
		out.TypeName = linkKeyword
	}
	for k, v := range f.settings {
		if list, ok := v.([]string); ok {
			v = slices.Clone(list)
		}
		out.Settings[k] = v
	}
	return out
}

// marks is a node's Tarjan state; index 0 is unvisited.
type marks struct {
	index, low              int
	onStack, done, selfLoop bool
}

// vertex is a node of the resolution graph: a *modelDef or a *modelNode.
type vertex interface{ tarjan() *marks }

type refKind uint8

const (
	refNone refKind = iota
	refType
	refModel
	refField
	refLink
)

// modelDef is a written field, or an `items` definition (linked to its parent instead of copying the path),
// during load.
type modelDef struct {
	segments []segment // nil for an `items` def
	up       *modelDef
	raw      any
	domain   string
	owner    *modelNode // the model it's written in
	ref      refKind
	refType  *typeInfo
	refModel *modelNode
	refField *modelDef
	items    *modelDef
	field    *field
	leaf     *modelNode // the model this field nests, through any `items`
	arrays   int        // how many `items` levels lie on the way to it
	failed   bool
	marks
}

func (d *modelDef) tarjan() *marks { return &d.marks }

// path is the def's segments then extra, built only for a problem, so a deep `items` chain stays linear.
func (d *modelDef) path(extra ...segment) []segment {
	tail := 0
	for ; d.up != nil; d = d.up {
		tail++
	}
	out := make([]segment, 0, len(d.segments)+tail+len(extra))
	out = append(out, d.segments...)
	for i := 0; i < tail; i++ {
		out = append(out, key("items"))
	}
	return append(out, extra...)
}

// modelNode is a model during load. Its kind is "" once a bad kindKey is reported: that fits everywhere, so using
// the model reports nothing more.
type modelNode struct {
	name   string
	fields map[string]*modelDef
	list   []*modelDef
	kind   ModelKind
	marks
}

func (n *modelNode) tarjan() *marks { return &n.marks }

// loader is one load of a models file: the steps of dev/lib/models.mjs loadModels, in order.
type loader struct {
	problems []located
	nodes    map[string]*modelNode // "domain:model" -> model node
	defs     []*modelDef           // every written field
	fields   []*field              // every field resolve built, `items` included: Models binds their targets
}

func (l *loader) report(segments []segment, code string, params map[string]any) {
	if params == nil {
		params = map[string]any{}
	}
	l.problems = append(l.problems, locate(segments, code, params, ""))
}

// names is step 1. A badly named entry is reported and its content isn't examined.
func (l *loader) names(data map[string]any) {
	for d, domain := range data {
		if d == "$schema" || d == dbKey {
			continue
		}
		if !isName(d) {
			l.report([]segment{key(d)}, "bad_name", nil)
			continue
		}
		models, ok := domain.(map[string]any)
		if !ok {
			l.report([]segment{key(d)}, "not_object", nil)
			continue
		}
		for m, raw := range models {
			if !isName(m) {
				l.report([]segment{key(d), key(m)}, "bad_name", nil)
				continue
			}
			if m == linkKeyword {
				l.report([]segment{key(d), key(m)}, "reserved", nil)
				continue
			}
			if _, isType := catalogue.types[m]; isType {
				l.report([]segment{key(d), key(m)}, "type_name", nil)
				continue
			}
			fields, ok := raw.(map[string]any)
			if !ok {
				l.report([]segment{key(d), key(m)}, "not_object", nil)
				continue
			}
			node := &modelNode{name: d + ":" + m, fields: make(map[string]*modelDef, len(fields)), kind: KindTable}
			l.nodes[node.name] = node
			for f, raw := range fields {
				if f == dbKey {
					continue
				}
				if f == kindKey {
					written, _ := raw.(string)
					switch kind := ModelKind(written); kind {
					case KindTable, KindEmbedded, KindVirtual:
						node.kind = kind
					default:
						node.kind = ""
						l.report([]segment{key(d), key(m), key(f)}, "bad_setting", nil)
					}
					continue
				}
				if !isName(f) {
					l.report([]segment{key(d), key(m), key(f)}, "bad_name", nil)
					continue
				}
				if f == idField {
					l.report([]segment{key(d), key(m), key(f)}, "reserved", nil)
					continue
				}
				def := &modelDef{segments: []segment{key(d), key(m), key(f)}, raw: raw, domain: d, owner: node}
				node.fields[f] = def
				node.list = append(node.list, def)
				l.defs = append(l.defs, def)
			}
		}
	}
}

// parse is step 2: a reference, read once in the domain where it's written. Sets d.ref, or reports and leaves
// it refNone.
func (l *loader) parse(d *modelDef) {
	var written string
	switch raw := d.raw.(type) {
	case string:
		written = raw
	case map[string]any:
		t, ok := raw["type"].(string)
		if !ok {
			l.report(d.path(), "missing_setting", map[string]any{"setting": "type"})
			return
		}
		written = t
	default:
		l.report(d.path(), "bad_setting", nil)
		return
	}
	if written == linkKeyword {
		d.ref = refLink
		return
	}
	domain, name, fieldName, ok := parseRef(written)
	if !ok {
		l.report(d.path(), "unresolved", nil)
		return
	}
	home := domain
	if home == "" {
		home = d.domain
	}
	home += ":" + name
	node := l.nodes[home]
	if fieldName != "" {
		if node != nil {
			if target := node.fields[fieldName]; target != nil {
				d.ref, d.refField = refField, target
				return
			}
		}
		l.report(d.path(), "unresolved", nil)
		return
	}
	if t := catalogue.types[name]; domain == "" && t != nil {
		d.ref, d.refType = refType, t
	} else if node != nil {
		d.ref, d.refModel = refModel, node
	} else if m, alias := Get(name); domain == "" && alias {
		l.report(d.path(), "alias", map[string]any{"canonical": m.Name})
	} else {
		l.report(d.path(), "unresolved", nil)
	}
}

func (l *loader) takesItems(v *modelDef) bool {
	raw, ok := v.raw.(map[string]any)
	if !ok {
		return false
	}
	if _, has := raw["items"]; !has {
		return false
	}
	switch v.ref {
	case refType:
		return v.refType.meta.Name == "array"
	case refField:
		t := v.refField
		return t.done && !t.failed && t.field.kind == kindArray
	}
	return false
}

// frame is one frame of the explicit Tarjan stack: a node and how many of its edges it has followed.
type frame struct {
	node vertex
	step int
}

// successor is the next node the frame's node points to, or nil once it has no more.
func (l *loader) successor(f *frame) vertex {
	switch v := f.node.(type) {
	case *modelNode:
		if f.step < len(v.list) {
			f.step++
			return v.list[f.step-1]
		}
	case *modelDef:
		for f.step < 2 {
			step := f.step
			f.step++
			if step == 0 && v.ref == refModel {
				return v.refModel
			}
			if step == 0 && v.ref == refField {
				return v.refField
			}
			if step == 1 && l.takesItems(v) {
				v.items = &modelDef{raw: v.raw.(map[string]any)["items"], domain: v.domain, owner: v.owner, up: v}
				l.parse(v.items)
				return v.items
			}
		}
	}
	return nil
}

// resolveAll is step 3, resolution and cycles in one pass: Tarjan's strongly connected components over written
// fields and models, with an explicit stack. Edges: a model reference -> that model; a model -> its fields; a
// field reference -> the field it copies; an array field -> its `items`. A link is no edge: its value is an id,
// not the target's contents. A field's settings, `items` included, are read only once its type resolves, so
// `items` is an edge only when the resolved type is an array. Components finish dependencies-first, so each
// field resolves exactly once, after what it copies.
func (l *loader) resolveAll() {
	counter := 0
	var stack []vertex
	var calls []frame
	enter := func(v vertex) {
		counter++
		m := v.tarjan()
		m.index, m.low, m.onStack = counter, counter, true
		stack = append(stack, v)
		calls = append(calls, frame{node: v})
	}
	for _, root := range l.defs {
		if root.index != 0 {
			continue
		}
		enter(root)
		for len(calls) > 0 {
			f := &calls[len(calls)-1]
			v := f.node
			vm := v.tarjan()
			if w := l.successor(f); w != nil {
				wm := w.tarjan()
				if wm.index == 0 {
					enter(w)
				} else if wm.onStack {
					vm.low = min(vm.low, wm.index)
					if w == v {
						vm.selfLoop = true
					}
				}
				continue
			}
			calls = calls[:len(calls)-1]
			if len(calls) > 0 {
				up := calls[len(calls)-1].node.tarjan()
				up.low = min(up.low, vm.low)
			}
			if vm.low != vm.index {
				continue
			}
			start := len(stack) - 1
			for stack[start] != v {
				start--
			}
			component := stack[start:]
			stack = stack[:start]
			for _, u := range component {
				um := u.tarjan()
				um.onStack, um.done = false, true
			}
			if len(component) > 1 || vm.selfLoop {
				// A cycle: every field on it fails; the problem is reported at each reference on it.
				for _, u := range component {
					if d, isDef := u.(*modelDef); isDef {
						d.failed = true
						if d.ref != refType {
							l.report(d.path(), "cycle", nil)
						}
					}
				}
			} else if d, isDef := v.(*modelDef); isDef {
				l.resolve(d)
			}
		}
	}
}

// resolve builds v.field from its resolved type plus the settings written next to it, or marks v failed.
func (l *loader) resolve(v *modelDef) {
	if v.ref == refNone || (v.ref == refField && v.refField.failed) {
		v.failed = true
		return
	}
	var base *field
	switch {
	case v.ref == refField:
		base = v.refField.field
	case v.ref == refLink:
		base = &field{kind: kindLink, typ: catalogue.idField.typ}
	case v.ref == refModel:
		base = &field{kind: kindModel, model: v.refModel.name}
	case v.refType.meta.Name == "array":
		base = &field{kind: kindArray, settings: map[string]any{}}
	default:
		base = &field{kind: kindType, typ: v.refType, settings: map[string]any{}}
	}
	// A list of links is `many: true`, never an array of links.
	if base.kind == kindLink && v.up != nil {
		l.report(v.path(), "misplaced", nil)
		v.failed = true
		return
	}
	// The settings by the word a file writes for each: `max` is max_length on text and max_items on a list.
	var named map[string]string
	var more []string
	switch base.kind {
	case kindType:
		named = base.typ.named
	case kindArray:
		named = catalogue.types["array"].named
		more = []string{"items"}
	case kindLink:
		more = linkSettings
	}
	written, _ := v.raw.(map[string]any)
	var settings map[string]any
	if base.settings != nil {
		settings = make(map[string]any, len(base.settings)+len(written))
		for k, s := range base.settings {
			settings[k] = s
		}
	}
	nullable, items, valueSet := base.nullable, base.items, base.allowed
	to, many, one := base.to, base.many, base.one
	failed := false
	before := len(l.problems)
	// What this field uses directly: the model it embeds, or the one whose field it copies. What a copy embeds was
	// checked at its source, and a chain of copies out of a virtual model fails where it leaves it.
	var used ModelKind
	switch v.ref {
	case refModel:
		used = v.refModel.kind
	case refField:
		used = v.refField.owner.kind
	}
	if used == KindVirtual && (v.owner.kind == KindTable || v.owner.kind == KindEmbedded) {
		l.report(v.path(), "virtual_stored", nil)
	} else if v.ref == refModel && used == KindTable {
		// Only an embedded model goes inside another (DDD's aggregate rule), or a virtual one inside a virtual one.
		l.report(v.path(), "not_embedded", nil)
	}
	for k := range written {
		switch {
		case k == "type" || (k == dbKey && v.up == nil):
		case k == "nullable":
			if value, ok := l.checkSetting(nil, v, k, k); ok {
				nullable = value.(bool)
			}
		case named[k] == "" && !slices.Contains(more, k):
			l.report(v.path(key(k)), "unknown_setting", nil)
		case k == "items":
			if v.items.failed {
				failed = true
			} else {
				items = v.items.field
			}
		case k == "to":
			if target, ok := l.linkTarget(v); ok {
				to = target
			}
		case base.kind == kindLink:
			flag, ok := written[k].(bool)
			switch {
			case !ok:
				l.report(v.path(key(k)), "bad_setting", nil)
			case k == "many":
				many = flag
			default:
				one = flag
			}
		default:
			name := named[k]
			if value, ok := l.checkSetting(base.typ, v, k, name); ok {
				settings[name] = value
				// A copy that writes `gt` leaves out the `gte` it would have copied, and so on.
				if _, here := written[twinOf(name)]; !here {
					delete(settings, twinOf(name))
				}
				if list, isList := value.([]string); isList && k == "values" {
					valueSet = make(map[string]struct{}, len(list))
					for _, s := range list {
						valueSet[s] = struct{}{}
					}
				}
			}
		}
	}
	// A written setting counts as present even when its value was refused, so it isn't also reported missing.
	has := func(k string) bool {
		if _, ok := written[k]; ok {
			return true
		}
		_, ok := base.settings[k]
		return settings != nil && ok
	}
	if base.kind == kindArray && items == nil && !has("items") {
		l.report(v.path(), "missing_setting", map[string]any{"setting": "items"})
	}
	if base.kind == kindType && base.typ.meta.Name == "enum" && !has("values") {
		l.report(v.path(), "missing_setting", map[string]any{"setting": "values"})
	}
	if named["scale"] != "" && has("scale") && !has("precision") {
		l.report(v.path(key("scale")), "missing_setting", map[string]any{"setting": "precision"})
	}
	if base.kind == kindLink && to == "" && !has("to") {
		l.report(v.path(), "missing_setting", map[string]any{"setting": "to"})
	}
	// Judged on the result, and reported on whichever of the two is written here (`one` if both are).
	if many && one {
		if _, here := written["one"]; here {
			l.report(v.path(key("one")), "conflicting_setting", map[string]any{"setting": "many"})
		} else {
			l.report(v.path(key("many")), "conflicting_setting", map[string]any{"setting": "one"})
		}
	}
	is := func(k string) bool { _, here := written[k]; return here }
	for _, side := range [...][2]string{{"gt", "gte"}, {"lt", "lte"}} {
		if named[side[0]] != "" && is(side[0]) && is(side[1]) {
			l.report(v.path(key(side[1])), "conflicting_setting", map[string]any{"setting": side[0]})
		}
	}
	// Judged on the result too, and only once each setting is right by itself.
	if len(settings) > 0 && !failed && len(l.problems) == before {
		for _, pair := range counts {
			fewest, some := settings[pair[0]].(int64)
			if most, limited := settings[pair[1]].(int64); some && limited && fewest > most {
				at := "min"
				if is("max") {
					at = "max"
				}
				l.report(v.path(key(at)), "bad_setting", nil)
			}
		}
		if base.kind == kindType {
			// A limit no value can meet: on whichever setting written here makes it so.
			for _, names := range badLimits(base.typ, settings) {
				l.report(v.path(key(names[slices.IndexFunc(names, is)])), "bad_setting", nil)
			}
		}
	}
	if failed || len(l.problems) > before {
		v.failed = true
		return
	}
	v.field = &field{kind: base.kind, nullable: nullable, typ: base.typ, settings: settings, allowed: valueSet, model: base.model, items: items,
		to: to, many: many, one: one}
	v.field.unpack()
	l.fields = append(l.fields, v.field)
	// The model this field nests, through any `items` (an edge of the nesting graph), and how many `items`
	// levels lie on the way: each counts toward the depth limit like a model.
	var from *modelDef
	switch {
	case v.ref == refModel:
	case base.kind == kindArray:
		if items != base.items {
			from = v.items
		} else if v.ref == refField {
			from = v.refField
		}
	case v.ref == refField:
		from = v.refField
	}
	switch {
	case v.ref == refModel:
		v.leaf = v.refModel
	case from != nil:
		v.leaf = from.leaf
	}
	switch {
	case from == nil:
		v.arrays = 0
	case from == v.items:
		v.arrays = 1 + from.arrays
	default:
		v.arrays = from.arrays
	}
}

// linkTarget is the full name of the table v's written `to` names, resolved in the domain where it's written,
// or false once reported. A field part is not_table whether or not that field exists.
func (l *loader) linkTarget(v *modelDef) (string, bool) {
	code := "bad_setting"
	if s, isText := v.raw.(map[string]any)["to"].(string); isText {
		code = "unresolved"
		if domain, name, fieldName, ok := parseRef(s); ok {
			home := domain
			if home == "" {
				home = v.domain
			}
			home += ":" + name
			target := l.nodes[home]
			if fieldName == "" && target != nil && (target.kind == KindTable || target.kind == "") {
				return home, true
			}
			_, isType := catalogue.types[name]
			if fieldName != "" || target != nil || (domain == "" && isType) {
				code = "not_table"
			}
		}
	}
	l.report(v.path(key("to")), code, nil)
	return "", false
}

// checkSetting checks the value v's key k holds against the paramRules rule of the setting name: the value to keep (as
// Field.Settings, a list copied, or a bool), or false after reporting it. A rule's absent limits are its sentinels: the
// widest int64, or 0 items.
func (l *loader) checkSetting(t *typeInfo, v *modelDef, k, name string) (any, bool) {
	rule, known := catalogue.rules[name]
	if !known {
		panic(`scalars: setting "` + k + `" has no rule`)
	}
	value := v.raw.(map[string]any)[k]
	switch rule.kind {
	case "value":
		if at, ok := limitOf(t, value); ok {
			return at, true
		}
	case "boolean":
		if b, ok := value.(bool); ok {
			return b, true
		}
	case "false":
		if b, ok := value.(bool); ok && !b {
			return b, true
		}
	case "integer":
		if n, ok := modelInt(value); ok && n >= rule.minimum && n <= rule.maximum {
			return n, true
		}
	case "array":
		list, ok := value.([]any)
		if !ok || len(list) < rule.minItems {
			break
		}
		// Entries must be strings, unique, already clean (the type's own check returns each unchanged), and within
		// maxItemBytes as UTF-8. The list is copied, so the loaded models never alias the caller's data.
		out := make([]string, 0, len(list))
		seen := make(map[string]struct{}, len(list))
		for i, entry := range list {
			s, isText := entry.(string)
			if isText {
				clean, reason := check(t.scalar, s)
				valid := reason == ""
				_, dup := seen[s]
				fits := rule.maxItemBytes == 0 || len(s) <= rule.maxItemBytes
				isText = valid && clean == s && fits && !dup
			}
			if !isText {
				l.report(v.path(key(k), segment{idx: i}), "bad_setting", nil)
				ok = false
				continue
			}
			seen[s] = struct{}{}
			out = append(out, s)
		}
		return out, ok
	default:
		panic(`scalars: setting "` + k + `" has unknown kind "` + rule.kind + `"`)
	}
	l.report(v.path(key(k)), "bad_setting", nil)
	return nil, false
}

// depthFrame is one frame of the depth walk: a model, its next field, and its depth so far.
type depthFrame struct {
	model *modelNode
	i, d  int
}

// depths is step 4, nesting depth: the longest chain of levels, where each model and each `items` is one level
// (acyclic now: fields on cycles failed above). Post-order with an explicit stack. A model of plain fields has
// depth 1; a field adds its `items` levels plus the depth of the model it nests.
func (l *loader) depths() {
	depth := make(map[*modelNode]int, len(l.nodes))
	fieldDepth := func(d *modelDef) int {
		if d.leaf == nil {
			return d.arrays
		}
		return d.arrays + depth[d.leaf]
	}
	open := map[*modelNode]bool{}
	for _, start := range l.nodes {
		if _, done := depth[start]; done {
			continue
		}
		calls := []depthFrame{{start, 0, 1}}
		open[start] = true
		for len(calls) > 0 {
			f := &calls[len(calls)-1]
			if f.i < len(f.model.list) {
				d := f.model.list[f.i]
				if _, done := depth[d.leaf]; d.leaf != nil && !done {
					// Visit the nested model first, then come back to this field.
					if open[d.leaf] {
						panic(`scalars: model cycle through "` + d.leaf.name + `" survived resolution`)
					}
					open[d.leaf] = true
					calls = append(calls, depthFrame{d.leaf, 0, 1})
					continue
				}
				f.i++
				if !d.failed {
					f.d = max(f.d, 1+fieldDepth(d))
				}
				continue
			}
			delete(open, f.model)
			depth[f.model] = f.d
			calls = calls[:len(calls)-1]
		}
	}
	// Reported once per too-deep chain: at the outermost too-deep model, on each field that makes it too deep.
	inner := map[*modelNode]bool{}
	for m, d := range depth {
		if d <= maxDepth {
			continue
		}
		for _, f := range m.list {
			if f.leaf != nil && depth[f.leaf] > maxDepth {
				inner[f.leaf] = true
			}
		}
	}
	for m, d := range depth {
		if d <= maxDepth || inner[m] {
			continue
		}
		for _, f := range m.list {
			if !f.failed && 1+fieldDepth(f) > maxDepth {
				l.report(f.segments, "too_deep", map[string]any{"max": int64(maxDepth)})
			}
		}
	}
}

// entry is one field of a Model: its name and its resolved field.
type entry struct {
	name  string
	field *field
}

// Model is one model of a loaded models file. It is safe for concurrent use: nothing changes after load. Only
// Models builds one; a zero Model is not usable.
type Model struct {
	name    string
	kind    ModelKind
	fields  map[string]*field
	entries []entry // built once, not per payload
}

// Name is the model's full "domain:model" name.
func (m *Model) Name() string { return m.name }

// Kind is what the model is for: KindTable, KindEmbedded or KindVirtual.
func (m *Model) Kind() ModelKind { return m.kind }

// Fields gives every field by name, resolved. A table's implicit id is one of them; an embedded model is named,
// not expanded. The map and all it holds are copies: changing them changes nothing in the model.
func (m *Model) Fields() map[string]Field {
	out := make(map[string]Field, len(m.entries))
	for _, e := range m.entries {
		out[e.name] = e.field.public()
	}
	return out
}

// ModelSet is a loaded models file: Get("domain:model") and All, every full name, sorted. Only Models builds one.
type ModelSet struct {
	all    []string
	byName map[string]*Model
}

// All gives every full model name, sorted. The slice is a copy: changing it changes nothing in the set.
func (s *ModelSet) All() []string { return slices.Clone(s.all) }

// Get finds a model by its full "domain:model" name, exactly.
func (s *ModelSet) Get(name string) (*Model, bool) {
	m, ok := s.byName[name]
	return m, ok
}

// Models loads a models file, parsed JSON as encoding/json decodes it (never a path). It returns the set, or a
// *ModelsError listing every problem in the file, sorted.
func Models(data any) (*ModelSet, error) {
	catalogueOnce.Do(buildCatalogue)
	root, ok := data.(map[string]any)
	if !ok {
		return nil, &ModelsError{sortedProblems([]located{locate(nil, "not_object", map[string]any{}, "")})}
	}
	l := &loader{nodes: map[string]*modelNode{}}
	l.names(root)
	for _, d := range l.defs {
		l.parse(d)
	}
	l.resolveAll()
	l.depths()
	if len(l.problems) > 0 {
		return nil, &ModelsError{sortedProblems(l.problems)}
	}
	set := &ModelSet{all: make([]string, 0, len(l.nodes)), byName: make(map[string]*Model, len(l.nodes))}
	for name, node := range l.nodes {
		m := &Model{name: name, kind: node.kind, fields: make(map[string]*field, len(node.list)+1), entries: make([]entry, 0, len(node.list)+1)}
		// A table's implicit id: a uuid v7, missing or nil until the record is saved.
		if node.kind == KindTable {
			m.fields[idField] = catalogue.idField
			m.entries = append(m.entries, entry{idField, catalogue.idField})
		}
		for _, d := range node.list {
			f := d.segments[2].key
			m.fields[f] = d.field
			m.entries = append(m.entries, entry{f, d.field})
		}
		set.byName[name] = m
		set.all = append(set.all, name)
	}
	slices.Sort(set.all)
	// Each model field points at its Model once, here, so validate never looks a model up by name.
	for _, f := range l.fields {
		if f.kind == kindModel {
			f.target = set.byName[f.model]
		}
	}
	return set, nil
}

// loc is a location: a link to its parent, so a deep value costs nothing; the segments are built only for a
// problem.
type loc struct {
	up *loc
	segment
}

// walker is one Validate, IsValid or Patch call. first stops the walk at the first problem.
type walker struct {
	problems []located
	first    bool
}

func (w *walker) report(at *loc, code string, params map[string]any, message string) {
	n := 0
	for l := at; l != nil; l = l.up {
		n++
	}
	segments := make([]segment, n)
	for l := at; l != nil; l = l.up {
		n--
		segments[n] = l.segment
	}
	w.problems = append(w.problems, locate(segments, code, params, message))
}

func (w *walker) stopped() bool { return w.first && len(w.problems) > 0 }

// Validate checks a payload as encoding/json decodes it. It returns the cleaned payload (declared keys only,
// normalized values, an int field as an int64, a missing nullable key as nil), or a *ModelError listing every
// problem, sorted.
func (m *Model) Validate(payload any) (map[string]any, error) {
	w := walker{}
	out := w.root(m, payload, false)
	if len(w.problems) > 0 {
		return nil, &ModelError{sortedProblems(w.problems)}
	}
	return out, nil
}

// IsValid reports whether Validate would succeed. It stops at the first problem.
func (m *Model) IsValid(payload any) bool {
	w := walker{first: true}
	w.root(m, payload, false)
	return len(w.problems) == 0
}

// Patch checks a partial update (RFC 7396 JSON Merge Patch, top level) and returns only the keys sent, cleaned. A
// missing key is left alone, nil clears the field (refused unless it's nullable), an unknown key is an error, and a
// value sent is checked whole, an embedded value included. Problems come back as a *ModelError, as from Validate.
func (m *Model) Patch(payload any) (map[string]any, error) {
	w := walker{}
	out := w.root(m, payload, true)
	if len(w.problems) > 0 {
		return nil, &ModelError{sortedProblems(w.problems)}
	}
	return out, nil
}

func (w *walker) root(m *Model, payload any, partial bool) map[string]any {
	obj, ok := payload.(map[string]any)
	if !ok {
		w.report(nil, "not_object", map[string]any{}, "")
		return nil
	}
	return w.object(m, obj, nil, partial)
}

// object is a value of model m at location at; partial (a patch's top level) visits only the keys sent.
func (w *walker) object(model *Model, obj map[string]any, at *loc, partial bool) map[string]any {
	out := make(map[string]any, len(model.entries))
	present := 0
	for _, e := range model.entries {
		value, has := obj[e.name]
		if has {
			present++
		} else if partial {
			continue
		}
		here := loc{at, key(e.name)}
		out[e.name] = w.walk(e.field, value, &here)
		if w.stopped() {
			return nil
		}
	}
	// Every key is a declared field unless the payload has more keys than the declared ones it holds.
	if present < len(obj) {
		for k := range obj {
			if _, declared := model.fields[k]; !declared {
				w.report(&loc{at, key(k)}, "unknown_field", map[string]any{}, "")
				if w.stopped() {
					return nil
				}
			}
		}
	}
	return out
}

// walk is the cleaned v, which sits at location at (nil for the root). Recursion follows the models, at most
// maxDepth levels, never the input.
func (w *walker) walk(f *field, v any, at *loc) any {
	if v == nil {
		if !f.nullable {
			w.report(at, "required", map[string]any{}, "")
		}
		return nil
	}
	if f.kind == kindLink && f.many {
		return w.ids(f.typ, v, at)
	}
	switch f.kind {
	case kindType, kindLink: // a link without many is checked exactly as a field of its id type
		t := f.typ
		r, reason := check(t.scalar, v)
		if reason != "" {
			w.failure(at, t, reason, f.kind == kindLink)
			return nil
		}
		if f.limited {
			for _, l := range f.limits {
				if !f.keeps(l, r) {
					p := map[string]any{"type": t.meta.Name}
					if l.name != "blank" { // it has no limit to name
						p["limit"] = l.at
					}
					w.report(at, l.name, p, "")
				}
			}
			s, _ := r.(string)
			if _, in := f.allowed[s]; f.values != nil && !in {
				w.report(at, "not_allowed", map[string]any{"type": t.meta.Name, "values": slices.Clone(f.values)}, "")
			}
			if f.precision > 0 && !fitsNumeric(s, f.precision, f.scale) {
				w.report(at, "too_many_digits", map[string]any{"type": t.meta.Name, "precision": f.precision, "scale": f.scale}, "")
			}
		}
		return r
	case kindModel:
		obj, ok := v.(map[string]any)
		if !ok {
			w.report(at, "not_object", map[string]any{}, "")
			return nil
		}
		return w.object(f.target, obj, at, false)
	}
	list, ok := v.([]any)
	if !ok {
		w.report(at, "not_list", map[string]any{}, "")
		return nil
	}
	for _, l := range f.limits {
		if !f.keeps(l, v) {
			w.report(at, l.name, map[string]any{"type": "array", "limit": l.at}, "")
		}
	}
	if w.stopped() {
		return nil
	}
	out := make([]any, len(list))
	for i, x := range list {
		here := loc{at, segment{idx: i}}
		out[i] = w.walk(f.items, x, &here)
		if w.stopped() {
			return nil
		}
	}
	return out
}

// failure reports a scalar's failure: the reason is the code; a type-level too_long reads like the field's, with
// the type's limit as max. A link given something not a string (the record itself, say) is not_id.
func (w *walker) failure(at *loc, t *typeInfo, reason Reason, link bool) {
	if link && reason == ReasonWrongKind {
		w.report(at, "not_id", map[string]any{"type": t.meta.Name}, "")
		return
	}
	params := map[string]any{"type": t.meta.Name}
	if reason == ReasonTooLong {
		params["max"] = int64(t.scalar.(*TextScalar).maxLen)
	}
	w.report(at, string(reason), params, t.meta.Error)
}

// ids is a many link's list of ids: each entry a leaf, never nil, compared after cleaning so no id is listed
// twice.
func (w *walker) ids(t *typeInfo, v any, at *loc) any {
	list, ok := v.([]any)
	if !ok {
		w.report(at, "not_list", map[string]any{}, "")
		return nil
	}
	out := make([]any, len(list))
	seen := make(map[string]struct{}, len(list))
	for i, x := range list {
		here := loc{at, segment{idx: i}}
		if x == nil {
			w.report(&here, "required", map[string]any{}, "")
		} else if r, reason := check(t.scalar, x); reason != "" {
			w.failure(&here, t, reason, true)
		} else {
			id := r.(string)
			if _, dup := seen[id]; dup {
				w.report(&here, "duplicate", map[string]any{"type": t.meta.Name}, "")
			} else {
				seen[id] = struct{}{}
			}
			out[i] = id
		}
		if w.stopped() {
			return nil
		}
	}
	return out
}

// fitsNumeric rejects exactly what Postgres numeric(p, s) refuses, in one pass over the cleaned text t
// (`-?[0-9]+(\.[0-9]+)?`): R = round(|value| * 10^s), half away from zero, must have at most p digits.
func fitsNumeric(t string, p, s int64) bool {
	start := 0
	if strings.HasPrefix(t, "-") {
		start = 1
	}
	dot := strings.IndexByte(t[start:], '.')
	if dot >= 0 {
		dot += start
	}
	intLen := len(t) - start
	if dot >= 0 {
		intLen = dot - start
	}
	n := len(t) - start // digits, the point left out
	if dot >= 0 {
		n--
	}
	digitAt := func(i int) int {
		j := start + i
		if dot >= 0 && i >= intLen {
			j++
		}
		return int(t[j]) - '0'
	}
	k := intLen + int(s) // digits of the value R keeps (load bounds s, so this can't overflow)
	if k < 0 {
		return true // rounds to 0
	}
	z := 0 // the first nonzero digit
	for z < n && digitAt(z) == 0 {
		z++
	}
	kept := min(k, n)
	width := 0 // digits of R before any carry (padding zeros count)
	if z < kept {
		width = k - z
	}
	carry := k < n && digitAt(k) >= 5
	nines := k <= n // padding zeros aren't 9s
	for i := z; nines && i < kept; i++ {
		if digitAt(i) != 9 {
			nines = false
		}
	}
	extra := 0
	if carry && nines {
		extra = 1
	}
	return int64(width+extra) <= p
}
