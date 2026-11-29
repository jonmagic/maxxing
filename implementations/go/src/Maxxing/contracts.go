package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	goSourcePrefix   = "implementations/go/src/Maxxing/"
	maxManifestBytes = 1 << 20
	maxSourceBytes   = 256 << 10
	maxProposalBytes = 1 << 20
	maxGoals         = 128
	maxGoalPaths     = 64
	maxDailyCalls    = 10
)

var goSourceName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]*\.go$`)
var goContractID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

type queueRoute struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
	Effort   string `json:"effort"`
}

type queueCheck struct {
	Args           []string `json:"args"`
	ExpectedOutput string   `json:"expectedOutput"`
}

type queueGoal struct {
	ID            string       `json:"id"`
	AmbitionID    string       `json:"ambitionId"`
	Title         string       `json:"title"`
	Body          string       `json:"body"`
	Language      string       `json:"language"`
	EditableFiles []string     `json:"editableFiles"`
	ContextFiles  []string     `json:"contextFiles"`
	Checks        []queueCheck `json:"checks"`
}

type queueManifest struct {
	OpenAICallsPerDay    int         `json:"openAiCallsPerDay"`
	RetryFailedCandidate *bool       `json:"retryFailedCandidate,omitempty"`
	OpenAIBuilder        queueRoute  `json:"openAiBuilder"`
	CopilotBuilder       queueRoute  `json:"copilotBuilder"`
	CopilotReviewer      queueRoute  `json:"copilotReviewer"`
	Goals                []queueGoal `json:"goals"`
}

// Read object members before decoding into structs: encoding/json otherwise
// accepts duplicate keys and case-insensitive matches for struct fields.
func contractObject(data []byte, keys ...string) (map[string]json.RawMessage, error) {
	d := json.NewDecoder(bytes.NewReader(data))
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return nil, fmt.Errorf("expected JSON object")
	}
	fields := make(map[string]json.RawMessage)
	for d.More() {
		token, err := d.Token()
		if err != nil {
			return nil, err
		}
		key, ok := token.(string)
		if !ok {
			return nil, fmt.Errorf("expected JSON field name")
		}
		allowed := false
		for _, name := range keys {
			if key == name {
				allowed = true
				break
			}
		}
		if !allowed {
			return nil, fmt.Errorf("unknown field %q", key)
		}
		if _, ok := fields[key]; ok {
			return nil, fmt.Errorf("duplicate field %q", key)
		}
		var value json.RawMessage
		if err := d.Decode(&value); err != nil {
			return nil, fmt.Errorf("field %q: %w", key, err)
		}
		fields[key] = value
	}
	if _, err := d.Token(); err != nil {
		return nil, err
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, fmt.Errorf("unexpected data after JSON object")
	}
	return fields, nil
}

func contractField(fields map[string]json.RawMessage, key string, dst any) error {
	value, ok := fields[key]
	if !ok || bytes.Equal(value, []byte("null")) {
		return fmt.Errorf("field %q is required and cannot be null", key)
	}
	if err := json.Unmarshal(value, dst); err != nil {
		return fmt.Errorf("field %q: %w", key, err)
	}
	return nil
}

func contractText(data []byte, limit int) error {
	if len(data) > limit || !utf8.Valid(data) {
		return fmt.Errorf("input exceeds %d bytes or contains invalid UTF-8 text", limit)
	}
	return nil
}

func contractJSONText(data []byte, limit int) error {
	if err := contractText(data, limit); err != nil {
		return err
	}
	if !validTextEscapes(data) {
		return fmt.Errorf("invalid Unicode escape in JSON text")
	}
	return nil
}

// encoding/json substitutes U+FFFD for an unpaired surrogate. Reject it before
// decoding so an invalid input cannot match or hash as a different string.
func validTextEscapes(data []byte) bool {
	inString := false
	for i := 0; i < len(data); i++ {
		if data[i] == '"' {
			inString = !inString
			continue
		}
		if !inString || data[i] != '\\' {
			continue
		}
		i++
		if i == len(data) {
			return false
		}
		if data[i] != 'u' {
			continue
		}
		if i+5 > len(data) {
			return false
		}
		value, err := strconv.ParseUint(string(data[i+1:i+5]), 16, 16)
		if err != nil || value >= 0xdc00 && value <= 0xdfff {
			return false
		}
		i += 4
		if value < 0xd800 || value > 0xdbff {
			continue
		}
		if i+7 > len(data) || data[i+1] != '\\' || data[i+2] != 'u' {
			return false
		}
		low, err := strconv.ParseUint(string(data[i+3:i+7]), 16, 16)
		if err != nil || low < 0xdc00 || low > 0xdfff {
			return false
		}
		i += 6
	}
	return true
}

func nonblank(s string) bool { return strings.TrimSpace(s) != "" }

func parseQueueRoute(data []byte) (queueRoute, error) {
	var route queueRoute
	fields, err := contractObject(data, "provider", "model", "effort")
	if err != nil {
		return route, err
	}
	for _, field := range []struct {
		key string
		dst *string
	}{{"provider", &route.Provider}, {"model", &route.Model}, {"effort", &route.Effort}} {
		if err := contractField(fields, field.key, field.dst); err != nil {
			return route, err
		}
		if !nonblank(*field.dst) {
			return route, fmt.Errorf("field %q is blank", field.key)
		}
	}
	return route, nil
}

func parseQueueManifest(data []byte) (queueManifest, error) {
	var manifest queueManifest
	if err := contractJSONText(data, maxManifestBytes); err != nil {
		return manifest, err
	}
	fields, err := contractObject(data, "openAiCallsPerDay", "retryFailedCandidate", "openAiBuilder", "copilotBuilder", "copilotReviewer", "goals")
	if err != nil {
		return manifest, err
	}
	if err := contractField(fields, "openAiCallsPerDay", &manifest.OpenAICallsPerDay); err != nil {
		return manifest, err
	}
	if manifest.OpenAICallsPerDay < 0 || manifest.OpenAICallsPerDay > maxDailyCalls {
		return manifest, fmt.Errorf("openAiCallsPerDay must be in [0, %d]", maxDailyCalls)
	}
	if _, ok := fields["retryFailedCandidate"]; ok {
		if err := contractField(fields, "retryFailedCandidate", &manifest.RetryFailedCandidate); err != nil {
			return manifest, err
		}
	}
	for _, entry := range []struct {
		key      string
		provider string
		dst      *queueRoute
	}{{"openAiBuilder", "openai", &manifest.OpenAIBuilder}, {"copilotBuilder", "copilot", &manifest.CopilotBuilder}, {"copilotReviewer", "copilot", &manifest.CopilotReviewer}} {
		*entry.dst, err = parseQueueRoute(fields[entry.key])
		if err != nil {
			return manifest, fmt.Errorf("%s: %w", entry.key, err)
		}
		if entry.dst.Provider != entry.provider {
			return manifest, fmt.Errorf("%s requires the %s provider", entry.key, entry.provider)
		}
	}
	for _, builder := range []queueRoute{manifest.OpenAIBuilder, manifest.CopilotBuilder} {
		if strings.EqualFold(strings.TrimSpace(builder.Model), strings.TrimSpace(manifest.CopilotReviewer.Model)) {
			return manifest, fmt.Errorf("reviewer model must differ from both builder models")
		}
	}
	var goals []json.RawMessage
	if err := contractField(fields, "goals", &goals); err != nil {
		return manifest, err
	}
	if len(goals) == 0 || len(goals) > maxGoals {
		return manifest, fmt.Errorf("goals must contain 1 to %d entries", maxGoals)
	}
	ids := make(map[string]bool)
	spellings := make(map[string]string)
	for i, raw := range goals {
		goal, err := parseQueueGoal(raw)
		if err != nil {
			return manifest, fmt.Errorf("goal %d: %w", i, err)
		}
		id := strings.ToLower(goal.ID)
		if ids[id] {
			return manifest, fmt.Errorf("duplicate goal ID %q", goal.ID)
		}
		ids[id] = true
		for _, paths := range [][]string{goal.EditableFiles, goal.ContextFiles} {
			for _, path := range paths {
				key := strings.ToLower(path)
				if prior, ok := spellings[key]; ok && prior != path {
					return manifest, fmt.Errorf("case-aliased path %q", path)
				}
				spellings[key] = path
			}
		}
		manifest.Goals = append(manifest.Goals, goal)
	}
	return manifest, nil
}

func validGoPath(path string, editable bool) bool {
	name, ok := strings.CutPrefix(path, goSourcePrefix)
	if !ok || len(path) > 256 || !goSourceName.MatchString(name) {
		return false
	}
	lower := strings.ToLower(name)
	return !editable || (lower != "main.go" && !strings.Contains(lower, "fixture"))
}

func parseQueueGoal(data []byte) (queueGoal, error) {
	goal := queueGoal{Language: "go"}
	fields, err := contractObject(data, "id", "ambitionId", "title", "body", "language", "editableFiles", "contextFiles", "checks")
	if err != nil {
		return goal, err
	}
	for _, field := range []struct {
		key string
		dst *string
	}{{"id", &goal.ID}, {"ambitionId", &goal.AmbitionID}, {"title", &goal.Title}, {"body", &goal.Body}} {
		if err := contractField(fields, field.key, field.dst); err != nil {
			return goal, err
		}
		if !nonblank(*field.dst) {
			return goal, fmt.Errorf("field %q is blank", field.key)
		}
	}
	if !goContractID.MatchString(goal.ID) || !goContractID.MatchString(goal.AmbitionID) ||
		len(goal.Title) > 512 || len(goal.Body) > 64*1024 {
		return goal, fmt.Errorf("invalid goal identity or text length")
	}
	if _, ok := fields["language"]; ok {
		if err := contractField(fields, "language", &goal.Language); err != nil {
			return goal, err
		}
	}
	if goal.Language != "go" {
		return goal, fmt.Errorf("unsupported language %q", goal.Language)
	}
	if err := contractField(fields, "editableFiles", &goal.EditableFiles); err != nil {
		return goal, err
	}
	if err := contractField(fields, "contextFiles", &goal.ContextFiles); err != nil {
		return goal, err
	}
	if len(goal.EditableFiles) == 0 || len(goal.EditableFiles)+len(goal.ContextFiles) > maxGoalPaths {
		return goal, fmt.Errorf("invalid editable/context path count")
	}
	paths := make(map[string]bool)
	for i, list := range [][]string{goal.EditableFiles, goal.ContextFiles} {
		for _, path := range list {
			key := strings.ToLower(path)
			if !validGoPath(path, i == 0) || paths[key] {
				return goal, fmt.Errorf("invalid or duplicate path %q", path)
			}
			paths[key] = true
		}
	}
	var checks []json.RawMessage
	if err := contractField(fields, "checks", &checks); err != nil {
		return goal, err
	}
	if len(checks) == 0 || len(checks) > 32 {
		return goal, fmt.Errorf("goal requires 1 to 32 checks")
	}
	seenChecks := make(map[string]bool)
	for i, raw := range checks {
		check, err := parseQueueCheck(raw)
		if err != nil {
			return goal, fmt.Errorf("check %d: %w", i, err)
		}
		encoded, err := json.Marshal(check)
		if err != nil {
			return goal, err
		}
		if seenChecks[string(encoded)] {
			return goal, fmt.Errorf("duplicate check %d", i)
		}
		seenChecks[string(encoded)] = true
		goal.Checks = append(goal.Checks, check)
	}
	return goal, nil
}

func parseQueueCheck(data []byte) (queueCheck, error) {
	var check queueCheck
	fields, err := contractObject(data, "args", "expectedOutput")
	if err != nil {
		return check, err
	}
	var arguments []json.RawMessage
	if err := contractField(fields, "args", &arguments); err != nil {
		return check, err
	}
	if len(arguments) > 32 {
		return check, fmt.Errorf("check has too many arguments")
	}
	check.Args = make([]string, 0, len(arguments))
	for _, raw := range arguments {
		var arg string
		if bytes.Equal(raw, []byte("null")) || json.Unmarshal(raw, &arg) != nil || strings.ContainsRune(arg, 0) || len(arg) > 1024 {
			return check, fmt.Errorf("invalid check argument")
		}
		check.Args = append(check.Args, arg)
	}
	if err := contractField(fields, "expectedOutput", &check.ExpectedOutput); err != nil {
		return check, err
	}
	if len(check.ExpectedOutput) > 16*1024 {
		return check, fmt.Errorf("expected output exceeds byte limit")
	}
	return check, nil
}

func behavioralContractHash(goal queueGoal) (string, error) {
	language := goal.Language
	if language == "" {
		language = "go"
	}
	behavior := struct {
		ID            string       `json:"id"`
		AmbitionID    string       `json:"ambitionId"`
		Body          string       `json:"body"`
		Language      string       `json:"language"`
		EditableFiles []string     `json:"editableFiles"`
		ContextFiles  []string     `json:"contextFiles"`
		Checks        []queueCheck `json:"checks"`
	}{goal.ID, goal.AmbitionID, goal.Body, language, goal.EditableFiles, goal.ContextFiles, goal.Checks}
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(behavior); err != nil {
		return "", err
	}
	// Go escapes the two Unicode line separators even with HTML escaping off.
	// Convert only genuine escapes, not escaped backslashes followed by text.
	data := bytes.TrimSuffix(buf.Bytes(), []byte{'\n'})
	var compact bytes.Buffer
	for i := 0; i < len(data); i++ {
		if data[i] == '\\' && i+1 < len(data) {
			if bytes.HasPrefix(data[i:], []byte(`\u2028`)) {
				compact.WriteRune('\u2028')
				i += 5
				continue
			}
			if bytes.HasPrefix(data[i:], []byte(`\u2029`)) {
				compact.WriteRune('\u2029')
				i += 5
				continue
			}
			compact.WriteByte(data[i])
			i++
		}
		compact.WriteByte(data[i])
	}
	return fmt.Sprintf("%x", sha256.Sum256(compact.Bytes())), nil
}

type proposalEdit struct {
	Path string  `json:"path"`
	Old  *string `json:"old"`
	New  string  `json:"new"`
}

func parseGoProposal(data []byte) ([]proposalEdit, error) {
	if err := contractJSONText(data, maxProposalBytes); err != nil {
		return nil, err
	}
	fields, err := contractObject(data, "edits")
	if err != nil {
		return nil, err
	}
	var items []json.RawMessage
	if err := contractField(fields, "edits", &items); err != nil {
		return nil, err
	}
	if len(items) == 0 || len(items) > 256 {
		return nil, fmt.Errorf("proposal must contain 1 to 256 edits")
	}
	edits := make([]proposalEdit, 0, len(items))
	for i, item := range items {
		fields, err := contractObject(item, "path", "old", "new")
		if err != nil {
			return nil, fmt.Errorf("edit %d: %w", i, err)
		}
		var edit proposalEdit
		if err := contractField(fields, "path", &edit.Path); err != nil {
			return nil, fmt.Errorf("edit %d: %w", i, err)
		}
		if err := contractField(fields, "new", &edit.New); err != nil {
			return nil, fmt.Errorf("edit %d: %w", i, err)
		}
		old, ok := fields["old"]
		if !ok {
			return nil, fmt.Errorf("edit %d: missing old field", i)
		}
		if err := json.Unmarshal(old, &edit.Old); err != nil {
			return nil, fmt.Errorf("edit %d old: %w", i, err)
		}
		edits = append(edits, edit)
	}
	return edits, nil
}

// A source map entry means the path exists, even if its buffer is empty.
// Matches are located against the original buffers, never earlier edits.
func planGoProposal(goal queueGoal, sources map[string][]byte, data []byte) (map[string][]byte, error) {
	edits, err := parseGoProposal(data)
	if err != nil {
		return nil, err
	}
	type replacement struct {
		start, end int
		text       string
	}
	allowed := make(map[string]bool)
	for _, path := range goal.EditableFiles {
		allowed[path] = true
	}
	pending := make(map[string][]replacement)
	result := make(map[string][]byte)
	for _, edit := range edits {
		path := edit.Path
		if !allowed[path] || !validGoPath(path, true) {
			return nil, fmt.Errorf("path is not editable: %q", path)
		}
		original, exists := sources[path]
		for existing := range sources {
			if existing != path && strings.EqualFold(existing, path) {
				return nil, fmt.Errorf("source path aliases %q: %q", path, existing)
			}
		}
		if len(edit.New) > maxSourceBytes {
			return nil, fmt.Errorf("replacement exceeds source limit: %q", path)
		}
		if edit.Old == nil {
			if _, created := result[path]; exists || created {
				return nil, fmt.Errorf("creation requires a unique absent path: %q", path)
			}
			result[path] = []byte(edit.New)
			continue
		}
		if !exists || *edit.Old == "" || *edit.Old == edit.New {
			return nil, fmt.Errorf("replacement requires an existing path and nonempty, changed old text: %q", path)
		}
		if err := contractText(original, maxSourceBytes); err != nil {
			return nil, fmt.Errorf("source %q: %w", path, err)
		}
		fragment := []byte(*edit.Old)
		start := bytes.Index(original, fragment)
		if start < 0 || bytes.Index(original[start+1:], fragment) >= 0 {
			return nil, fmt.Errorf("old fragment must match exactly once: %q", path)
		}
		pending[path] = append(pending[path], replacement{start, start + len(fragment), edit.New})
	}
	for path, changes := range pending {
		sort.Slice(changes, func(i, j int) bool { return changes[i].start < changes[j].start })
		original := sources[path]
		cursor, size := 0, len(original)
		for _, change := range changes {
			if change.start < cursor {
				return nil, fmt.Errorf("overlapping edits: %q", path)
			}
			size += len(change.text) - (change.end - change.start)
			cursor = change.end
		}
		if size > maxSourceBytes {
			return nil, fmt.Errorf("result exceeds source limit: %q", path)
		}
		buffer := make([]byte, 0, size)
		cursor = 0
		for _, change := range changes {
			buffer = append(buffer, original[cursor:change.start]...)
			buffer = append(buffer, change.text...)
			cursor = change.end
		}
		buffer = append(buffer, original[cursor:]...)
		if bytes.Equal(buffer, original) {
			return nil, fmt.Errorf("edits leave source unchanged: %q", path)
		}
		result[path] = buffer
	}
	return result, nil
}

func goContractsFixture() error {
	const path = goSourcePrefix + "sample.go"
	const newPath = goSourcePrefix + "added.go"
	const manifestJSON = `{"openAiCallsPerDay":0,"openAiBuilder":{"provider":"openai","model":"a","effort":"low"},"copilotBuilder":{"provider":"copilot","model":"b","effort":"low"},"copilotReviewer":{"provider":"copilot","model":"c","effort":"high"},"goals":[{"id":"g","ambitionId":"a","title":"title","body":"<body>","editableFiles":["` + path + `","` + newPath + `"],"contextFiles":["` + goSourcePrefix + `main.go"],"checks":[{"args":["selfcheck"],"expectedOutput":"selfcheck passed"}]}]}`
	manifest, err := parseQueueManifest([]byte(manifestJSON))
	if err != nil {
		return err
	}
	goal := manifest.Goals[0]
	if goal.Language != "go" {
		return fmt.Errorf("missing default Go language")
	}
	const canonical = `{"id":"g","ambitionId":"a","body":"<body>","language":"go","editableFiles":["` + path + `","` + newPath + `"],"contextFiles":["` + goSourcePrefix + `main.go"],"checks":[{"args":["selfcheck"],"expectedOutput":"selfcheck passed"}]}`
	hash, err := behavioralContractHash(goal)
	if err != nil || hash != fmt.Sprintf("%x", sha256.Sum256([]byte(canonical))) {
		return fmt.Errorf("unexpected behavioral hash: %q (%v)", hash, err)
	}
	retitled := goal
	retitled.Title = "another title"
	if got, err := behavioralContractHash(retitled); err != nil || hash != got {
		return fmt.Errorf("display title changed behavioral hash: %v", err)
	}
	retitled.Body += " changed"
	if got, err := behavioralContractHash(retitled); err != nil || hash == got {
		return fmt.Errorf("body change did not change behavioral hash: %v", err)
	}
	for i, bad := range []string{
		strings.Replace(manifestJSON, `"<body>"`, `"\ud800"`, 1),
		strings.Replace(manifestJSON, `"openAiCallsPerDay":0`, `"openAiCallsPerDay":11`, 1),
		strings.Replace(manifestJSON, `"copilotReviewer":{"provider":"copilot"`, `"copilotReviewer":{"provider":"openai"`, 1),
		strings.Replace(manifestJSON, `{"args":["selfcheck"],"expectedOutput":"selfcheck passed"}`,
			`{"args":["selfcheck"],"expectedOutput":"selfcheck passed"},{"expectedOutput":"selfcheck passed","args":["selfcheck"]}`, 1),
		strings.Replace(manifestJSON, `"id":"g"`, `"ID":"g"`, 1),
		strings.Replace(manifestJSON, `"id":"g"`, `"id":"g","id":"g"`, 1),
		strings.Replace(manifestJSON, path, goSourcePrefix+"main.go", 1),
		strings.Replace(manifestJSON, newPath, goSourcePrefix+"SAMPLE.go", 1),
		strings.Replace(manifestJSON, `"model":"c"`, `"model":"b"`, 1),
		strings.Replace(manifestJSON, `"selfcheck"`, "\"\xff\"", 1),
	} {
		if _, err := parseQueueManifest([]byte(bad)); err == nil {
			return fmt.Errorf("accepted invalid manifest case %d", i)
		}
	}
	withBOM, err := parseQueueManifest([]byte(strings.Replace(manifestJSON, `"<body>"`, `"a\uFEFFb"`, 1)))
	if err != nil || withBOM.Goals[0].Body != "a\ufeffb" {
		return fmt.Errorf("valid U+FEFF in JSON string data was not preserved: %v", err)
	}
	withNUL, err := parseQueueManifest([]byte(strings.Replace(manifestJSON, `"expectedOutput":"selfcheck passed"`,
		`"expectedOutput":"a\u0000b"`, 1)))
	if err != nil || withNUL.Goals[0].Checks[0].ExpectedOutput != "a\x00b" {
		return fmt.Errorf("binary expected stdout was not preserved: %v", err)
	}
	badArgument := strings.Replace(manifestJSON, `"args":["selfcheck"]`, `"args":["a\u0000b"]`, 1)
	if _, err := parseQueueManifest([]byte(badArgument)); err == nil {
		return fmt.Errorf("accepted NUL in a command argument")
	}
	const prefix = `{"edits":[`
	const suffix = `]}`
	const first = `{"path":"` + path + `","old":"alpha","new":"one"}`
	const second = `{"path":"` + path + `","old":"omega","new":"two"}`
	const create = `{"path":"` + newPath + `","old":null,"new":"package main\n"}`
	surrogate := `{"edits":[{"path":"` + path + `","old":"\ud800","new":"x"}]}`
	if _, err := planGoProposal(goal, map[string][]byte{path: []byte("�")}, []byte(surrogate)); err == nil {
		return fmt.Errorf("surrogate incorrectly matched a replacement character")
	}
	for _, raw := range []string{`"\ud83d\ude03"`, `"\\ud800"`, `"😃"`} {
		if !validTextEscapes([]byte(raw)) {
			return fmt.Errorf("rejected valid JSON text %s", raw)
		}
	}
	literalSource := []byte("package main\n// alpha \"\\ud800\"\n")
	literalResult, err := planGoProposal(goal, map[string][]byte{path: literalSource}, []byte(prefix+first+suffix))
	if err != nil || !bytes.Equal(literalResult[path], bytes.Replace(literalSource, []byte("alpha"), []byte("one"), 1)) {
		return fmt.Errorf("valid source text was treated as JSON: %v", err)
	}
	bomSource := []byte("\ufeffpackage main\n// alpha\n")
	bomResult, err := planGoProposal(goal, map[string][]byte{path: bomSource}, []byte(prefix+first+suffix))
	if err != nil || !bytes.Equal(bomResult[path], []byte("\ufeffpackage main\n// one\n")) {
		return fmt.Errorf("valid source BOM was not preserved: %v", err)
	}
	sources := map[string][]byte{path: []byte("alpha aaa omega")}
	result, err := planGoProposal(goal, sources, []byte(prefix+second+","+create+","+first+suffix))
	if err != nil {
		return err
	}
	if len(result) != 2 || string(result[path]) != "one aaa two" || string(result[newPath]) != "package main\n" || string(sources[path]) != "alpha aaa omega" {
		return fmt.Errorf("unexpected materialized buffers")
	}
	for i, bad := range []string{
		strings.Replace(first, path, "AGENTS.md", 1),
		strings.Replace(first, path, goSourcePrefix+"main.go", 1),
		strings.Replace(first, path, goSourcePrefix+"Sample.go", 1),
		strings.Replace(first, `"path":`, `"Path":`, 1),
		strings.Replace(first, `"old":"alpha"`, `"old":"alpha","old":"alpha"`, 1),
		strings.Replace(first, `,"old":"alpha"`, "", 1),
		strings.Replace(first, `"old":"alpha"`, `"old":"aa"`, 1),
		strings.Replace(first, `"old":"alpha"`, `"old":null`, 1),
		strings.Replace(first, `"new":"one"`, `"new":"alpha"`, 1),
		first + "," + strings.Replace(first, `"old":"alpha"`, `"old":"alpha aaa"`, 1),
		create + "," + create,
	} {
		if _, err := planGoProposal(goal, sources, []byte(prefix+bad+suffix)); err == nil {
			return fmt.Errorf("accepted invalid proposal case %d", i)
		}
	}
	return nil
}
