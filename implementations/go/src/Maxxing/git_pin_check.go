package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"reflect"
	"strings"
	"syscall"
	"time"
)

const pinCheckConfig = "[core]\n\tbare = true\n\trepositoryformatversion = 0\n"
const pinCheckCanonical = "core.bare\ntrue\x00core.repositoryformatversion\n0\x00"

type pinCheckStep struct {
	event      string
	args       []string
	in, out    []byte
	change     func() error
	failure    error
	resultEdit func(*CommandResult)
}

type pinCheckFS struct {
	backing                *stFS
	config                 string
	ref, root, description string
	steps                  []pinCheckStep
	bad                    error
	stats                  int
}

func newPinCheck(tip, config string) *pinCheckFS {
	f := &pinCheckFS{backing: stStore(), config: config, ref: "pin-main"}
	f.backing.put("pin-config", false, config)
	f.backing.put(f.ref, false, tip+"\n")
	f.backing.put("pin-description", false, "snapshot change\n")
	return f
}

func (f *pinCheckFS) storage(path string) string {
	switch path {
	case stPath(""):
		return stPath(f.root)
	case stPath("config"):
		return stPath("pin-config")
	case stPath("refs/heads/main"):
		return stPath(f.ref)
	case stPath("description"):
		return stPath("pin-description")
	default:
		return path
	}
}

func (f *pinCheckFS) Lstat(path string) (gitStorageStat, error) {
	f.stats++
	return f.backing.Lstat(f.storage(path))
}

func (*pinCheckFS) PhysicalPath(path string) (string, error) { return path, nil }

func (f *pinCheckFS) Open(path string, flags int) (gitStorageFile, error) {
	if path == stPath("config") {
		if _, err := f.next("config file"); err != nil {
			return nil, err
		}
	}
	return f.backing.Open(f.storage(path), flags)
}

func (f *pinCheckFS) ReadDir(path string, visit func(string) error) error {
	var names []string
	switch path {
	case stPath(""):
		if _, err := f.next("scan"); err != nil {
			return err
		}
		names = []string{"HEAD", "config", "objects", "refs"}
		if f.description != "" {
			names = append(names, "description")
		}
	case stPath("refs"):
		names = []string{"heads"}
	case stPath("refs/heads"):
		names = []string{"main"}
	case stPath("objects"):
	default:
		return fmt.Errorf("unexpected storage directory %q", path)
	}
	for _, name := range names {
		if err := visit(name); err != nil {
			return err
		}
	}
	return nil
}

func (f *pinCheckFS) next(event string) (pinCheckStep, error) {
	if len(f.steps) == 0 || f.steps[0].event != event {
		want := "end of script"
		if len(f.steps) != 0 {
			want = f.steps[0].event
		}
		f.bad = fmt.Errorf("expected %s, got %s", want, event)
		return pinCheckStep{}, f.bad
	}
	step := f.steps[0]
	f.steps = f.steps[1:]
	return step, nil
}

func (f *pinCheckFS) invoke(o CommandOptions) (CommandResult, error) {
	step, err := f.next("command")
	if err != nil {
		return CommandResult{}, err
	}
	argv := []string{"/Library/Developer/CommandLineTools/usr/bin/git", "--no-replace-objects"}
	cwd, cap := "/", 16384
	if step.args[0] != "config" {
		cwd, cap = stPath(""), 8388608
		argv = append(argv, strings.Fields("--git-dir="+cwd+" -c core.hooksPath=/dev/null -c commit.gpgSign=false -c core.attributesFile=/dev/null -c core.quotePath=true -c core.ignorecase=false -c core.precomposeUnicode=false")...)
	}
	env := strings.Fields(`HOME=/dev/null XDG_CONFIG_HOME=/dev/null PATH=/Library/Developer/CommandLineTools/usr/bin LC_ALL=C
		GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1
		GIT_ATTR_NOSYSTEM=1 GIT_ALLOW_PROTOCOL= GIT_OPTIONAL_LOCKS=0 GIT_AUTHOR_NAME=Maxxing GIT_AUTHOR_EMAIL=maxxing@example.invalid
		GIT_COMMITTER_NAME=Maxxing GIT_COMMITTER_EMAIL=maxxing@example.invalid`)
	fields := gitPinOptionFields(&o)
	envOK := reflect.DeepEqual(fields[2].Interface(), env)
	if fields[2].Kind() == reflect.Map {
		want := make(map[string]string)
		for _, item := range env {
			key, value, _ := strings.Cut(item, "=")
			want[key] = value
		}
		envOK = reflect.DeepEqual(fields[2].Interface(), want)
	}
	ms := uint64(10000)
	if fields[4].Type() == reflect.TypeOf(time.Duration(0)) {
		ms = uint64(10 * time.Second)
	}
	if !reflect.DeepEqual(fields[0].Interface(), append(argv, step.args...)) || fields[1].String() != cwd ||
		!envOK || !reflect.DeepEqual(fields[3].Bytes(), step.in) || gitPinNumber(fields[4]) != ms || gitPinNumber(fields[5]) != uint64(cap) {
		f.bad = fmt.Errorf("wrong Git options for %v (argv=%v cwd=%q stdin=%d bytes timeout=%d cap=%d environment matches=%t)",
			step.args, fields[0].Interface(), fields[1].String(), fields[3].Len(), gitPinNumber(fields[4]), gitPinNumber(fields[5]), envOK)
		return CommandResult{}, f.bad
	}
	if step.change != nil {
		if err := step.change(); err != nil {
			f.bad = err
			return CommandResult{}, err
		}
	}
	result := classifyCommand("", 0)
	gitPinResultFields(&result)[3].SetBytes(step.out)
	if step.resultEdit != nil {
		step.resultEdit(&result)
	}
	return result, step.failure
}

func (f *pinCheckFS) command(in, out []byte, args ...string) *pinCheckStep {
	f.steps = append(f.steps, pinCheckStep{event: "command", args: args, in: in, out: out})
	return &f.steps[len(f.steps)-1]
}

func (f *pinCheckFS) configCall(out []byte) *pinCheckStep {
	f.steps = append(f.steps, pinCheckStep{event: "scan"}, pinCheckStep{event: "config file"})
	return f.command([]byte(f.config), out, "config", "--file", "-", "--no-includes", "--null", "--list")
}

func (f *pinCheckFS) gate() {
	f.configCall([]byte(pinCheckCanonical))
	f.steps = append(f.steps, pinCheckStep{event: "scan"})
}

func (f *pinCheckFS) change() error { f.description = "present"; return nil }

func (f *pinCheckFS) pin(path string) (*pinnedGit, error) {
	stat, err := f.backing.Lstat(stPath(""))
	if err != nil {
		return nil, err
	}
	owner := uint32(gitPinNumber(gitPinField(reflect.ValueOf(stat), "uid", "owner")))
	return pinGitWith(path, f, owner, f.invoke)
}

func (f *pinCheckFS) finish(label string, err error, want string) error {
	switch {
	case f.bad != nil:
		return fmt.Errorf("%s: %w", label, f.bad)
	case len(f.steps) != 0:
		return fmt.Errorf("%s: expected %s next, got %v", label, f.steps[0].event, err)
	case want == "" && err != nil:
		return fmt.Errorf("%s: %w", label, err)
	case want != "" && (err == nil || !strings.Contains(err.Error(), want)):
		return fmt.Errorf("%s: expected %q, got %v", label, want, err)
	}
	return nil
}

type pinCheckObject struct {
	kind, id      string
	body, message []byte
}

func pinCheckObjectOf(kind string, body []byte) pinCheckObject {
	return pinCheckObject{kind: kind, id: digest(kind, body), body: body}
}

func pinCheckCommit(tree string, size int, parents ...string) pinCheckObject {
	header := "tree " + tree + "\n"
	for _, parent := range parents {
		header += "parent " + parent + "\n"
	}
	header += "author A <a@example.invalid> 1 +0000\ncommitter A <a@example.invalid> 1 +0000\n\n"
	const message = "subject\n\nAcked-by:  Jane\n \tDoe\n---"
	body := []byte(header + message)
	if size > len(body) {
		body = bytes.Repeat([]byte{'x'}, size)
		copy(body, header+message)
	}
	object := pinCheckObjectOf("commit", body)
	object.message = body[len(header):]
	return object
}

func (f *pinCheckFS) object(o pinCheckObject) *pinCheckStep {
	return f.command(nil, o.body, "cat-file", o.kind, o.id)
}

func (f *pinCheckFS) planPin(objects ...pinCheckObject) {
	f.gate()
	for _, o := range objects {
		f.object(o)
	}
	f.gate()
}

func pinCheckFailures() error {
	tree := pinCheckObjectOf("tree", nil)
	tip := pinCheckCommit(tree.id, 0)
	f := newPinCheck(tip.id, pinCheckConfig)
	for _, path := range []string{"relative", "/", stPath("") + "/", stPath("") + "/../bare", stPath("") + "\x00"} {
		_, err := f.pin(path)
		if check := f.finish("path "+path, err, "absolute repository path"); check != nil {
			return check
		}
	}
	if f.stats != 0 {
		return errors.New("invalid paths accessed repository storage")
	}
	sentinel := errors.New("scripted runner failure")
	for _, tc := range []struct {
		name, want string
		script     func(*pinCheckFS)
	}{
		{"runner error", sentinel.Error(), func(f *pinCheckFS) { f.configCall(nil).failure = sentinel }},
		{"exit code", "git config failed", func(f *pinCheckFS) {
			f.configCall(nil).resultEdit = func(r *CommandResult) { *r = classifyCommand("", syscall.WaitStatus(7<<8)) }
		}},
		{"termination", "git config failed", func(f *pinCheckFS) {
			f.configCall(nil).resultEdit = func(r *CommandResult) { gitPinResultFields(r)[0].SetString("timeout") }
		}},
		{"signal on otherwise successful exit", "git config failed", func(f *pinCheckFS) {
			f.configCall(nil).resultEdit = func(r *CommandResult) {
				signal := classifyCommand("", syscall.WaitStatus(syscall.SIGTERM))
				gitPinResultFields(r)[2].Set(gitPinResultFields(&signal)[2])
			}
		}},
		{"stderr", "git config failed", func(f *pinCheckFS) {
			f.configCall(nil).resultEdit = func(r *CommandResult) { gitPinResultFields(r)[4].SetBytes([]byte("warning")) }
		}},
		{"config output cap", "git config failed", func(f *pinCheckFS) { f.configCall(make([]byte, 16384)) }},
		{"object output cap", "git cat-file failed", func(f *pinCheckFS) { f.gate(); f.object(tip).out = make([]byte, 8388608) }},
		{"invalid config", "config", func(f *pinCheckFS) { f.configCall([]byte(pinCheckCanonical + "core.worktree\n/x\x00")) }},
		{"within gate", "configuration inspection", func(f *pinCheckFS) { f.gate(); f.steps[2].change = f.change }},
		{"pin closing checkpoint", "verified read", func(f *pinCheckFS) { f.planPin(tip, tree); f.steps[5].change = f.change }},
		{"commit authentication", "hash mismatch", func(f *pinCheckFS) { f.gate(); f.object(tip).out = []byte("bad") }},
		{"commit parsing", "commit", func(f *pinCheckFS) {
			bad := pinCheckObjectOf("commit", []byte("not a commit"))
			f.backing.put(f.ref, false, bad.id+"\n")
			f.gate()
			f.object(bad)
		}},
		{"tree authentication", "hash mismatch", func(f *pinCheckFS) { f.gate(); f.object(tip); f.object(tree).out = []byte("bad") }},
	} {
		f := newPinCheck(tip.id, pinCheckConfig)
		tc.script(f)
		p, err := f.pin(stPath(""))
		if check := f.finish(tc.name, err, tc.want); check != nil {
			return check
		}
		if p != nil || tc.name == "runner error" && !errors.Is(err, sentinel) {
			return fmt.Errorf("%s: failed pin returned a pin or lost the runner error", tc.name)
		}
	}
	for _, size := range []int{16384, 16385} {
		f := newPinCheck(tip.id, pinCheckConfig+strings.Repeat("#", size-len(pinCheckConfig)))
		want := ""
		if size == 16384 {
			f.planPin(tip, tree)
		} else {
			f.steps = append(f.steps, pinCheckStep{event: "scan"})
			want = "oversized"
		}
		_, err := f.pin(stPath(""))
		if check := f.finish(fmt.Sprintf("config input size %d", size), err, want); check != nil {
			return check
		}
	}
	return nil
}

func pinCheckFiles() error {
	a := pinCheckObjectOf("blob", []byte{'a', 0, 255, '\n'})
	b := pinCheckObjectOf("blob", []byte("executable\n"))
	sub := pinCheckObjectOf("tree", gitFixtureRecord("100755", "z", b.id))
	root := pinCheckObjectOf("tree", bytes.Join([][]byte{
		gitFixtureRecord("100644", "a.c", a.id), gitFixtureRecord("40000", "a", sub.id), gitFixtureRecord("100644", "z", a.id),
	}, nil))
	tip := pinCheckCommit(root.id, 0)
	f := newPinCheck(tip.id, pinCheckConfig)
	f.gate()
	for _, o := range []pinCheckObject{tip, root, sub, a} {
		f.object(o)
	}
	f.object(b).out = a.body
	_, err := f.pin(stPath(""))
	if err := f.finish("pin authenticates leaves", err, "hash mismatch"); err != nil {
		return err
	}
	f.planPin(tip, root, sub, a, b)
	p, err := f.pin(stPath(""))
	if err := f.finish("pin tree with shared leaf", err, ""); err != nil {
		return err
	}
	if p == nil || p.commit != tip.id {
		return errors.New("pin did not retain the inspected tip")
	}
	f.root = "objects"
	_, err = p.regularPaths()
	if err := f.finish("root identity", err, "identity changed"); err != nil {
		return err
	}
	f.root = ""
	f.ref, f.description = "pin-new-tip", "present"
	f.backing.put(f.ref, false, strings.Repeat("a", 40)+"\n")
	f.gate()
	paths, err := p.regularPaths()
	if err := f.finish("regular paths", err, ""); err != nil {
		return err
	}
	if strings.Join(paths, ",") != "a.c,a/z,z" {
		return fmt.Errorf("regular path order: got %q", paths)
	}
	paths[0] = "changed"
	for _, path := range []string{"missing", "A.C", "a", "a/../a.c", "z/"} {
		f.gate()
		data, err := p.readBlob(path)
		if check := f.finish("read "+path, err, "not a pinned regular file"); check != nil {
			return check
		}
		if data != nil {
			return fmt.Errorf("rejected path %q returned bytes", path)
		}
	}
	for _, tc := range []struct{ label, want string }{
		{"unauthenticated", "hash mismatch"}, {"snapshot changed", "verified read"}, {"fresh baseline", ""},
	} {
		f.gate()
		step := f.object(a)
		switch tc.label {
		case "unauthenticated":
			step.out = b.body
		case "snapshot changed":
			step.change = func() error { f.description = ""; return nil }
			f.gate()
		default:
			step.change = func() error {
				_, one := p.regularPaths()
				_, two := p.readBlob("a.c")
				_, three := p.completed(pinCheckExpected())
				for _, err := range []error{one, two, three} {
					if err == nil || !strings.Contains(err.Error(), "concurrent") {
						return fmt.Errorf("overlap was not rejected: %v", err)
					}
				}
				return nil
			}
			f.gate()
		}
		data, err := p.readBlob("a.c")
		if check := f.finish(tc.label, err, tc.want); check != nil {
			return check
		}
		if tc.want == "" && !bytes.Equal(data, a.body) || tc.want != "" && data != nil {
			return fmt.Errorf("%s: unexpected blob bytes %x", tc.label, data)
		}
	}
	f.gate()
	paths, err = p.regularPaths()
	if err == nil && strings.Join(paths, ",") != "a.c,a/z,z" {
		err = fmt.Errorf("path list changed to %q", paths)
	}
	return f.finish("guard release after successful read", err, "")
}

func pinCheckBudget(delta int) error {
	data := bytes.Repeat([]byte{'b'}, 8388607)
	placeholder := gitFixtureRecord("100644", "a", digest("blob", nil))
	dirBytes := 5 * len(placeholder)
	rootBytes := len(gitFixtureRecord("40000", "d", digest("tree", nil)))
	objects := make([]pinCheckObject, 5)
	var body []byte
	for i, size := range []int{8388607, 8388606, 8388605, 8387584, 1030 - dirBytes - rootBytes + delta} {
		objects[i] = pinCheckObjectOf("blob", data[:size])
		body = append(body, gitFixtureRecord("100644", string(rune('a'+i)), objects[i].id)...)
	}
	dir := pinCheckObjectOf("tree", body)
	root := pinCheckObjectOf("tree", gitFixtureRecord("40000", "d", dir.id))
	tip := pinCheckCommit(root.id, 0)
	f := newPinCheck(tip.id, pinCheckConfig)
	f.gate()
	for _, o := range append([]pinCheckObject{tip, root, dir}, objects...) {
		f.object(o)
	}
	want := "object-byte budget"
	if delta == 0 {
		f.gate()
		want = ""
	}
	_, err := f.pin(stPath(""))
	return f.finish(fmt.Sprintf("shared tree/blob budget +%d", delta), err, want)
}

func goQueueReplayDispatchFixture() error {
	tree := pinCheckObjectOf("tree", nil)
	big := []int{8387584, 8387584, 8387584, 8387584, 4096, 0}
	for _, tc := range []struct {
		label string
		sizes []int
		match bool
		state string
		calls int
		want  string
		fail  error
	}{
		{"exact landing skips dispatch", []int{0}, true, goQueueAlreadyLanded, 0, "", nil},
		{"no landing dispatches once", []int{0}, false, goQueueLanded, 1, "", nil},
		{"history limit does not dispatch", big, false, "", 0, "history byte limit", nil},
		{"dispatch failure propagates", []int{0}, false, "", 1, "", errors.New("dispatch sentinel")},
	} {
		chain := make([]pinCheckObject, len(tc.sizes))
		var parent []string
		for i := len(chain) - 1; i >= 0; i-- {
			chain[i] = pinCheckCommit(tree.id, tc.sizes[i], parent...)
			parent = []string{chain[i].id}
		}
		f := newPinCheck(chain[0].id, pinCheckConfig)
		f.planPin(chain[0], tree)
		p, err := f.pin(stPath(""))
		if err := f.finish("pin for "+tc.label, err, ""); err != nil {
			return err
		}
		f.gate()
		for i, o := range chain {
			if tc.want != "" && i == len(chain)-1 {
				f.object(o)
				break
			}
			var block []byte
			if tc.match {
				block = pinCheckTrailers()
			}
			f.visit(o, block)
		}
		calls := 0
		state, err := p.replayDispatch(func(goal queuePendingGoal) error {
			calls++
			for k, v := range pinCheckExpected() {
				if goal.Trailers[k] != v {
					return fmt.Errorf("%s: dispatch %s=%q, want %q", tc.label, k, goal.Trailers[k], v)
				}
			}
			return tc.fail
		}, queuePendingGoal{Trailers: pinCheckExpected()})
		if tc.fail != nil {
			if err != tc.fail {
				return fmt.Errorf("%s: error=%v, want exact %v", tc.label, err, tc.fail)
			}
			err = nil
		}
		if err := f.finish(tc.label, err, tc.want); err != nil {
			return err
		}
		if state != tc.state || calls != tc.calls {
			return fmt.Errorf("%s: state=%q dispatches=%d, want %q and %d", tc.label, state, calls, tc.state, tc.calls)
		}
	}
	return nil
}

// goQueueCommandFixture drives the production queue command through run with a
// scripted pinned store and counts dispatches.
func goQueueCommandFixture() error {
	oldPin, oldDispatch := queuePin, queueDispatch
	defer func() { queuePin, queueDispatch = oldPin, oldDispatch }()
	e := pinCheckExpected()
	args := []string{"queue", stPath(""), e["Goal-Id"], e["Ambition-Id"], e["Contract-Hash"]}
	tree := pinCheckObjectOf("tree", nil)
	big := []int{8387584, 8387584, 8387584, 8387584, 4096, 0}
	for _, tc := range []struct {
		label string
		sizes []int
		match bool
		out   string
		calls int
		want  string
		dflt  bool
	}{
		{"landed", []int{0}, true, goQueueAlreadyLanded + "\n", 0, "", false},
		{"pending", []int{0}, false, goQueueLanded + "\n", 1, "", false},
		{"history error", big, false, "", 0, "history byte limit", false},
		{"unimplemented default", []int{0}, false, "", 0, "", true},
	} {
		chain := make([]pinCheckObject, len(tc.sizes))
		var parent []string
		for i := len(chain) - 1; i >= 0; i-- {
			chain[i] = pinCheckCommit(tree.id, tc.sizes[i], parent...)
			parent = []string{chain[i].id}
		}
		f := newPinCheck(chain[0].id, pinCheckConfig)
		queuePin = func(store string) (*pinnedGit, error) { return f.pin(store) }
		calls := 0
		queueDispatch = func(st string, goal queuePendingGoal) error {
			if st != "" {
				return fmt.Errorf("queue dispatch state %q, want empty", st)
			}
			for k, v := range e {
				if goal.Trailers[k] != v {
					return fmt.Errorf("queue dispatch %s=%q, want %q", k, goal.Trailers[k], v)
				}
			}
			calls++
			return nil
		}
		if tc.dflt {
			queueDispatch = unimplementedQueueDispatch
		}
		f.planPin(chain[0], tree)
		f.gate()
		for i, o := range chain {
			if tc.want != "" && i == len(chain)-1 {
				f.object(o)
				break
			}
			var block []byte
			if tc.match {
				block = pinCheckTrailers()
			}
			f.visit(o, block)
		}
		var out, errOut bytes.Buffer
		status := run(args, &out, &errOut)
		wantStatus := 0
		if tc.want != "" || tc.dflt {
			wantStatus = 1
		}
		var scriptErr error
		if tc.want != "" {
			scriptErr = errors.New(errOut.String())
		} else if tc.dflt {
			if errOut.String() != "queue: "+errQueueDispatchUnimplemented.Error()+"\n" {
				return fmt.Errorf("queue %s: stderr=%q", tc.label, errOut.String())
			}
		} else if errOut.Len() != 0 {
			return fmt.Errorf("queue %s: unexpected stderr %q", tc.label, errOut.String())
		}
		if err := f.finish("queue "+tc.label, scriptErr, tc.want); err != nil {
			return err
		}
		if status != wantStatus || out.String() != tc.out || calls != tc.calls {
			return fmt.Errorf("queue %s: status=%d stdout=%q dispatches=%d", tc.label, status, out.String(), calls)
		}
	}
	queuePin = func(string) (*pinnedGit, error) { return nil, errors.New("pin must not run") }
	queueDispatch = func(string, queuePendingGoal) error { return errors.New("dispatch must not run") }
	for _, bad := range [][]string{
		{"queue"}, args[:4], append(append([]string{}, args...), "extra"),
		{"queue", args[1], "", args[3], args[4]}, {"queue", args[1], args[2], "bad id", args[4]},
		{"queue", args[1], args[2], args[3], strings.ToUpper(args[4])}, {"queue", args[1], args[2], args[3], "af"},
	} {
		var out, errOut bytes.Buffer
		if status := run(bad, &out, &errOut); status != 2 || out.Len() != 0 || errOut.String() != usage {
			return fmt.Errorf("queue arguments %q: status=%d stdout=%q stderr=%q", bad, status, out.String(), errOut.String())
		}
	}
	return goNativeDispatchFixture()
}

type fakeLanding struct {
	staged     []gitLandEdit
	message    string
	swapTip    string
	swapCommit string
	swapErr    error
	context    string
	editErr    error
	editPath   string
	paths      []string
}

func (l *fakeLanding) regularPaths() ([]string, error) { return l.paths, nil }
func (l *fakeLanding) readBlob(path string) ([]byte, error) {
	if l.editErr != nil && path == l.editPath {
		return nil, l.editErr
	}
	if l.context != "" && path == l.context {
		return []byte("package main\n"), nil
	}
	return nil, os.ErrNotExist
}
func (l *fakeLanding) stage(e []gitLandEdit, _ string) (string, error) {
	l.staged = e
	return strings.Repeat("b", 40), nil
}
func (l *fakeLanding) diff(string) ([]byte, error) { return []byte("+x\n"), nil }
func (l *fakeLanding) candidateCommit(_, m string) (string, error) {
	l.message = m
	return strings.Repeat("c", 40), nil
}
func (l *fakeLanding) compareAndSwap(old, next string) error {
	l.swapTip, l.swapCommit = old, next
	return l.swapErr
}

type fakeSession struct {
	receipts []string
	docs     map[string][]byte
}

func (s *fakeSession) attemptID() string                          { return strings.Repeat("a", 32) }
func (s *fakeSession) reserveOpenAI(time.Time, int) (bool, error) { return true, nil }
func (s *fakeSession) receipt(name string, doc []byte) error {
	s.receipts = append(s.receipts, name)
	if s.docs == nil {
		s.docs = map[string][]byte{}
	}
	s.docs[name] = doc
	return nil
}

func gateFixtureResults(pass bool) []gateResult {
	code := 1
	if pass {
		code = 0
	}
	detail := CommandResult{Status: CommandExited, ExitCode: code, Stdout: []byte("out\x00"), Stderr: []byte("err")}
	return []gateResult{{kind: "build", passed: pass, CommandResult: detail}, {kind: "check", passed: pass, CommandResult: detail}}
}

// checkGateEvidenceDetail requires every result to carry execution detail.
func checkGateEvidenceDetail(label, name string, doc []byte, pass bool) error {
	var parsed struct {
		Passed  bool `json:"passed"`
		Results []map[string]any
	}
	if err := json.Unmarshal(doc, &parsed); err != nil {
		return fmt.Errorf("native dispatch %s: %s evidence: %v", label, name, err)
	}
	wantCode := float64(1)
	if pass {
		wantCode = 0
	}
	if parsed.Passed != pass || len(parsed.Results) != 2 {
		return fmt.Errorf("native dispatch %s: %s evidence %s", label, name, doc)
	}
	for _, r := range parsed.Results {
		if r["termination"] != "exit" || r["exitCode"] != wantCode || r["signal"] != nil ||
			r["stdout"] != "b3V0AA==" || r["stderr"] != "ZXJy" || r["passed"] != pass {
			return fmt.Errorf("native dispatch %s: %s evidence lacks execution detail: %s", label, name, doc)
		}
		if _, ok := r["args"]; !ok {
			return fmt.Errorf("native dispatch %s: %s evidence lacks args: %s", label, name, doc)
		}
	}
	return nil
}

// goNativeDispatchFixture runs the production dispatch with in-memory adapters.
func goNativeDispatchFixture() error {
	const sample = goSourcePrefix + "sample.go"
	proposal := `{"edits":[{"path":"` + sample + `","old":null,"new":"package main\n"}]}`
	for _, tc := range []struct {
		label    string
		reply    string
		accept   bool
		gatePass bool
		swapErr  error
		wantErr  string
		infers   int
		gates    int
		swaps    int
	}{
		{"landed", proposal, true, true, nil, "", 2, 2, 1},
		{"review rejected", proposal, false, true, nil, "review rejected", 2, 1, 0},
		{"gate failed", proposal, true, false, nil, "gate failed", 1, 1, 0},
		{"out of scope edit", `{"edits":[{"path":"other.go","old":null,"new":"x"}]}`, true, true, nil, "builder proposal", 1, 0, 0},
		{"blocked compare-and-swap", proposal, true, true, errors.New("tip moved"), "tip moved", 2, 2, 1},
	} {
		land, session := &fakeLanding{swapErr: tc.swapErr}, &fakeSession{}
		infers, gates := 0, 0
		a := queueNative{
			infer: func(queueRoute, string) (string, error) {
				infers++
				if infers == 1 {
					return tc.reply, nil
				}
				return fmt.Sprintf(`{"accept":%t,"reason":"r"}`, tc.accept), nil
			},
			scratch:  func() (string, func(), error) { return "/scratch", func() {}, nil },
			snapshot: func(string, map[string][]byte) (string, func(), error) { return "/snap", func() {}, nil },
			gate: func(string, map[string][]byte, []queueCheck, string, string) ([]gateResult, error) {
				gates++
				return gateFixtureResults(tc.gatePass), nil
			},
			session: func(_ string, run func(queueSession) error) error { return run(session) },
		}
		trailers := pinCheckExpected()
		goal := queuePendingGoal{Trailers: trailers, Contract: queueGoal{ID: "g", Title: "t", EditableFiles: []string{sample}}, Land: land, Tip: strings.Repeat("d", 40)}
		err := a.dispatch("/state", goal)
		if (tc.wantErr == "") != (err == nil) || err != nil && !strings.Contains(err.Error(), tc.wantErr) {
			return fmt.Errorf("native dispatch %s: error=%v, want %q", tc.label, err, tc.wantErr)
		}
		if infers != tc.infers || gates != tc.gates || (land.swapCommit != "") != (tc.swaps == 1) {
			return fmt.Errorf("native dispatch %s: infers=%d gates=%d swap=%q", tc.label, infers, gates, land.swapCommit)
		}
		if tc.gates > 0 {
			if err := checkGateEvidenceDetail(tc.label, "gate.json", session.docs["gate.json"], tc.gatePass); err != nil {
				return err
			}
		}
		if tc.swaps == 1 {
			if err := checkGateEvidenceDetail(tc.label, "health.json", session.docs["health.json"], true); err != nil {
				return err
			}
			if land.swapTip != strings.Repeat("d", 40) || !strings.Contains(land.message, "Attempt-Id: "+session.attemptID()+"\n") || !strings.Contains(land.message, "Goal-Id: "+trailers["Goal-Id"]+"\n") {
				return fmt.Errorf("native dispatch %s: tip=%q message=%q", tc.label, land.swapTip, land.message)
			}
		}
	}
	return nil
}

// goRunQueueFixture drives the production run-queue entrypoint from a manifest file
// with a scripted pinned store.
func goRunQueueFixture() error {
	oldPin, oldDispatch, oldResolve := queuePin, queueDispatch, queueResolvePath
	defer func() { queuePin, queueDispatch, queueResolvePath = oldPin, oldDispatch, oldResolve }()
	queueResolvePath = func(path string) (string, error) { return path, nil }
	const sample = goSourcePrefix + "sample.go"
	const ctxPath = goSourcePrefix + "context.go"
	manifestJSON := `{"openAiCallsPerDay":3,"openAiBuilder":{"provider":"openai","model":"a","effort":"low"},"copilotBuilder":{"provider":"copilot","model":"b","effort":"low"},"copilotReviewer":{"provider":"copilot","model":"c","effort":"high"},"goals":[{"id":"first","ambitionId":"amb","title":"t","body":"b","editableFiles":["` + sample + `"],"contextFiles":[],"checks":[{"args":["selfcheck"],"expectedOutput":"ok"}]},{"id":"second","ambitionId":"amb","title":"t","body":"b","editableFiles":["` + sample + `"],"contextFiles":["` + ctxPath + `"],"checks":[{"args":["selfcheck"],"expectedOutput":"ok"}]}]}`
	badManifest := []byte(strings.Replace(manifestJSON, `"openAiCallsPerDay":3`, `"openAiCallsPerDay":11`, 1))
	manifest, err := parseQueueManifest([]byte(manifestJSON))
	if err != nil {
		return err
	}
	goalTrailers := make([][]byte, len(manifest.Goals))
	goalIdentity := make([]map[string]string, len(manifest.Goals))
	for i, goal := range manifest.Goals {
		hash, err := behavioralContractHash(goal)
		if err != nil {
			return err
		}
		goalIdentity[i] = map[string]string{"Goal-Id": goal.ID, "Ambition-Id": goal.AmbitionID, "Contract-Hash": hash}
		goalTrailers[i] = []byte(fmt.Sprintf("Goal-Id: %s\nAmbition-Id: %s\nContract-Hash: %s\n", goal.ID, goal.AmbitionID, hash))
	}
	tree := pinCheckObjectOf("tree", nil)
	const state, manifestPath = "/state", "queue.json"
	args := []string{"run-queue", stPath(""), state, manifestPath}
	for _, tc := range []struct {
		label  string
		landed []bool // trailers present for each goal, in order
		checks int    // history scans before the queue decision
		out    string
		errs   string
		pend   int // index of the goal that must be dispatched
		retry  bool
		native int // 0 unimplemented, 1 lands, 2 rejected, 3 transport failure, 4 unreadable context, 5 malformed review, 6 direct read failure, 7 preload failure
	}{
		{"landed", []bool{true, true}, 2, goRunQueueLanded(), "", -1, false, 0},
		{"first-landed-second-pending", []bool{true, false}, 2, "", "run-queue: pending goal id=second ambitionId=amb: " + errQueueDispatchUnimplemented.Error() + "\n", 1, false, 0},
		{"pending", []bool{false, true}, 1, "", "run-queue: pending goal id=first ambitionId=amb: " + errQueueDispatchUnimplemented.Error() + "\n", 0, false, 0},
		{"pending-retry", []bool{false, true}, 1, "", "run-queue: pending goal id=first ambitionId=amb: " + errQueueDispatchUnimplemented.Error() + "\n", 0, true, 0},
		{"native-landed", []bool{false, true}, 1, goQueueLanded + "\n", "", 0, false, 1},
		{"native-rejected", []bool{true, false}, 2, "", "run-queue: pending goal id=second ambitionId=amb: review rejected", 1, false, 2},
		{"native-rejected-retry", []bool{true, false}, 2, "", "run-queue: pending goal id=second ambitionId=amb: review rejected", 1, true, 2},
		{"native-transport-error-retry", []bool{true, false}, 2, "", "run-queue: pending goal id=second ambitionId=amb: builder: transport down\n", 1, true, 3},
		{"native-context-unreadable", []bool{true, false}, 2, "", "run-queue: pending goal id=second ambitionId=amb: read context file " + ctxPath + ": file does not exist\n", 1, false, 4},
		{"native-invalid-review", []bool{true, false}, 2, "", "run-queue: pending goal id=second ambitionId=amb: invalid review verdict\n", 1, true, 5},
		{"native-editable-unreadable", []bool{true, false}, 2, "", "run-queue: pending goal id=second ambitionId=amb: read editable file " + sample + ": permission denied\n", 1, false, 6},
		{"native-preload-unreadable", []bool{true, false}, 2, "", "run-queue: pending goal id=second ambitionId=amb: read Go source " + sample + ": permission denied\n", 1, true, 7},
	} {
		caseJSON := manifestJSON
		if tc.retry {
			caseJSON = strings.Replace(manifestJSON, `"openAiCallsPerDay":3`, `"openAiCallsPerDay":3,"retryFailedCandidate":true`, 1)
		}
		manifest, err := parseQueueManifest([]byte(caseJSON))
		if err != nil {
			return err
		}
		commit := pinCheckCommit(tree.id, 0)
		f := newPinCheck(commit.id, pinCheckConfig)
		queuePin = func(store string) (*pinnedGit, error) { return f.pin(store) }
		calls := 0
		var forwarded []string
		var forwardedGoals []queuePendingGoal
		land := &fakeLanding{}
		if tc.native != 4 {
			land.context = ctxPath
		}
		if tc.native == 6 || tc.native == 7 {
			land.editErr, land.editPath = errors.New("permission denied"), sample
		}
		if tc.native == 7 {
			land.paths = []string{sample}
		}
		infers, gates := 0, 0
		var sessions []*fakeSession
		queueDispatch = func(st string, goal queuePendingGoal) error {
			calls++
			forwarded = append(forwarded, st)
			forwardedGoals = append(forwardedGoals, goal)
			if tc.native == 0 {
				return unimplementedQueueDispatch(st, goal)
			}
			goal.Land, goal.Tip = land, strings.Repeat("d", 40)
			native := queueNative{
				infer: func(queueRoute, string) (string, error) {
					infers++
					if tc.native == 3 {
						return "", errors.New("transport down")
					}
					if infers%2 == 1 {
						return `{"edits":[{"path":"` + sample + `","old":null,"new":"package main\n"}]}`, nil
					}
					if tc.native == 5 {
						return `{"accept":true}`, nil
					}
					return fmt.Sprintf(`{"accept":%t,"reason":"r"}`, tc.native == 1), nil
				},
				scratch:  func() (string, func(), error) { return "/scratch", func() {}, nil },
				snapshot: func(string, map[string][]byte) (string, func(), error) { return "/snap", func() {}, nil },
				gate: func(string, map[string][]byte, []queueCheck, string, string) ([]gateResult, error) {
					gates++
					return gateFixtureResults(true), nil
				},
				session: func(_ string, run func(queueSession) error) error {
					s := &fakeSession{}
					sessions = append(sessions, s)
					return run(s)
				},
			}
			return native.dispatch(st, goal)
		}
		f.planPin(commit, tree)
		for i := 0; i < tc.checks; i++ {
			f.gate()
			var block []byte
			if tc.landed[i] {
				block = goalTrailers[i]
			}
			f.visit(commit, block)
		}
		var out, errOut bytes.Buffer
		status := 0
		if result, err := runQueueManifestBytes(args[1], args[2], []byte(caseJSON)); err != nil {
			status = 1
			fmt.Fprintf(&errOut, "run-queue: %v\n", err)
		} else {
			out.WriteString(result + "\n")
		}
		if err := f.finish("run-queue "+tc.label, nil, ""); err != nil {
			return err
		}
		wantStatus, wantCalls := 0, 0
		if tc.errs != "" {
			wantStatus, wantCalls = 1, 1
		}
		if tc.native == 1 {
			wantCalls = 1
		}
		if tc.native == 2 && tc.retry {
			wantCalls = 2
		}
		errMatch := errOut.String() == tc.errs || tc.native == 2 && strings.HasPrefix(errOut.String(), tc.errs)
		if status != wantStatus || out.String() != tc.out || !errMatch || calls != wantCalls {
			return fmt.Errorf("run-queue %s: status=%d stdout=%q stderr=%q dispatches=%d", tc.label, status, out.String(), errOut.String(), calls)
		}
		for _, s := range sessions {
			if doc, ok := s.docs["gate.json"]; ok {
				if err := checkGateEvidenceDetail("run-queue "+tc.label, "gate.json", doc, true); err != nil {
					return err
				}
			} else if gates > 0 {
				return fmt.Errorf("run-queue %s: gate.json receipt missing", tc.label)
			}
		}
		if tc.native == 1 && (len(sessions) != 1 || checkGateEvidenceDetail("run-queue "+tc.label, "health.json", sessions[0].docs["health.json"], true) != nil) {
			return fmt.Errorf("run-queue %s: health.json lacks execution detail", tc.label)
		}
		if len(forwarded) != wantCalls || (wantCalls > 0 && forwarded[0] != state) {
			return fmt.Errorf("run-queue %s: forwarded state %q, want %d dispatch with %q", tc.label, forwarded, wantCalls, state)
		}
		if tc.native != 0 {
			wantGates, wantSwap, wantInfers := 1, false, 2
			switch {
			case tc.native == 1:
				wantGates, wantSwap = 2, true
			case tc.native == 2 && tc.retry:
				wantGates, wantInfers = 2, 4
			case tc.native == 3:
				wantGates, wantInfers = 0, 1
			case tc.native == 4 || tc.native == 6 || tc.native == 7:
				wantGates, wantInfers = 0, 0
			}
			if infers != wantInfers || gates != wantGates || (land.swapCommit != "") != wantSwap {
				return fmt.Errorf("run-queue %s: infers=%d gates=%d swap=%q", tc.label, infers, gates, land.swapCommit)
			}
		}
		if wantCalls > 0 {
			for k, v := range goalIdentity[tc.pend] {
				if forwardedGoals[0].Trailers[k] != v {
					return fmt.Errorf("run-queue %s: forwarded %s=%q, want %q", tc.label, k, forwardedGoals[0].Trailers[k], v)
				}
			}
			if rt := forwardedGoals[0].Runtime; rt.OpenAICallsPerDay != 3 || rt.OpenAIBuilder.Model != "a" || rt.CopilotBuilder.Model != "b" ||
				rt.CopilotReviewer.Model != "c" || rt.CopilotReviewer.Effort != "high" || rt.OpenAIBuilder.Provider != "openai" ||
				rt.RetryFailedCandidate != tc.retry ||
				!reflect.DeepEqual(rt, queueRuntime{manifest.OpenAICallsPerDay, tc.retry, manifest.OpenAIBuilder, manifest.CopilotBuilder, manifest.CopilotReviewer}) {
				return fmt.Errorf("run-queue %s: forwarded runtime %+v", tc.label, rt)
			}
			if !reflect.DeepEqual(forwardedGoals[0].Contract, manifest.Goals[tc.pend]) || forwardedGoals[0].Contract.ID != manifest.Goals[tc.pend].ID ||
				len(forwardedGoals[0].Contract.EditableFiles) != 1 || forwardedGoals[0].Contract.EditableFiles[0] != sample ||
				len(forwardedGoals[0].Contract.Checks) != 1 || forwardedGoals[0].Contract.Checks[0].ExpectedOutput != "ok" ||
				forwardedGoals[0].Contract.Title != "t" || forwardedGoals[0].Contract.Body != "b" {
				return fmt.Errorf("run-queue %s: forwarded contract %+v, want %+v", tc.label, forwardedGoals[0].Contract, manifest.Goals[tc.pend])
			}
		}
	}
	queuePin = func(string) (*pinnedGit, error) { return nil, errors.New("pin must not run") }
	queueDispatch = func(string, queuePendingGoal) error { return errors.New("dispatch must not run") }
	for _, bad := range [][]string{
		{"run-queue"}, args[:3], append(append([]string{}, args...), "extra"),
		{"run-queue", "relative", state, manifestPath}, {"run-queue", args[1] + "\x00", state, manifestPath},
		{"run-queue", args[1], "relative", manifestPath}, {"run-queue", args[1], state, ""},
		{"run-queue", args[1] + "/", state, manifestPath}, {"run-queue", args[1] + "/../x", state, manifestPath},
		{"run-queue", args[1], state + "/", manifestPath}, {"run-queue", args[1], state + "/./x", manifestPath},
		{"run-queue", args[1], "/state//x", manifestPath},
	} {
		var out, errOut bytes.Buffer
		if status := run(bad, &out, &errOut); status != 2 || out.Len() != 0 || errOut.String() != usage {
			return fmt.Errorf("run-queue arguments %q: status=%d stdout=%q stderr=%q", bad, status, out.String(), errOut.String())
		}
	}
	for label, data := range map[string][]byte{
		"bad": badManifest, "empty": nil, "oversized": make([]byte, maxManifestBytes+1),
	} {
		if result, err := runQueueManifestBytes(args[1], state, data); err == nil || result != "" {
			return fmt.Errorf("run-queue manifest %s: result=%q err=%v", label, result, err)
		}
	}
	if err := goRunQueueManifestReadCheck([]byte(manifestJSON)); err != nil {
		return err
	}
	physical := map[string]string{}
	queueResolvePath = func(path string) (string, error) {
		if p, ok := physical[path]; ok {
			if p == "" {
				return "", os.ErrNotExist
			}
			return p, nil
		}
		return path, nil
	}
	for label, tc := range map[string]struct {
		store, state string
		alias        map[string]string
	}{
		"state-inside-store": {args[1], args[1] + "/state", nil},
		"store-inside-state": {args[1], "/", nil},
		"same":               {args[1], args[1], nil},
		"store-alias":        {args[1], state, map[string]string{args[1]: "/elsewhere"}},
		"state-alias":        {args[1], state, map[string]string{state: "/elsewhere"}},
		"state-parent-alias": {args[1], "/parent/state", map[string]string{"/parent": "/elsewhere"}},
	} {
		physical = tc.alias
		if result, err := runQueueManifestBytes(tc.store, tc.state, []byte(manifestJSON)); err == nil || result != "" {
			return fmt.Errorf("run-queue storage %s: result=%q err=%v", label, result, err)
		}
	}
	return nil
}

type fakeManifestInfo struct {
	size int64
	mode os.FileMode
	mod  time.Time
	ino  uint64
}

func (i fakeManifestInfo) Name() string {
	return "queue.json"
}

func (i fakeManifestInfo) Size() int64 {
	return i.size
}

func (i fakeManifestInfo) Mode() os.FileMode {
	return i.mode
}

func (i fakeManifestInfo) ModTime() time.Time {
	return i.mod
}

func (i fakeManifestInfo) IsDir() bool {
	return i.mode.IsDir()
}

func (i fakeManifestInfo) Sys() any {
	return &syscall.Stat_t{Ino: i.ino}
}

// fakeManifestFile serves in-memory bytes; each hook may alter what Stat reports.
type fakeManifestFile struct {
	data    []byte
	mode    os.FileMode
	stats   int
	offset  int
	grow    bool // report a larger file after the read
	touch   bool // report a newer mtime after the read
	shorten bool // report a larger size before the read than is delivered
	swap    bool // report a different inode after the read, keeping size, mode and mtime
}

func (f *fakeManifestFile) Read(p []byte) (int, error) {
	if f.offset >= len(f.data) {
		return 0, io.EOF
	}
	n := copy(p, f.data[f.offset:])
	f.offset += n
	return n, nil
}
func (f *fakeManifestFile) Close() error { return nil }
func (f *fakeManifestFile) Stat() (os.FileInfo, error) {
	f.stats++
	info := fakeManifestInfo{int64(len(f.data)), f.mode, time.Unix(100, 0), 7}
	if f.stats > 1 && f.swap {
		info.ino++
	}
	if f.shorten {
		info.size++
	}
	if f.stats > 1 && f.grow {
		info.size++
	}
	if f.stats > 1 && f.touch {
		info.mod = info.mod.Add(time.Second)
	}
	return info, nil
}

// goRunQueueManifestReadCheck exercises the hardened manifest read with in-memory files.
func goRunQueueManifestReadCheck(good []byte) error {
	opener := func(file *fakeManifestFile, symlink string) func(string, int) (queueManifestFile, error) {
		return func(path string, flags int) (queueManifestFile, error) {
			if path == symlink {
				if flags&syscall.O_NOFOLLOW != 0 {
					return nil, &os.PathError{Op: "open", Path: path, Err: syscall.ELOOP}
				}
			}
			return file, nil
		}
	}
	if data, err := readQueueManifestFile("queue.json", opener(&fakeManifestFile{data: good}, "")); err != nil || !bytes.Equal(data, good) {
		return fmt.Errorf("run-queue manifest read: err=%v", err)
	}
	for label, tc := range map[string]struct {
		path string
		file *fakeManifestFile
	}{
		"symlink":    {"link.json", &fakeManifestFile{data: good}},
		"directory":  {"queue.json", &fakeManifestFile{data: good, mode: os.ModeDir}},
		"fifo":       {"queue.json", &fakeManifestFile{data: good, mode: os.ModeNamedPipe}},
		"grew":       {"queue.json", &fakeManifestFile{data: good, grow: true}},
		"touched":    {"queue.json", &fakeManifestFile{data: good, touch: true}},
		"swapped":    {"queue.json", &fakeManifestFile{data: good, swap: true}},
		"short-read": {"queue.json", &fakeManifestFile{data: good, shorten: true}},
		"oversized":  {"queue.json", &fakeManifestFile{data: make([]byte, maxManifestBytes+1)}},
	} {
		if data, err := readQueueManifestFile(tc.path, opener(tc.file, "link.json")); err == nil || data != nil {
			return fmt.Errorf("run-queue manifest %s accepted: err=%v", label, err)
		}
	}
	return nil
}

// queueRetryCheck verifies the retry budget through dispatch call counts.
func queueRetryCheck() error {
	boom := errors.New("boom")
	rejected := queueCandidateRejection{errors.New("review rejected")}
	for _, tc := range []struct {
		label     string
		retry     bool
		failures  int
		err       error
		wantCalls int
		wantErr   bool
	}{
		{"disabled", false, 1, rejected, 1, true},
		{"disabled-success", false, 0, nil, 1, false},
		{"enabled-recovers", true, 1, rejected, 2, false},
		{"clean-state-close", true, 1, errors.Join(errors.Join(rejected, nil), nil), 2, false},
		{"failed-state-close", true, 1, errors.Join(rejected, errors.New("state close failed")), 1, true},
		{"enabled-first-success", true, 0, nil, 1, false},
		{"enabled-exhausted", true, 5, rejected, 2, true},
		{"enabled-other-error", true, 5, boom, 1, true},
		{"enabled-unimplemented", true, 5, errQueueDispatchUnimplemented, 1, true},
	} {
		calls := 0
		goal := queuePendingGoal{Runtime: queueRuntime{RetryFailedCandidate: tc.retry}}
		err := dispatchWithRetry("/state", goal, func(string, queuePendingGoal) error {
			calls++
			if calls <= tc.failures {
				return tc.err
			}
			return nil
		})
		if calls != tc.wantCalls || (err != nil) != tc.wantErr || (err != nil && !errors.Is(err, tc.err)) {
			return fmt.Errorf("queue retry %s: calls=%d err=%v", tc.label, calls, err)
		}
	}
	return nil
}

func goRunQueueLanded() string { return goQueueAlreadyLanded + "\n" }

func goGitPinFixture() error {
	for _, check := range []func() error{
		pinCheckFailures, pinCheckFiles, func() error { return pinCheckBudget(0) },
		func() error { return pinCheckBudget(1) }, pinCheckHistory, pinCheckHistoryLimits, queueRetryCheck,
	} {
		if err := check(); err != nil {
			return err
		}
	}
	return nil
}
