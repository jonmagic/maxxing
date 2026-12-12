package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

const inferenceOutputCap = 1024 * 1024

type inferenceObject = map[string]any

var (
	errInference        = errors.New("native inference failed")
	errInferenceCleanup = errors.New("native inference workspace cleanup failed")

	inferenceModelPattern  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$`)
	inferenceEffortPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]*$`)
	inferenceMetadataKey   = regexp.MustCompile(`tool|mcp|function[^a-z0-9]*call|command|error|^(?:__proto__|constructor|prototype|arguments)`)
	inferenceMetadataType  = regexp.MustCompile(`tool|functioncall|error|command|mcp`)
	inferenceNonASCIIWord  = regexp.MustCompile(`[^a-z0-9]`)
	inferenceFingerprint   = regexp.MustCompile(`^[0-9a-fA-F]{12}$`)
)

func inferenceRequest(route queueRoute, prompt string) error {
	var cap int
	switch route.Provider {
	case "openai":
		cap = 48000
	case "copilot":
		cap = 72000
	default:
		return errInference
	}
	if len(prompt) > cap || !utf8.ValidString(prompt) || !inferenceModelPattern.MatchString(route.Model) || !inferenceEffortPattern.MatchString(route.Effort) {
		return errInference
	}
	return nil
}

func inferenceCredentials(provider string) []string {
	switch provider {
	case "openai":
		return []string{"OPENAI_API_KEY", "CODEX_API_KEY"}
	case "copilot":
		return []string{"COPILOT_GITHUB_TOKEN"}
	default:
		return nil
	}
}

func providerEnvironment(provider string, parent func(string) (string, bool), home, cache, temp string) []string {
	env := map[string]string{"PATH": "/usr/bin:/bin", "HOME": home, "TMPDIR": temp}
	for _, name := range []string{"PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL"} {
		if value, ok := parent(name); ok {
			env[name] = value
		}
	}
	for _, name := range inferenceCredentials(provider) {
		if value, ok := parent(name); ok && value != "" {
			env[name] = value
		}
	}
	switch provider {
	case "openai":
		if value, ok := parent("CODEX_HOME"); ok {
			env["CODEX_HOME"] = value
		}
	case "copilot":
		env["COPILOT_HOME"] = home
		env["COPILOT_CACHE_HOME"] = cache
		env["COPILOT_PLUGIN_DIR_ONLY"] = "true"
		env["COPILOT_DISABLE_LOGIN_SHELL_ENV"] = "true"
	}
	entries := make([]string, 0, len(env))
	for name, value := range env {
		entries = append(entries, name+"="+value)
	}
	sort.Strings(entries)
	return entries
}

func inferenceEnvValue(env []string, name string) string {
	for _, entry := range env {
		key, value, _ := strings.Cut(entry, "=")
		if key == name {
			return value
		}
	}
	return ""
}

func inferenceExecutable(program, path string, stat func(string) (os.FileInfo, error)) (string, error) {
	for _, dir := range strings.Split(path, ":") {
		if !filepath.IsAbs(dir) {
			continue
		}
		// Cleaning the path could change its meaning when a symlink precedes "..".
		candidate := strings.TrimRight(dir, "/") + "/" + program
		info, err := stat(candidate)
		if err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0111 != 0 {
			return candidate, nil
		}
	}
	return "", errInference
}

func inferenceArgv(provider, executable, model, effort, last string) []string {
	switch provider {
	case "openai":
		return []string{executable, "exec", "--ignore-user-config", "--ignore-rules", "--ephemeral",
			"--skip-git-repo-check", "--sandbox", "read-only", "--disable", "shell_tool",
			"--disable", "hooks", "--disable", "plugins", "--disable", "multi_agent_v2",
			"--enable", "skip_host_skill_discovery", "-c", "approval_policy=never", "-c", "web_search=disabled",
			"-c", "model_reasoning_effort=" + effort, "--model", model, "--color", "never", "--json",
			"--output-last-message", last, "-"}
	case "copilot":
		return []string{executable, "--model", model, "--reasoning-effort", effort, "--silent", "--output-format", "json",
			"--stream", "off", "--no-color", "--no-auto-update", "--no-custom-instructions", "--no-bash-env",
			"--no-ask-user", "--disable-builtin-mcps", "--sync-session=off", "--available-tools=maxxing_no_tools",
			"--deny-tool=shell", "--deny-tool=read", "--deny-tool=write", "--deny-tool=url", "--deny-tool=memory",
			"--disallow-temp-dir", "--max-ai-credits", "30"}
	default:
		return nil
	}
}

func inferenceCommand(route queueRoute, executable, workspace, last string, env []string, prompt string) CommandOptions {
	return CommandOptions{
		Argv: inferenceArgv(route.Provider, executable, route.Model, route.Effort, last),
		Cwd:  workspace, Env: env, Stdin: []byte(prompt),
		Timeout: 120 * time.Second, OutputLimit: inferenceOutputCap,
	}
}

// inferenceEchoesCredential reports whether the answer repeats a credential
// value that was passed to the provider.
func inferenceEchoesCredential(provider string, env []string, answer string) bool {
	for _, name := range inferenceCredentials(provider) {
		if value := inferenceEnvValue(env, name); value != "" && strings.Contains(answer, value) {
			return true
		}
	}
	return false
}

func inferenceTempRoot(path string, getwd func() (string, error), resolve func(string) (string, error)) (string, error) {
	if !filepath.IsAbs(path) {
		cwd, err := getwd()
		if err != nil {
			return "", errInference
		}
		// Join and Abs would collapse ".." before resolving preceding symlinks.
		sep := string(filepath.Separator)
		path = strings.TrimRight(cwd, sep) + sep + path
	}
	root, err := resolve(path)
	if err != nil {
		return "", errInference
	}
	return root, nil
}

func inferencePrivateDirectories(workspace string, mkdir, chmod func(string, os.FileMode) error, dirs ...string) error {
	// Restore owner access before creating children, even under a restrictive umask.
	if chmod(workspace, 0700) != nil {
		return errInference
	}
	for _, dir := range dirs {
		if mkdir(dir, 0700) != nil || chmod(dir, 0700) != nil {
			return errInference
		}
	}
	return nil
}

func runInference(route queueRoute, prompt string) (answer string, err error) {
	if err := inferenceRequest(route, prompt); err != nil {
		return "", err
	}
	root, err := inferenceTempRoot(os.TempDir(), os.Getwd, filepath.EvalSymlinks)
	if err != nil {
		return "", errInference
	}
	workspace, err := os.MkdirTemp(root, "maxxing-inference-")
	if err != nil {
		return "", errInference
	}
	defer func() {
		if os.RemoveAll(workspace) != nil {
			answer, err = "", errInferenceCleanup
		}
	}()

	home, cache, temp := filepath.Join(workspace, "home"), filepath.Join(workspace, "cache"), filepath.Join(workspace, "tmp")
	if err := inferencePrivateDirectories(workspace, os.Mkdir, os.Chmod, home, cache, temp); err != nil {
		return "", err
	}
	env := providerEnvironment(route.Provider, os.LookupEnv, home, cache, temp)
	program := "copilot"
	if route.Provider == "openai" {
		program = "codex"
	}
	executable, err := inferenceExecutable(program, inferenceEnvValue(env, "PATH"), os.Stat)
	if err != nil {
		return "", err
	}
	last := filepath.Join(workspace, "answer")
	result, err := runCommand(inferenceCommand(route, executable, workspace, last, env, prompt))
	if err != nil || result.Status != CommandExited || result.ExitCode != 0 || result.Signal != 0 {
		return "", errInference
	}
	if route.Provider == "openai" {
		data, err := inferenceReadAnswer(last)
		if err != nil {
			return "", err
		}
		answer, err = codexAnswer(result.Stdout, data, route.Model)
		if err != nil {
			return "", err
		}
	} else {
		answer, err = copilotAnswer(result.Stdout, route.Model)
		if err != nil {
			return "", err
		}
	}
	if inferenceEchoesCredential(route.Provider, env, answer) {
		return "", errInference
	}
	return answer, nil
}

func inferenceReadAnswer(path string) (data []byte, err error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, errInference
	}
	defer func() {
		if file.Close() != nil {
			data, err = nil, errInference
		}
	}()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > inferenceOutputCap {
		return nil, errInference
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Nlink != 1 {
		return nil, errInference
	}
	data, err = io.ReadAll(io.LimitReader(file, inferenceOutputCap+1))
	if err != nil || int64(len(data)) != info.Size() {
		return nil, errInference
	}
	return data, nil
}

func inferenceEvents(data []byte) ([]inferenceObject, error) {
	if len(data) == 0 || len(data) > inferenceOutputCap {
		return nil, errInference
	}
	lines := bytes.SplitSeq(bytes.TrimSuffix(data, []byte{'\n'}), []byte{'\n'})
	var events []inferenceObject
	for line := range lines {
		if strictJSONObject(line, inferenceOutputCap) != nil {
			return nil, errInference
		}
		decoder := json.NewDecoder(bytes.NewReader(line))
		decoder.UseNumber()
		var event inferenceObject
		if decoder.Decode(&event) != nil {
			return nil, errInference
		}
		events = append(events, event)
	}
	return events, nil
}

func inferenceKeys(obj inferenceObject, allowed string) bool {
	for key := range obj {
		if key == "" || strings.ContainsRune(key, ' ') || !strings.Contains(" "+allowed+" ", " "+key+" ") {
			return false
		}
	}
	return true
}

func inferenceOptional[T any](obj inferenceObject, names string) bool {
	for _, name := range strings.Fields(names) {
		if value, present := obj[name]; present {
			if _, ok := value.(T); !ok {
				return false
			}
		}
	}
	return true
}

func inferenceNonblank(value any) bool {
	s, ok := value.(string)
	// ECMAScript trim includes BOM but not NEL.
	return ok && strings.TrimFunc(s, func(r rune) bool {
		switch r {
		case '\t', '\n', '\v', '\f', '\r', '\u2028', '\u2029', '\ufeff':
			return true
		}
		return unicode.Is(unicode.Zs, r)
	}) != ""
}

func inferenceEmptyArray(value any) bool {
	array, ok := value.([]any)
	return ok && len(array) == 0
}

// modelIdentity rejects any spelling of a model identity member (ASCII case,
// underscores and hyphens ignored) whose value is not the requested model.
func modelIdentity(obj inferenceObject, model string) bool {
	for name, value := range obj {
		switch strings.NewReplacer("_", "", "-", "").Replace(inferenceASCIILower(name)) {
		case "model", "selectedmodel", "modelid", "modelname", "requestedmodel", "resolvedmodel", "actualmodel":
			if value != model {
				return false
			}
		}
	}
	return true
}

// Parse the decimal value exactly so rounding cannot turn a fraction into a count.
func inferenceCount(value any) (uint64, bool) {
	number, ok := value.(json.Number)
	if !ok {
		return 0, false
	}
	mantissa, negative := strings.CutPrefix(string(number), "-")
	var exponent string
	if i := strings.IndexAny(mantissa, "eE"); i >= 0 {
		mantissa, exponent = mantissa[:i], mantissa[i+1:]
	}
	whole, fraction, _ := strings.Cut(mantissa, ".")
	digits := strings.TrimLeft(whole+fraction, "0")
	if digits == "" {
		return 0, true
	}
	if negative {
		return 0, false
	}
	power := 0
	if exponent != "" {
		var err error
		power, err = strconv.Atoi(exponent)
		if err != nil || power < -inferenceOutputCap || power > inferenceOutputCap {
			return 0, false
		}
	}
	significant := strings.TrimRight(digits, "0")
	shift := power - len(fraction) + len(digits) - len(significant)
	if shift < 0 || len(significant)+shift > 16 {
		return 0, false
	}
	count, err := strconv.ParseUint(significant+strings.Repeat("0", shift), 10, 64)
	return count, err == nil && count <= 1<<53-1
}

func inferenceZero(value any) bool {
	count, ok := inferenceCount(value)
	return ok && count == 0
}

func inferenceASCIILower(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, s)
}

func inferenceUsageField(key string, value any) bool {
	switch key {
	case "tools":
		return inferenceEmptyArray(value)
	case "tool_count", "tool_tokens", "tools_truncated":
		return inferenceZero(value)
	case "advisor_tool":
		return value == false
	case "system:tool_efficiency", "system:tool_instructions", "system:tool_intro",
		"tools.order", "githubMcpUserOverride", "toolInstructions":
		s, ok := value.(string)
		return ok && inferenceFingerprint.MatchString(s)
	default:
		return false
	}
}

func metadata(value any, model string, usageCheckpoint bool) bool {
	pending := []any{value}
	for len(pending) > 0 {
		i := len(pending) - 1
		item := pending[i]
		pending[i] = nil
		pending = pending[:i]
		switch obj := item.(type) {
		case []any:
			pending = append(pending, obj...)
		case inferenceObject:
			if !modelIdentity(obj, model) {
				return false
			}
			for key, child := range obj {
				if usageCheckpoint && inferenceUsageField(key, child) {
					continue
				}
				lower := inferenceASCIILower(key)
				if inferenceMetadataKey.MatchString(lower) {
					return false
				}
				if text, ok := child.(string); lower == "type" && ok {
					normalized := inferenceNonASCIIWord.ReplaceAllString(inferenceASCIILower(text), "")
					if inferenceMetadataType.MatchString(normalized) {
						return false
					}
				}
				pending = append(pending, child)
			}
		}
	}
	return true
}

func inferencePassive(eventType string) bool {
	switch eventType {
	case "session.info", "instruction.update", "user.message", "assistant.turn_start",
		"model.call_start", "model.call_finished", "model.call_final_result", "assistant.turn_end",
		"session.usage_checkpoint", "assistant.idle":
		return true
	default:
		return false
	}
}

func inferenceDisabledServers(data inferenceObject) bool {
	servers, ok := data["servers"].([]any)
	if !ok || !inferenceKeys(data, "servers") {
		return false
	}
	for _, entry := range servers {
		server, ok := entry.(inferenceObject)
		if !ok || !inferenceKeys(server, "name status source") || server["status"] != "disabled" ||
			!inferenceOptional[string](server, "source") {
			return false
		}
		if _, ok := server["name"].(string); !ok {
			return false
		}
	}
	return true
}

func inferenceCopilotMessage(data inferenceObject, model string) (string, bool) {
	if !inferenceKeys(data, "model content phase toolRequests serverTools messageId turnId apiCallId rte isByok originatingMessageId providerId interactionId reasoningOpaque reasoningText reasoningBlocks chunkIndex chunkCount requestId outputTokens") ||
		!inferenceOptional[string](data, "messageId turnId apiCallId originatingMessageId providerId interactionId reasoningOpaque reasoningText requestId") ||
		!inferenceOptional[bool](data, "rte isByok") ||
		data["model"] != model || !inferenceEmptyArray(data["toolRequests"]) {
		return "", false
	}
	content, ok := data["content"].(string)
	if !ok {
		return "", false
	}
	if tokens, present := data["outputTokens"]; present {
		if _, ok := inferenceCount(tokens); !ok {
			return "", false
		}
	}
	// The CLI numbers the placeholder and the answer of a reasoning reply.
	index, hasIndex := data["chunkIndex"]
	count, hasCount := data["chunkCount"]
	if hasIndex || hasCount {
		i, validIndex := inferenceCount(index)
		n, validCount := inferenceCount(count)
		if !validIndex || !validCount || i >= n {
			return "", false
		}
	}
	if blocks, present := data["reasoningBlocks"]; present {
		switch blocks.(type) {
		case inferenceObject, []any:
			if !metadata(blocks, model, false) {
				return "", false
			}
		default:
			return "", false
		}
	}
	phase, hasPhase := data["phase"]
	final := phase == "final" || phase == "final_answer"
	// serverTools may only name the serving provider.
	if value, present := data["serverTools"]; present && !inferenceEmptyArray(value) {
		tools, ok := value.(inferenceObject)
		if !ok || len(tools) != 1 || !inferenceNonblank(tools["provider"]) {
			return "", false
		}
	}
	if !hasPhase && content == "" {
		return "", true
	}
	return content, (final || !hasPhase) && inferenceNonblank(content)
}

func copilotAnswer(stdout []byte, model string) (string, error) {
	log, err := inferenceEvents(stdout)
	if err != nil {
		return "", err
	}
	var answer, session string
	started, terminal := false, false
	for _, event := range log {
		if terminal {
			return "", errInference
		}
		kind, ok := event["type"].(string)
		if !ok {
			return "", errInference
		}
		if kind == "result" {
			usage, ok := event["usage"].(inferenceObject)
			if !ok || !inferenceKeys(event, "type timestamp sessionId exitCode usage") ||
				answer == "" || !inferenceZero(event["exitCode"]) || !inferenceNonblank(event["timestamp"]) ||
				!inferenceNonblank(event["sessionId"]) || !metadata(usage, model, false) ||
				!started || (session != "" && event["sessionId"] != session) {
				return "", errInference
			}
			terminal = true
			continue
		}

		data, ok := event["data"].(inferenceObject)
		parent, hasParent := event["parentId"]
		if !ok || !inferenceKeys(event, "type data id timestamp parentId ephemeral") ||
			!inferenceNonblank(event["id"]) || !inferenceNonblank(event["timestamp"]) ||
			!hasParent || (parent != nil && !inferenceNonblank(parent)) ||
			!inferenceOptional[bool](event, "ephemeral") || !modelIdentity(data, model) {
			return "", errInference
		}
		switch kind {
		case "session.start":
			if started || answer != "" || !metadata(data, model, false) {
				return "", errInference
			}
			// A session that names itself must be the one that reports the result.
			if id, present := data["sessionId"]; present {
				if !inferenceNonblank(id) {
					return "", errInference
				}
				session = id.(string)
			}
			started = true
		case "session.tools_updated":
			if !inferenceKeys(data, "model") || data["model"] != model {
				return "", errInference
			}
		case "session.mcp_servers_loaded":
			if !inferenceDisabledServers(data) {
				return "", errInference
			}
		case "assistant.reasoning":
			if _, ok := data["content"].(string); !started || !ok || data["model"] != model ||
				!inferenceKeys(data, "model content reasoningId turnId apiCallId rte isByok") ||
				!inferenceOptional[string](data, "reasoningId turnId apiCallId") ||
				!inferenceOptional[bool](data, "rte isByok") {
				return "", errInference
			}
		case "assistant.message":
			if !started || answer != "" {
				return "", errInference
			}
			answer, ok = inferenceCopilotMessage(data, model)
			if !ok {
				return "", errInference
			}
		default:
			if (kind == "user.message" && answer != "") ||
				!inferencePassive(kind) || !metadata(data, model, kind == "session.usage_checkpoint") {
				return "", errInference
			}
		}
	}
	if !terminal || answer == "" {
		return "", errInference
	}
	return answer, nil
}

func codexAnswer(stdout, last []byte, model string) (string, error) {
	log, err := inferenceEvents(stdout)
	if err != nil || len(log) < 4 || len(last) > inferenceOutputCap {
		return "", errInference
	}
	thread, turn, completed := log[0], log[1], log[len(log)-1]
	if !inferenceKeys(thread, "type thread_id model") || thread["type"] != "thread.started" ||
		!inferenceNonblank(thread["thread_id"]) || !modelIdentity(thread, model) ||
		!inferenceKeys(turn, "type model") || turn["type"] != "turn.started" || !modelIdentity(turn, model) ||
		!inferenceKeys(completed, "type usage model") || completed["type"] != "turn.completed" || !modelIdentity(completed, model) {
		return "", errInference
	}
	usage, ok := completed["usage"].(inferenceObject)
	if !ok || len(usage) != 3 || !inferenceKeys(usage, "input_tokens cached_input_tokens output_tokens") {
		return "", errInference
	}
	for _, count := range usage {
		if _, ok := inferenceCount(count); !ok {
			return "", errInference
		}
	}
	var answer string
	ids := make(map[string]bool)
	for i, event := range log[2 : len(log)-1] {
		item, ok := event["item"].(inferenceObject)
		if !ok || !inferenceKeys(event, "type item model") || !modelIdentity(event, model) ||
			event["type"] != "item.completed" || !inferenceKeys(item, "type id text model") || !modelIdentity(item, model) {
			return "", errInference
		}
		id, _ := item["id"].(string)
		text, ok := item["text"].(string)
		if !ok || !inferenceNonblank(id) || ids[id] {
			return "", errInference
		}
		ids[id] = true
		if i == len(log)-4 {
			if item["type"] != "agent_message" || !inferenceNonblank(text) {
				return "", errInference
			}
			answer = text
		} else if item["type"] != "reasoning" {
			return "", errInference
		}
	}
	if !utf8.Valid(last) || string(last) != answer {
		return "", errInference
	}
	return answer, nil
}

type inferenceFixtureFile os.FileMode

func (f inferenceFixtureFile) Name() string       { return "fixture" }
func (f inferenceFixtureFile) Size() int64        { return 0 }
func (f inferenceFixtureFile) Mode() os.FileMode  { return os.FileMode(f) }
func (f inferenceFixtureFile) ModTime() time.Time { return time.Time{} }
func (f inferenceFixtureFile) IsDir() bool        { return f.Mode().IsDir() }
func (f inferenceFixtureFile) Sys() any           { return nil }

func goInferenceFixture() error {
	const (
		home      = "/private/home"
		cache     = "/private/cache"
		temp      = "/private/tmp"
		model     = "fixture-model"
		effort    = "low"
		prompt    = "fixture prompt stays off argv"
		timestamp = "2026-01-01T00:00:00Z"
	)
	resolve := func(path string) (string, error) {
		switch path {
		case "/tmp/base/link/..":
			// In the fake tree, link points to /tmp/other/sub.
			return "/tmp/other", nil
		case "/tmp/base":
			return "/tmp/base", nil
		default:
			return "", os.ErrNotExist
		}
	}
	for _, path := range []string{"/tmp/base/link/..", "link/.."} {
		getwd := func() (string, error) {
			if path == "/tmp/base/link/.." {
				return "", os.ErrPermission
			}
			return "/tmp/base", nil
		}
		root, err := inferenceTempRoot(path, getwd, resolve)
		if err != nil || root != "/tmp/other" {
			return fmt.Errorf("inference fixture resolved temporary root %q to %q, want /tmp/other: %v", path, root, err)
		}
	}

	const workspace = "/private"
	const umask os.FileMode = 0100
	modes := map[string]os.FileMode{workspace: 0700 &^ umask}
	mkdir := func(path string, mode os.FileMode) error {
		if modes[workspace]&0100 == 0 {
			return os.ErrPermission
		}
		if _, exists := modes[path]; exists {
			return os.ErrExist
		}
		modes[path] = mode &^ umask
		return nil
	}
	chmod := func(path string, mode os.FileMode) error {
		if _, exists := modes[path]; !exists {
			return os.ErrNotExist
		}
		modes[path] = mode
		return nil
	}
	if err := inferencePrivateDirectories(workspace, mkdir, chmod, home, cache, temp); err != nil {
		return fmt.Errorf("inference fixture could not create private directories with umask 0100: %w", err)
	}
	for _, path := range []string{workspace, home, cache, temp} {
		if modes[path] != 0700 {
			return fmt.Errorf("inference fixture left %q at mode %#o with umask 0100, want 0700", path, modes[path])
		}
	}

	neutral := map[string]string{
		"PATH": "/trusted/bin", "HOME": "/trusted/home", "USER": "fixture",
		"LOGNAME": "fixture", "LANG": "en_US.UTF-8", "LC_ALL": "C",
	}
	parent := maps.Clone(neutral)
	maps.Copy(parent, map[string]string{
		"XDG_CONFIG_HOME": "/ignored", "TMPDIR": "/ignored", "COPILOT_HOME": "/ignored",
		"GITHUB_TOKEN": "fake-github", "GH_TOKEN": "fake-gh", "COPILOT_GITHUB_TOKEN": "fake-copilot",
		"OPENAI_API_KEY": "fake-openai", "CODEX_API_KEY": "fake-codex", "CODEX_HOME": "/trusted/codex", "EXTRA": "ignored",
	})
	envMatches := func(provider string, input, expected map[string]string) bool {
		want := make([]string, 0, len(expected))
		for name, value := range expected {
			want = append(want, name+"="+value)
		}
		sort.Strings(want)
		return slices.Equal(want, providerEnvironment(provider, func(name string) (string, bool) {
			value, ok := input[name]
			return value, ok
		}, home, cache, temp))
	}
	copilotEnv := maps.Clone(neutral)
	maps.Copy(copilotEnv, map[string]string{
		"TMPDIR": temp, "COPILOT_GITHUB_TOKEN": "fake-copilot", "COPILOT_HOME": home,
		"COPILOT_CACHE_HOME": cache, "COPILOT_PLUGIN_DIR_ONLY": "true", "COPILOT_DISABLE_LOGIN_SHELL_ENV": "true",
	})
	openAIEnv := maps.Clone(neutral)
	maps.Copy(openAIEnv, map[string]string{
		"TMPDIR": temp, "OPENAI_API_KEY": "fake-openai", "CODEX_API_KEY": "fake-codex", "CODEX_HOME": "/trusted/codex",
	})
	if !envMatches("copilot", parent, copilotEnv) || !envMatches("openai", parent, openAIEnv) ||
		!envMatches("openai", map[string]string{"HOME": neutral["HOME"]}, map[string]string{
			"PATH": "/usr/bin:/bin", "HOME": neutral["HOME"], "TMPDIR": temp,
		}) ||
		!envMatches("openai", map[string]string{"PATH": "", "HOME": "", "USER": "", "CODEX_HOME": "", "CODEX_API_KEY": ""}, map[string]string{
			"PATH": "", "HOME": "", "USER": "", "CODEX_HOME": "", "TMPDIR": temp,
		}) ||
		inferenceEnvValue(providerEnvironment("copilot", func(string) (string, bool) { return "", false }, home, cache, temp), "HOME") != home {
		return fmt.Errorf("inference fixture case %d failed", 1)
	}

	if inferenceRequest(queueRoute{Provider: "copilot", Model: model, Effort: effort}, "bad \xff prompt") != errInference {
		return errors.New("inference fixture accepted a prompt that is not UTF-8")
	}
	for _, route := range []queueRoute{
		{Provider: "other", Model: model, Effort: effort},
		{Provider: "openai", Model: "-bad", Effort: effort},
		{Provider: "copilot", Model: model, Effort: "bad/effort"},
	} {
		if inferenceRequest(route, prompt) != errInference {
			return fmt.Errorf("inference fixture case %d failed", 2)
		}
	}
	for _, test := range []struct {
		provider string
		cap      int
		want     []string
	}{
		{"openai", 48000, []string{"/trusted/bin/codex", "exec", "--ignore-user-config", "--ignore-rules", "--ephemeral",
			"--skip-git-repo-check", "--sandbox", "read-only", "--disable", "shell_tool",
			"--disable", "hooks", "--disable", "plugins", "--disable", "multi_agent_v2",
			"--enable", "skip_host_skill_discovery", "-c", "approval_policy=never", "-c", "web_search=disabled",
			"-c", "model_reasoning_effort=" + effort, "--model", model, "--color", "never", "--json",
			"--output-last-message", "/private/work/answer", "-"}},
		{"copilot", 72000, []string{"/trusted/bin/copilot", "--model", model, "--reasoning-effort", effort, "--silent",
			"--output-format", "json", "--stream", "off", "--no-color", "--no-auto-update", "--no-custom-instructions",
			"--no-bash-env", "--no-ask-user", "--disable-builtin-mcps", "--sync-session=off",
			"--available-tools=maxxing_no_tools", "--deny-tool=shell", "--deny-tool=read", "--deny-tool=write",
			"--deny-tool=url", "--deny-tool=memory", "--disallow-temp-dir", "--max-ai-credits", "30"}},
	} {
		route := queueRoute{Provider: test.provider, Model: model, Effort: effort}
		boundary := strings.Repeat("\u00e9", test.cap/2)
		if inferenceRequest(route, prompt) != nil || inferenceRequest(route, boundary) != nil ||
			inferenceRequest(route, boundary+"x") != errInference {
			return fmt.Errorf("inference fixture misjudged the %s prompt limit", test.provider)
		}
		childEnv := []string{"PATH=/trusted/bin"}
		options := inferenceCommand(route, test.want[0], "/private/work", "/private/work/answer", childEnv, prompt)
		if !slices.Equal(options.Argv, test.want) || strings.Contains(strings.Join(options.Argv, "\x00"), prompt) ||
			options.Cwd != "/private/work" || !slices.Equal(options.Env, childEnv) || string(options.Stdin) != prompt ||
			options.Timeout != 120*time.Second || options.OutputLimit != 1<<20 {
			return fmt.Errorf("inference fixture found an unexpected %s command", test.provider)
		}
	}
	if inferenceArgv("other", "/trusted/bin/other", model, effort, "/private/work/answer") != nil {
		return errors.New("inference fixture built arguments for an unknown provider")
	}
	secretEnv := []string{"COPILOT_GITHUB_TOKEN=fake-copilot", "OPENAI_API_KEY=fake-openai", "CODEX_API_KEY=", "PATH=/trusted/bin"}
	if !inferenceEchoesCredential("copilot", secretEnv, "the token is fake-copilot") ||
		inferenceEchoesCredential("copilot", secretEnv, "fake-openai was not passed to copilot") ||
		!inferenceEchoesCredential("openai", secretEnv, "fake-openai") || inferenceEchoesCredential("openai", secretEnv, "an empty credential matches nothing") {
		return errors.New("inference fixture misjudged a credential echo")
	}

	var visited []string
	stat := func(path string) (os.FileInfo, error) {
		visited = append(visited, path)
		switch path {
		case "/plain/codex":
			return inferenceFixtureFile(0600), nil
		case "/directory/codex":
			return inferenceFixtureFile(os.ModeDir | 0700), nil
		case "/first/codex", "/second/codex":
			return inferenceFixtureFile(0010), nil
		default:
			return nil, os.ErrNotExist
		}
	}
	if got, err := inferenceExecutable("codex", ":relative:/missing:/plain:/directory:/first:/second", stat); err != nil ||
		got != "/first/codex" || !slices.Equal(visited, []string{"/missing/codex", "/plain/codex", "/directory/codex", "/first/codex"}) {
		return fmt.Errorf("inference fixture case %d failed", 6)
	}
	if got, err := inferenceExecutable("codex", ":relative:/plain:/directory:/missing", stat); err != errInference || got != "" {
		return fmt.Errorf("inference fixture case %d failed", 7)
	}

	jsonl := func(log []inferenceObject) ([]byte, error) {
		var data []byte
		for _, event := range log {
			line, err := json.Marshal(event)
			if err != nil {
				return nil, errInference
			}
			data = append(data, line...)
			data = append(data, '\n')
		}
		return data, nil
	}
	event := func(kind string, data inferenceObject) inferenceObject {
		return inferenceObject{"type": kind, "data": data, "id": kind, "timestamp": timestamp, "parentId": nil}
	}
	with := func(obj inferenceObject, fields inferenceObject) inferenceObject {
		copy := maps.Clone(obj)
		maps.Copy(copy, fields)
		return copy
	}
	replace := func(log []inferenceObject, index int, obj inferenceObject) []inferenceObject {
		copy := slices.Clone(log)
		copy[index] = obj
		return copy
	}
	checkCopilot := func(log []inferenceObject, want string) bool {
		data, err := jsonl(log)
		if err != nil {
			return false
		}
		got, err := copilotAnswer(data, model)
		return got == want && ((want == "" && err == errInference) || (want != "" && err == nil))
	}

	message := inferenceObject{
		"model": model, "content": "answer", "phase": "final", "toolRequests": []any{},
		"serverTools": inferenceObject{"provider": "fixture"}, "originatingMessageId": "message",
		"providerId": "fixture", "interactionId": "interaction", "reasoningOpaque": "opaque",
		"reasoningText": "not an answer", "reasoningBlocks": []any{inferenceObject{"type": "text", "text": "not an answer"}},
	}
	reasoning := event("assistant.reasoning", inferenceObject{"model": model, "content": "not an answer", "reasoningId": "r", "rte": false})
	result := inferenceObject{"type": "result", "timestamp": timestamp, "sessionId": "fixture", "exitCode": 0, "usage": inferenceObject{}}
	log := []inferenceObject{
		event("session.start", inferenceObject{
			"selectedModel": model, "reasoningEffort": "low", "version": 1, "producer": "copilot",
			"copilotVersion": "1", "startTime": timestamp, "contextTier": "default", "autoTier": false,
			"sessionLimits": inferenceObject{}, "context": inferenceObject{"cwd": "/fixture"},
			"alreadyInUse": false, "remoteSteerable": false,
		}),
		event("session.tools_updated", inferenceObject{"model": model}),
		event("session.mcp_servers_loaded", inferenceObject{"servers": []any{
			inferenceObject{"name": "fixture", "status": "disabled", "source": "builtin"},
		}}),
	}
	for _, kind := range []string{"session.info", "instruction.update", "user.message", "assistant.turn_start",
		"model.call_start", "model.call_finished", "model.call_final_result"} {
		log = append(log, event(kind, inferenceObject{}))
	}
	reasoningIndex := len(log)
	log = append(log, reasoning, event("assistant.message", inferenceObject{"model": model, "content": "", "toolRequests": []any{}}))
	messageIndex := len(log)
	log = append(log, event("assistant.message", message), reasoning, event("assistant.turn_end", inferenceObject{}))
	usageIndex := len(log)
	log = append(log, event("session.usage_checkpoint", inferenceObject{}), event("assistant.idle", inferenceObject{}), result)
	if !checkCopilot(log, "answer") {
		return fmt.Errorf("inference fixture case %d failed", 8)
	}

	liveMessage := with(message, inferenceObject{
		"phase": "final_answer", "reasoningBlocks": inferenceObject{"type": "reasoning", "text": "not an answer"},
		"requestId": "request", "outputTokens": 12,
	})
	inventory := inferenceObject{
		"tools": []any{}, "tool_count": 0, "tool_tokens": 0, "tools_truncated": 0, "advisor_tool": false,
		"system:tool_efficiency": "012345abcdef", "system:tool_instructions": "123456abcdef",
		"system:tool_intro": "234567abcdef", "tools.order": "345678abcdef",
		"githubMcpUserOverride": "456789abcdef", "toolInstructions": "567890ABCDEF",
	}
	usageData := func(fields inferenceObject) inferenceObject {
		return inferenceObject{"promptCacheBreakState": inferenceObject{"previous": []any{fields}}}
	}
	live := replace(log, messageIndex, event("assistant.message", liveMessage))
	live = replace(live, usageIndex, event("session.usage_checkpoint", usageData(inventory)))
	if !checkCopilot(live, "answer") {
		return fmt.Errorf("inference fixture case %d failed", 9)
	}
	for _, fields := range []inferenceObject{
		{"requestId": 1}, {"outputTokens": "1"}, {"outputTokens": -1},
		{"outputTokens": json.Number("1.00000000000000001")}, {"outputTokens": json.Number("9007199254740992")},
	} {
		if !checkCopilot(replace(live, messageIndex, event("assistant.message", with(liveMessage, fields))), "") {
			return fmt.Errorf("inference fixture accepted invalid message metadata: %v", fields)
		}
	}
	unsafeInventory := []inferenceObject{
		{"tools": []any{"shell"}}, {"tool_count": 1}, {"tool_tokens": 1}, {"tools_truncated": 1},
		{"advisor_tool": true}, {"tool_other": 0}, {"registeredTools": []any{"shell"}},
	}
	for _, value := range []any{"345678abcdeg", "345678abcde", "345678abcdef\n", inferenceObject{}, []any{"345678abcdef"}} {
		unsafeInventory = append(unsafeInventory, inferenceObject{"tools.order": value})
	}
	for _, fields := range unsafeInventory {
		unsafe := event("session.usage_checkpoint", usageData(with(inventory, fields)))
		if !checkCopilot(replace(live, usageIndex, unsafe), "") {
			return fmt.Errorf("inference fixture case %d failed", 10)
		}
	}
	for key, value := range inventory {
		misplaced := event("session.info", usageData(inferenceObject{key: value}))
		if !checkCopilot(replace(live, usageIndex, misplaced), "") {
			return fmt.Errorf("inference fixture case %d failed", 11)
		}
	}
	unsafeBlocks := []any{
		inferenceObject{"type": "tool_call"},
		[]any{inferenceObject{"error": "failed"}},
		inferenceObject{"details": []any{inferenceObject{"registeredTools": []any{"shell"}}}},
	}
	for _, kind := range []string{"functionCall", "function_call", "function.call", "function-call"} {
		unsafeBlocks = append(unsafeBlocks, inferenceObject{"details": []any{inferenceObject{"type": kind}}})
	}
	for _, blocks := range unsafeBlocks {
		unsafe := event("assistant.message", with(liveMessage, inferenceObject{"reasoningBlocks": blocks}))
		if !checkCopilot(replace(live, messageIndex, unsafe), "") {
			return fmt.Errorf("inference fixture case %d failed", 12)
		}
	}
	for _, field := range []string{"type", "data", "id", "timestamp", "parentId"} {
		incomplete := event("assistant.message", message)
		delete(incomplete, field)
		if !checkCopilot(replace(log, messageIndex, incomplete), "") {
			return fmt.Errorf("inference fixture case %d failed", 13)
		}
	}
	for _, field := range []string{"id", "timestamp", "parentId"} {
		blank := with(event("assistant.message", message), inferenceObject{field: " "})
		if !checkCopilot(replace(log, messageIndex, blank), "") {
			return fmt.Errorf("inference fixture case %d failed", 14)
		}
	}
	for _, test := range []struct {
		index int
		event inferenceObject
	}{
		{1, event("session.tools_updated", inferenceObject{})},
		{2, event("session.mcp_servers_loaded", inferenceObject{"servers": []any{inferenceObject{"name": "fixture", "status": "enabled"}}})},
		{messageIndex, event("assistant.message", with(message, inferenceObject{"model": "wrong"}))},
		{messageIndex, event("assistant.message", with(message, inferenceObject{"toolRequests": []any{inferenceObject{"name": "shell"}}}))},
		{messageIndex, event("assistant.message", with(message, inferenceObject{"serverTools": []any{inferenceObject{"provider": "fixture"}}}))},
		{10, event("assistant.reasoning", inferenceObject{"model": model, "content": "reasoning", "toolRequests": []any{}})},
		{len(log) - 1, with(result, inferenceObject{"exitCode": 1})},
	} {
		if !checkCopilot(replace(log, test.index, test.event), "") {
			return fmt.Errorf("inference fixture case %d failed", 15)
		}
	}
	if !checkCopilot(append(slices.Clone(log), reasoning), "") {
		return fmt.Errorf("inference fixture case %d failed", 16)
	}

	chunked := replace(log, messageIndex-1, event("assistant.message", inferenceObject{
		"model": model, "content": "", "toolRequests": []any{}, "chunkIndex": 0, "chunkCount": 2,
		"serverTools": inferenceObject{"provider": "fixture"},
	}))
	if !checkCopilot(replace(chunked, messageIndex-1, event("assistant.message", inferenceObject{
		"model": model, "content": "", "toolRequests": []any{}, "serverTools": inferenceObject{"provider": "fixture", "name": "shell"},
	})), "") || !checkCopilot(replace(log, messageIndex, event("assistant.message", with(message, inferenceObject{"phase": "commentary"}))), "") {
		return errors.New("inference fixture accepted provider tools outside the answer")
	}
	chunk := func(index, count any) []inferenceObject {
		return replace(chunked, messageIndex, event("assistant.message", with(liveMessage, inferenceObject{"chunkIndex": index, "chunkCount": count})))
	}
	if !checkCopilot(chunk(1, 2), "answer") {
		return errors.New("inference fixture rejected a numbered answer chunk")
	}
	for _, numbers := range [][2]any{{2, 2}, {0, 0}, {-1, 2}, {0.5, 2}, {"1", 2}, {1, nil}} {
		if !checkCopilot(chunk(numbers[0], numbers[1]), "") {
			return fmt.Errorf("inference fixture accepted chunk %v of %v", numbers[0], numbers[1])
		}
	}
	if !checkCopilot(replace(chunked, messageIndex, event("assistant.message", with(liveMessage, inferenceObject{"chunkIndex": 1}))), "") {
		return errors.New("inference fixture accepted a chunk index without a count")
	}

	phaseless := maps.Clone(message)
	delete(phaseless, "phase")
	if !checkCopilot(replace(log, messageIndex, event("assistant.message", phaseless)), "answer") ||
		!checkCopilot(replace(log, messageIndex, event("assistant.message", with(message, inferenceObject{"serverTools": []any{}}))), "answer") {
		return errors.New("inference fixture rejected a valid serverTools form")
	}
	for _, tools := range []any{inferenceObject{}, inferenceObject{"provider": " "}, inferenceObject{"provider": 1}, "fixture", nil} {
		if !checkCopilot(replace(log, messageIndex, event("assistant.message", with(message, inferenceObject{"serverTools": tools}))), "") {
			return fmt.Errorf("inference fixture accepted serverTools %v", tools)
		}
	}
	if !checkCopilot(append(slices.Clone(log[:messageIndex+1]), append([]inferenceObject{log[messageIndex-1]}, log[messageIndex+1:]...)...), "") {
		return errors.New("inference fixture accepted a message after the answer")
	}

	userMessageIndex := slices.IndexFunc(log[:messageIndex], func(entry inferenceObject) bool {
		return entry["type"] == "user.message"
	})
	if userMessageIndex < 0 {
		return errors.New("inference fixture is missing the user message before the answer")
	}
	userAfterAnswer := slices.Insert(slices.Clone(log), messageIndex+1, log[userMessageIndex])
	userAfterAnswer = slices.Delete(userAfterAnswer, userMessageIndex, userMessageIndex+1)
	if !checkCopilot(userAfterAnswer, "") {
		return errors.New("inference fixture accepted a user message immediately after the answer")
	}

	placeholderIndex := messageIndex - 1
	beforeStart := append([]inferenceObject{log[placeholderIndex]}, log[:placeholderIndex]...)
	beforeStart = append(beforeStart, log[messageIndex:]...)
	if !checkCopilot(beforeStart, "") {
		return errors.New("inference fixture accepted a placeholder before session.start")
	}
	reasoningBeforeStart := append([]inferenceObject{log[reasoningIndex]}, log[:reasoningIndex]...)
	reasoningBeforeStart = append(reasoningBeforeStart, log[reasoningIndex+1:]...)
	if !checkCopilot(reasoningBeforeStart, "") {
		return errors.New("inference fixture accepted assistant.reasoning before session.start")
	}

	sessionStart := func(id any) inferenceObject {
		return event("session.start", inferenceObject{"selectedModel": model, "sessionId": id})
	}
	if !checkCopilot(replace(log, 0, sessionStart("fixture")), "answer") ||
		!checkCopilot(replace(log, 7, event("model.call_start", inferenceObject{"model_id": model, "Model-Name": model})), "answer") {
		return errors.New("inference fixture rejected a matching session or model identity")
	}
	for name, unsafe := range map[string][]inferenceObject{
		"an error member inside a name":   replace(log, 3, event("session.info", inferenceObject{"lastError": "failed"})),
		"a snake-case model identity":     replace(log, 7, event("model.call_start", inferenceObject{"model_id": "different-model"})),
		"a result from another session":   replace(log, 0, sessionStart("another")),
		"a blank session identifier":      replace(log, 0, sessionStart(" ")),
		"a non-string session identifier": replace(log, 0, sessionStart(7)),
		"a log without a session start":   log[1:],
	} {
		if !checkCopilot(unsafe, "") {
			return fmt.Errorf("inference fixture accepted %s", name)
		}
	}

	codex := []inferenceObject{
		{"type": "thread.started", "thread_id": "fixture"},
		{"type": "turn.started"},
		{"type": "item.completed", "item": inferenceObject{"type": "reasoning", "id": "r", "text": "not an answer"}},
		{"type": "item.completed", "item": inferenceObject{"type": "agent_message", "id": "a", "text": "answer"}},
		{"type": "turn.completed", "usage": inferenceObject{"input_tokens": 1, "cached_input_tokens": 0, "output_tokens": 1}},
	}
	data, err := jsonl(codex)
	if err != nil {
		return err
	}
	if got, err := codexAnswer(data, []byte("answer"), model); err != nil || got != "answer" {
		return fmt.Errorf("inference fixture case %d failed", 17)
	}
	if _, err := codexAnswer(data, []byte("answer\n"), model); err != errInference {
		return fmt.Errorf("inference fixture case %d failed", 18)
	}
	completionIndex := len(codex) - 1
	completion := codex[completionIndex]
	for _, test := range []struct {
		name  string
		usage inferenceObject
	}{
		{"empty usage", inferenceObject{}},
		{"missing input_tokens", inferenceObject{"cached_input_tokens": 0, "output_tokens": 1}},
		{"missing cached_input_tokens", inferenceObject{"input_tokens": 1, "output_tokens": 1}},
		{"missing output_tokens", inferenceObject{"input_tokens": 1, "cached_input_tokens": 0}},
	} {
		incomplete, err := jsonl(replace(codex, completionIndex, with(completion, inferenceObject{"usage": test.usage})))
		if err != nil {
			return fmt.Errorf("inference fixture could not encode Codex completion with %s: %w", test.name, err)
		}
		if got, err := codexAnswer(incomplete, []byte("answer"), model); got != "" || err != errInference {
			return fmt.Errorf("inference fixture did not reject Codex completion with %s", test.name)
		}
	}
	unsafeCodex, err := jsonl(replace(codex, 2, inferenceObject{
		"type": "item.completed", "item": inferenceObject{"type": "command_execution", "id": "r", "text": "unsafe"},
	}))
	if err != nil {
		return err
	}
	if _, err := codexAnswer(unsafeCodex, []byte("answer"), model); err != errInference {
		return fmt.Errorf("inference fixture case %d failed", 19)
	}
	return nil
}
