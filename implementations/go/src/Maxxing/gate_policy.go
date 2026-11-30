package main

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"reflect"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"
)

type gateResult struct {
	kind   string
	args   []string
	passed bool
	CommandResult
}

type gateStep struct {
	kind     string
	args     []string
	expected []byte
}

func checkSteps(checks []queueCheck) ([]gateStep, error) {
	if len(checks) > 32 {
		return nil, errors.New("too many gate checks")
	}
	valid := func(text string, limit int) bool {
		return len(text) <= limit && utf8.ValidString(text) && strings.IndexByte(text, 0) < 0
	}
	steps := make([]gateStep, 0, len(checks))
	for i, check := range checks {
		if len(check.Args) > 32 {
			return nil, fmt.Errorf("gate check %d has too many arguments", i)
		}
		for j, arg := range check.Args {
			if !valid(arg, 1024) {
				return nil, fmt.Errorf("gate check %d argument %d is invalid or oversized", i, j)
			}
		}
		if !valid(check.ExpectedOutput, 16384) {
			return nil, fmt.Errorf("gate check %d expected output is invalid or oversized", i)
		}
		steps = append(steps, gateStep{"check", slices.Clone(check.Args), []byte(check.ExpectedOutput)})
	}
	return steps, nil
}

func matches(step gateStep, result CommandResult) bool {
	if step.kind != "check" || len(result.Stderr) != 0 {
		return false
	}
	out := result.Stdout
	// Compare only the exit metadata with the classifier's clean exit.
	result.Stdout, result.Stderr = nil, nil
	if !reflect.DeepEqual(result, classifyCommand("", 0)) {
		return false
	}
	if bytes.Equal(out, step.expected) {
		return true
	}
	if n := len(step.expected); n > 0 && (step.expected[n-1] == '\n' || step.expected[n-1] == '\r') {
		return false
	}
	if !bytes.HasPrefix(out, step.expected) {
		return false
	}
	suffix := string(out[len(step.expected):])
	return suffix == "\n" || suffix == "\r\n"
}

const gateGoRoot = "implementations/go/src/Maxxing/"

func goSourcePaths(sources map[string][]byte) ([]string, error) {
	if len(sources) > 64 {
		return nil, errors.New("too many Go gate sources")
	}
	if _, ok := sources[gateGoRoot+"main.go"]; !ok {
		return nil, errors.New("missing Go gate entry")
	}
	paths := make([]string, 0, len(sources))
	for source := range sources {
		paths = append(paths, source)
	}
	sort.Strings(paths)
	folded := make(map[string]bool, len(paths))
	for _, source := range paths {
		name, ok := strings.CutPrefix(source, gateGoRoot)
		alias := strings.ToLower(source)
		if !ok || !goSourceName.MatchString(name) || folded[alias] {
			return nil, fmt.Errorf("invalid Go gate source: %q", source)
		}
		folded[alias] = true
		if len(sources[source]) > 256*1024 {
			return nil, fmt.Errorf("Go gate source exceeds byte limit: %q", source)
		}
	}
	return paths, nil
}

func sbplPath(value string) (string, error) {
	if !path.IsAbs(value) {
		return "", fmt.Errorf("sandbox path is not absolute: %q", value)
	}
	for i := 0; i < len(value); i++ {
		if value[i] < 0x20 || value[i] == 0x7f {
			return "", fmt.Errorf("sandbox path contains a control byte: %q", value)
		}
	}
	// Unlike Go's JSON encoder, JSON.stringify leaves U+2028 and U+2029 literal.
	var quoted strings.Builder
	quoted.WriteByte('"')
	for _, r := range value {
		if r == '"' || r == '\\' {
			quoted.WriteByte('\\')
		}
		quoted.WriteRune(r)
	}
	quoted.WriteByte('"')
	return quoted.String(), nil
}

type goPolicyBuild struct {
	tools  []string
	goroot string
	mount  string
}

func goPolicy(executable string, protectedPaths []string, build *goPolicyBuild) (string, error) {
	fork := "(deny process-fork)"
	exec := []string{executable}
	read := []string{"/usr/lib", "/System/Library"}
	writeLiteral, writeSubpath := []string{"/dev/null"}, []string(nil)
	if build != nil {
		fork = "(allow process-fork)"
		exec = append(exec, build.tools...)
		read = append(read, build.goroot, build.mount)
		writeLiteral, writeSubpath = nil, []string{build.mount}
	}
	rules := []struct {
		action             string
		literals, subpaths []string
	}{
		{"allow process-exec", exec, nil},
		{fork, nil, nil},
		{"allow file-read*", []string{"/", "/dev/null", "/dev/urandom", executable}, read},
		{"allow file-write*", writeLiteral, writeSubpath},
	}
	for _, protected := range protectedPaths {
		rules = append(rules, struct {
			action             string
			literals, subpaths []string
		}{"deny file-read* file-write*", nil, []string{protected}})
	}

	lines := []string{"(version 1)", "(deny default)", "(deny network*)", "(allow sysctl-read)"}
	for _, rule := range rules {
		if rule.action == fork {
			lines = append(lines, fork)
			continue
		}
		forms := []string{"(" + rule.action}
		for i, paths := range [][]string{rule.literals, rule.subpaths} {
			kind := [...]string{"literal", "subpath"}[i]
			for _, value := range paths {
				quoted, err := sbplPath(value)
				if err != nil {
					return "", err
				}
				forms = append(forms, "("+kind+" "+quoted+")")
			}
		}
		lines = append(lines, strings.Join(forms, " ")+")")
	}
	return strings.Join(lines, "\n"), nil
}

func goBuildArgs(binary string, files []string) []string {
	return append([]string{"build", "-trimpath", "-p=1", "-buildvcs=false", "-ldflags=-linkmode=internal", "-o", binary}, files...)
}

func environment(home, tmp, config string) map[string]string {
	return map[string]string{
		"HOME": home, "TMPDIR": tmp, "XDG_CONFIG_HOME": config,
		"OPENSSL_CONF": "/dev/null", "PATH": "/usr/bin:/bin", "LC_ALL": "C",
	}
}

func goBuildEnvironment(env map[string]string, cwd, mount, goroot string) map[string]string {
	out := make(map[string]string, len(env)+11)
	for key, value := range env {
		out[key] = value
	}
	out["PWD"] = cwd
	out["GOROOT"] = goroot
	out["GOPATH"] = path.Join(mount, "gopath")
	out["GOCACHE"] = path.Join(mount, "cache")
	out["CGO_ENABLED"] = "0"
	out["GOTOOLCHAIN"] = "local"
	for _, key := range []string{"GOENV", "GO111MODULE", "GOWORK", "GOPROXY", "GOSUMDB"} {
		out[key] = "off"
	}
	return out
}

func createImageArgs(image string, size ...string) []string {
	selected := "64m"
	if len(size) != 0 {
		selected = size[0]
	}
	return []string{"create", "-size", selected, "-fs", "HFS+", "-volname", "MaxxingGate", image}
}

func protectedPath(value, cwd string, resolve func(string) (string, error)) ([]string, error) {
	absolute := path.Clean(value)
	if !path.IsAbs(value) {
		absolute = path.Join(cwd, value)
	}
	for ancestor := absolute; ; ancestor = path.Dir(ancestor) {
		resolved, err := resolve(ancestor)
		if err == nil {
			canonical := path.Join(resolved, strings.TrimPrefix(absolute, ancestor))
			if canonical != absolute {
				return []string{absolute, canonical}, nil
			}
			return []string{absolute}, nil
		}
		if ancestor == "/" || !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
	}
}

type gatePathInfo struct {
	isFile, isDirectory bool
	uid, gid            int
	mode                uint32
}

func trustedPathComponent(value string, executable bool, info gatePathInfo, uid, euid *int, groups []int) bool {
	if executable {
		if !info.isFile || info.mode&0o100 == 0 {
			return false
		}
	} else if !info.isDirectory {
		return false
	}
	if info.mode&0o6002 != 0 {
		return false
	}
	if info.mode&0o020 != 0 {
		return !executable && value == "/opt/homebrew/Cellar" && info.mode&0o7777 == 0o775 &&
			euid != nil && info.uid == *euid && info.gid == 80 && slices.Contains(groups, 80)
	}
	return info.uid == 0 || uid != nil && info.uid == *uid
}

func pinExecutable(value string, resolve func(string) (string, error), stat func(string) (gatePathInfo, error), uid, euid *int, groups []int) (string, error) {
	physical, err := resolve(value)
	if err != nil {
		return "", err
	}
	if physical != value || !path.IsAbs(physical) {
		return "", fmt.Errorf("executable is not a physical path: %q", value)
	}
	for current := physical; ; current = path.Dir(current) {
		info, err := stat(current)
		if err != nil {
			return "", err
		}
		if !trustedPathComponent(current, current == physical, info, uid, euid, groups) {
			return "", fmt.Errorf("untrusted executable path component: %q", current)
		}
		if current == "/" {
			return physical, nil
		}
	}
}
